#!/usr/bin/env python3
"""Frontend-only transaction core and loopback Nginx rehearsal.

No production adapter, SSH, SQL, external endpoint, or live configuration is
included. The CLI accepts review transition artifacts and rehearses only inside
a newly created temporary directory with its own Nginx master.
"""
import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import signal
import socket
import ssl
import stat
import subprocess
import tempfile
import time
import uuid

BASE = "f3329e46f27688f780c5d4233c7725a186527050"
PENDING = {"PREPARED", "SWITCHING", "VERIFYING", "ROLLING_BACK"}
ALL_STATES = PENDING | {"ACTIVATED", "RECOVERED_BASELINE"}
REQUIRED = {"index.html", "sw.js", "manifest.webmanifest"}


class Hold(RuntimeError):
    pass


def need(ok, code):
    if not ok:
        raise Hold(code)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def atomic(path, data):
    fd, temp = tempfile.mkstemp(prefix=".pf-journal-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
        fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def valid_name(name):
    return isinstance(name, str) and bool(re.fullmatch(r"[A-Za-z0-9_./-]+", name)) and all(
        part not in ("", ".", "..") for part in name.split("/")
    ) and (name in REQUIRED or name.startswith(("assets/", "icons/")))


def digest_string(value):
    return isinstance(value, str) and bool(re.fullmatch(r"[0-9a-f]{64}", value))


def tree(root, expected):
    need(root.is_dir() and not root.is_symlink(), "TREE_MISSING")
    found = {}
    total = 0
    for path in root.rglob("*"):
        info = path.lstat()
        if stat.S_ISDIR(info.st_mode):
            continue
        need(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "UNSAFE_ARTIFACT")
        name = path.relative_to(root).as_posix()
        need(valid_name(name) and name in expected and info.st_size <= 100 * 1024**2, "UNKNOWN_ARTIFACT")
        total += info.st_size
        need(total <= 512 * 1024**2, "ARTIFACT_SIZE")
        found[name] = sha(path.read_bytes())
    need(found == expected, "ARTIFACT_HASH_MISMATCH")


def load_review(bundle, expected_digest, baseline=BASE):
    need(bundle.is_dir() and not bundle.is_symlink(), "BUNDLE_ROOT")
    receipt = bundle / "TRANSITION.json"
    need(receipt.is_file() and not receipt.is_symlink() and receipt.stat().st_size <= 2_000_000, "RECEIPT_FILE")
    raw = receipt.read_bytes()
    need(digest_string(expected_digest) and sha(raw) == expected_digest, "RECEIPT_HASH")
    data = json.loads(raw)
    need(data.get("version") == 1 and data.get("status") == "REVIEW_ONLY_NOT_ACTIVATED"
         and re.fullmatch(r"[0-9a-f]{40}", baseline) and data.get("baseline") == baseline
         and isinstance(data.get("candidate"), str)
         and re.fullmatch(r"[0-9a-f]{40}", data["candidate"]) and data["candidate"] != baseline
         and digest_string(data.get("planSha256")) and digest_string(data.get("baselineManifestSha256"))
         and data.get("database") == {"mode": "retain", "migrations": []}, "REVIEW_CONTRACT")
    roots = data.get("roots")
    need(isinstance(roots, dict) and set(roots) == {"candidate", "rollback"}, "REVIEW_ROOTS")
    for name, inventory in roots.items():
        need(isinstance(inventory, dict) and len(inventory) <= 8192
             and REQUIRED <= set(inventory)
             and all(valid_name(key) and digest_string(value) for key, value in inventory.items()), "REVIEW_INVENTORY")
        tree(bundle / name, inventory)
    assets = lambda inventory: {k: v for k, v in inventory.items() if k.startswith("assets/")}
    need(assets(roots["candidate"]) == assets(roots["rollback"]), "ASSET_RETENTION")
    return data


class Transaction:
    """Single-writer core. A future host adapter must supply an exclusive
    operator lock, independently trusted receipts, and real health checks.
    It must not infer ownership of an unknown effective config.
    """
    def __init__(self, path, identity, driver):
        self.path, self.identity, self.driver = path, identity, driver

    def state(self):
        if not self.path.exists():
            return None
        need(self.path.is_file() and not self.path.is_symlink(), "JOURNAL_FILE")
        data = json.loads(self.path.read_bytes())
        need(set(data) == {"version", "identity", "state"} and data["version"] == 1
             and data["identity"] == self.identity and data["state"] in ALL_STATES, "JOURNAL_IDENTITY")
        return data["state"]

    def write(self, state):
        need(state in ALL_STATES, "INVALID_STATE")
        atomic(self.path, (json.dumps({"version": 1, "identity": self.identity, "state": state},
                                     sort_keys=True) + "\n").encode())

    def failure(self, operation, exc):
        # Only codes from this module can be exported. In particular, do not
        # serialize command failures, response bodies or arbitrary tracebacks.
        code = str(exc) if isinstance(exc, Hold) else ""
        if not re.fullmatch(r"[A-Z0-9_]{1,96}", code):
            code = "UNEXPECTED_FAILURE"
        try:
            data = {"version": 1, "identity": self.identity, "operation": operation,
                    "state": self.state(), "code": code}
            name = f"{self.path.name}.failure-{time.time_ns()}-{uuid.uuid4().hex}.json"
            atomic(self.path.with_name(name), (json.dumps(data, sort_keys=True) + "\n").encode())
        except Exception:
            # A broken diagnostic sink must not prevent safety recovery.
            print("HOLD: FAILURE_RECEIPT_UNAVAILABLE", flush=True)
        print("HOLD: " + operation.upper() + "_" + code, flush=True)

    def recover(self, operation="recovery"):
        try:
            need(self.state() in PENDING, "RECOVERY_NOT_PENDING")
            need(self.driver.current() in ("baseline", "candidate"), "UNKNOWN_CONFIG_NO_WRITE")
            self.write("ROLLING_BACK")
            # Reload even if the config file is already baseline: an interruption
            # may have happened after a file replacement but before worker reload.
            self.driver.apply("baseline")
            self.driver.verify("baseline")
            self.write("RECOVERED_BASELINE")
        except Exception as exc:
            self.failure(operation, exc)
            raise

    def activate(self, fault=lambda _: None):
        try:
            need(self.state() is None, "EXISTING_JOURNAL_NO_REPLAY")
            need(self.driver.current() == "baseline", "BASELINE_CONFIG_REQUIRED")
            self.driver.verify("baseline")
            self.write("PREPARED")
        except Exception as exc:
            self.failure("activation", exc)
            raise
        try:
            fault("before-switch")
            self.write("SWITCHING")
            self.driver.apply("candidate")
            fault("after-switch")
            self.write("VERIFYING")
            self.driver.verify("candidate")
            fault("after-verification")
            self.write("ACTIVATED")
        except Exception as exc:
            self.failure("activation", exc)
            try:
                self.recover("automatic_rollback")
            except Exception:
                # Preserve the original activation exception. The journal
                # remains pending, and recovery recorded its own failure.
                pass
            raise

    def rollback(self):
        try:
            need(self.state() == "ACTIVATED", "ACTIVATION_REQUIRED")
            need(self.driver.current() == "candidate", "CANDIDATE_CONFIG_REQUIRED")
            self.write("ROLLING_BACK")
        except Exception as exc:
            self.failure("explicit_rollback", exc)
            raise
        self.recover("explicit_rollback")


def poll(callback, code, timeout=20):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        try:
            if callback():
                return
        except (OSError, http.client.HTTPException):
            pass
        time.sleep(0.1)
    raise Hold(code)


def run(*args):
    subprocess.run(args, check=True, stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL, timeout=30)


class IsolatedNginx:
    """Test adapter only; no external config or process IDs are accepted."""
    def __init__(self, scratch, bundle, receipt, nginx):
        self.scratch, self.bundle, self.receipt, self.nginx = scratch, bundle, receipt, nginx
        self.config = scratch / "nginx.conf"
        self.proc = None
        self.context = None
        for sub in ("body", "proxy", "fastcgi", "uwsgi", "scgi"):
            (scratch / sub).mkdir()
        self.cert, self.key = scratch / "test-cert.pem", scratch / "test-key.pem"
        run("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
            "-keyout", str(self.key), "-out", str(self.cert), "-subj", "/CN=127.0.0.1",
            "-addext", "subjectAltName=IP:127.0.0.1")
        self.context = ssl.create_default_context(cafile=str(self.cert))
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            self.port = sock.getsockname()[1]
        self.configs = {label: self.render(label) for label in ("baseline", "candidate")}

    def render(self, label):
        webroot = self.bundle / ("rollback" if label == "baseline" else "candidate")
        for path in (self.scratch, webroot):
            need(bool(re.fullmatch(r"[A-Za-z0-9_./-]+", str(path))), "UNSAFE_NGINX_TEST_PATH")
        p = self.scratch
        return f"""pid {p}/nginx.pid;
error_log {p}/error.log notice;
worker_processes 1;
worker_shutdown_timeout 3s;
events {{ worker_connections 64; }}
http {{
  access_log off;
  client_body_temp_path {p}/body;
  proxy_temp_path {p}/proxy;
  fastcgi_temp_path {p}/fastcgi;
  uwsgi_temp_path {p}/uwsgi;
  scgi_temp_path {p}/scgi;
  server {{
    listen 127.0.0.1:{self.port} ssl;
    server_name localhost;
    ssl_certificate {self.cert};
    ssl_certificate_key {self.key};
    root {webroot};
    location / {{ try_files $uri $uri/ /index.html; }}
    location = /__pf_test_generation {{ return 200 '{label}'; }}
  }}
}}
""".encode()

    def command(self, *args):
        return [self.nginx, "-p", str(self.scratch) + "/", "-c", str(self.config), *args]

    def current(self):
        raw = self.config.read_bytes()
        return next((label for label, config in self.configs.items() if raw == config), "unknown")

    def children(self):
        need(self.proc is not None, "NGINX_NOT_STARTED")
        # Match the protected V5 worker inventory. Some supported kernels
        # omit /proc/<pid>/task/<tid>/children (CONFIG_PROC_CHILDREN).
        rows = subprocess.check_output(["/usr/bin/ps", "-eo", "pid=,ppid="], timeout=3).splitlines()
        workers = set()
        for row in rows:
            child, parent = map(int, row.split())
            if parent != self.proc.pid:
                continue
            proc = Path("/proc") / str(child)
            try:
                fields = (proc / "stat").read_text().rsplit(") ", 1)[1].split()
                title = (proc / "cmdline").read_bytes().split(b"\0", 1)[0].strip()
            except FileNotFoundError:
                continue  # The retiring process exited between reads.
            if int(fields[1]) == parent and title in (
                b"nginx: worker process", b"nginx: worker process is shutting down"
            ):
                workers.add((child, int(fields[19])))
        return workers

    def get(self, route):
        conn = http.client.HTTPSConnection("127.0.0.1", self.port, timeout=3, context=self.context)
        try:
            conn.request("GET", route, headers={"Connection": "close"})
            response = conn.getresponse()
            body = response.read()
            return response.status, body
        finally:
            conn.close()

    def verify(self, label):
        need(self.current() == label, "CONFIG_BYTES")
        root = self.bundle / ("rollback" if label == "baseline" else "candidate")
        inventory = self.receipt["roots"]["rollback" if label == "baseline" else "candidate"]
        poll(lambda: self.get("/__pf_test_generation") == (200, label.encode()), "TLS_GENERATION")
        # Check all entrypoints and retained assets from the exact review roots.
        for name, digest in inventory.items():
            status, body = self.get("/" + name)
            need(status == 200 and sha(body) == digest, "SERVED_ARTIFACT")
        need(self.get("/") == (200, (root / "index.html").read_bytes()), "ENTRYPOINT")

    def apply(self, label):
        need(self.current() in self.configs, "UNKNOWN_CONFIG_NO_WRITE")
        previous = self.children()
        need(previous, "NO_WORKER_GENERATION")
        atomic(self.config, self.configs[label])
        run(*self.command("-t"))
        os.kill(self.proc.pid, signal.SIGHUP)
        poll(lambda: bool(self.children() - previous) and not (self.children() & previous),
             "OLD_WORKERS_NOT_DRAINED")
        poll(lambda: self.get("/__pf_test_generation") == (200, label.encode()), "RELOAD_TLS_GENERATION")

    def start(self):
        atomic(self.config, self.configs["baseline"])
        run(*self.command("-t"))
        self.proc = subprocess.Popen(self.command("-g", "daemon off;"), stdout=subprocess.DEVNULL,
                                     stderr=subprocess.DEVNULL)
        poll(lambda: self.proc.poll() is None and bool(self.children()), "NGINX_START")
        self.verify("baseline")

    def close(self):
        if self.proc is not None and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=10)


def rehearse(bundle, expected_digest, baseline=BASE):
    need(os.geteuid() != 0, "UNPRIVILEGED_REHEARSAL_REQUIRED")
    receipt = load_review(bundle, expected_digest, baseline)
    nginx = shutil.which("nginx") or "/usr/sbin/nginx"
    need(Path(nginx).is_file() and shutil.which("openssl"), "NGINX_OR_OPENSSL_REQUIRED")
    with tempfile.TemporaryDirectory(prefix="pf-nginx-review-") as tmp:
        scratch = Path(tmp)
        driver = IsolatedNginx(scratch, bundle, receipt, nginx)
        def transaction(name):
            return Transaction(scratch / (name + ".json"), expected_digest, driver)
        try:
            driver.start()
            success = transaction("success")
            success.activate()
            need(success.state() == "ACTIVATED", "ACTIVATION_STATE")
            success.rollback()
            need(success.state() == "RECOVERED_BASELINE", "ROLLBACK_STATE")
            print("PASS: real Nginx TLS switch, worker drain, exact assets and explicit rollback", flush=True)

            for phase in ("before-switch", "after-switch", "after-verification"):
                tx = transaction(phase)
                def fail(current):
                    if current == phase:
                        raise Hold("INJECTED_FAILURE")
                try:
                    tx.activate(fail)
                    raise AssertionError("fault not raised")
                except Hold as exc:
                    need(str(exc) == "INJECTED_FAILURE", "UNEXPECTED_FAILURE")
                need(tx.state() == "RECOVERED_BASELINE", "AUTOMATIC_ROLLBACK_STATE")
                driver.verify("baseline")
            print("PASS: automatic rollback at three activation fault boundaries", flush=True)

            double = transaction("double-failure")
            apply = driver.apply
            def blocked_rollback(label):
                if label == "baseline":
                    raise Hold("INJECTED_ROLLBACK_FAILURE")
                apply(label)
            def fail_activation(phase):
                if phase == "after-switch":
                    raise Hold("INJECTED_ACTIVATION_FAILURE")
            driver.apply = blocked_rollback
            try:
                double.activate(fail_activation)
                raise AssertionError("activation fault not raised")
            except Hold as exc:
                need(str(exc) == "INJECTED_ACTIVATION_FAILURE", "ORIGINAL_FAILURE_MASKED")
            finally:
                driver.apply = apply
            need(double.state() == "ROLLING_BACK", "FAILED_ROLLBACK_NOT_PENDING")
            receipts = {p: p.read_bytes() for p in scratch.glob("double-failure.json.failure-*.json")}
            need(len(receipts) == 2 and {
                (record["operation"], record["code"], record["state"], record["identity"])
                for record in map(json.loads, receipts.values())
            } == {("activation", "INJECTED_ACTIVATION_FAILURE", "SWITCHING", expected_digest),
                  ("automatic_rollback", "INJECTED_ROLLBACK_FAILURE", "ROLLING_BACK", expected_digest)},
                 "FAILURE_RECEIPTS")
            double.recover()
            driver.verify("baseline")
            need(double.state() == "RECOVERED_BASELINE" and all(
                path.read_bytes() == raw for path, raw in receipts.items()), "FAILURE_HISTORY_MUTATED")
            print("PASS: independent durable activation and rollback diagnostics", flush=True)

            interrupted = transaction("interrupted")
            pid = os.fork()
            if pid == 0:
                try:
                    interrupted.activate(lambda phase: os._exit(79) if phase == "after-switch" else None)
                    os._exit(80)
                except BaseException:
                    os._exit(81)
            _, status = os.waitpid(pid, 0)
            need(os.waitstatus_to_exitcode(status) == 79 and interrupted.state() == "SWITCHING",
                 "INTERRUPTION_NOT_REPRODUCED")
            driver.verify("candidate")
            interrupted.recover()
            need(interrupted.state() == "RECOVERED_BASELINE", "INTERRUPTION_RECOVERY")
            driver.verify("baseline")
            try:
                interrupted.activate()
                raise AssertionError("replay accepted")
            except Hold as exc:
                need(str(exc) == "EXISTING_JOURNAL_NO_REPLAY", "REPLAY_NOT_REFUSED")
            print("PASS: abrupt process exit, persistent journal recovery and replay refusal", flush=True)

            unknown = transaction("unknown")
            unknown.write("SWITCHING")
            original = driver.config.read_bytes()
            unexpected = original + b"\n# unrelated configuration\n"
            atomic(driver.config, unexpected)
            try:
                unknown.recover()
                raise AssertionError("unknown config recovery accepted")
            except Hold as exc:
                need(str(exc) == "UNKNOWN_CONFIG_NO_WRITE", "UNKNOWN_CONFIG_NOT_REFUSED")
            need(driver.config.read_bytes() == unexpected and unknown.state() == "SWITCHING",
                 "UNKNOWN_CONFIG_MUTATED")
            atomic(driver.config, original)  # Only the test fixture may restore this.
            unknown.recover()
            driver.verify("baseline")
            print("PASS: unrelated config held without mutation", flush=True)
        finally:
            driver.close()
    # Sources were never edited and still match the reviewed manifest.
    load_review(bundle, expected_digest, baseline)
    print("RESULT: ISOLATED_FRONTEND_LIFECYCLE_PASS (review artifacts; no production access)", flush=True)


def rehearse_unprivileged(bundle, expected_digest, baseline=BASE):
    """Run the exact candidate lifecycle with no privileged Nginx process.

    Only public frontend files and a reviewed manifest enter this scratch
    area. The root-owned source and copy are never writable by the child.
    No backup, operator key, environment secret, or live config is copied.
    """
    need(os.geteuid() == 0, "ROOT_WRAPPER_REQUIRED")
    receipt = load_review(bundle, expected_digest, baseline)
    account = pwd.getpwnam("nobody")
    need(account.pw_uid != 0 and account.pw_gid != 0, "UNPRIVILEGED_ACCOUNT")
    with tempfile.TemporaryDirectory(prefix="pf-public-rehearsal-", dir="/var/tmp") as tmp:
        outer = Path(tmp)
        copy = outer / "bundle"
        copy.mkdir()
        for label, files in receipt["roots"].items():
            (copy / label).mkdir()
            for name, digest in files.items():
                target = copy / label / name
                target.parent.mkdir(parents=True, exist_ok=True)
                data = (bundle / label / name).read_bytes()
                need(sha(data) == digest, "COPY_HASH_MISMATCH")
                with target.open("xb") as stream:
                    stream.write(data)
                target.chmod(0o444)
        raw = (bundle / "TRANSITION.json").read_bytes()
        need(sha(raw) == expected_digest, "COPY_RECEIPT_HASH")
        (copy / "TRANSITION.json").write_bytes(raw)
        (copy / "TRANSITION.json").chmod(0o444)
        for directory in [copy, *[p for p in copy.rglob("*") if p.is_dir()]]:
            directory.chmod(0o555)
        script = outer / "lifecycle.py"
        script.write_bytes(Path(__file__).read_bytes())
        script.chmod(0o444)
        work = outer / "work"
        work.mkdir()
        os.chown(work, account.pw_uid, account.pw_gid)
        work.chmod(0o700)
        outer.chmod(0o711)
        load_review(copy, expected_digest, baseline)
        proc = subprocess.Popen(
            ["/usr/bin/python3", "-I", str(script), "--rehearse", str(copy),
             "--receipt-sha256", expected_digest, "--baseline", baseline],
            user=account.pw_uid, group=account.pw_gid, extra_groups=[],
            cwd=work, env={"PATH": "/usr/sbin:/usr/bin:/bin", "LC_ALL": "C",
                           "HOME": str(work), "TMPDIR": str(work)},
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True,
        )
        try:
            stdout, stderr = proc.communicate(timeout=900)
        except BaseException:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.communicate()
            raise
        # The child emits fixed test labels, not raw server data or credentials.
        lines = stdout.decode(errors="replace").splitlines()
        for line in lines:
            if re.fullmatch(r"(?:PASS|RESULT): [A-Za-z0-9 ,;()_-]+", line):
                print(line, flush=True)
        if proc.returncode != 0:
            reason = stderr.decode(errors="replace").strip()
            if re.fullmatch(r"HOLD: [A-Z0-9_]+", reason):
                raise Hold(reason.removeprefix("HOLD: "))
            raise Hold("UNPRIVILEGED_LIFECYCLE_FAILED")
        need("RESULT: ISOLATED_FRONTEND_LIFECYCLE_PASS (review artifacts; no production access)" in lines,
             "LIFECYCLE_RECEIPT_MISSING")
        load_review(copy, expected_digest, baseline)
        load_review(bundle, expected_digest, baseline)
    print("PASS: non-root Nginx rehearsal, immutable artifact copies and isolated process cleanup", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rehearse", required=True, type=Path)
    parser.add_argument("--receipt-sha256", required=True)
    parser.add_argument("--baseline", default=BASE)
    parser.add_argument("--drop-privileges", action="store_true")
    args = parser.parse_args()
    try:
        if args.drop_privileges:
            rehearse_unprivileged(args.rehearse.absolute(), args.receipt_sha256, args.baseline)
        else:
            rehearse(args.rehearse.absolute(), args.receipt_sha256, args.baseline)
    except Hold as exc:
        print("HOLD: " + str(exc), file=__import__("sys").stderr)
        raise SystemExit(1)
    except Exception as exc:
        print("HOLD: " + type(exc).__name__ + "; private details withheld", file=__import__("sys").stderr)
        raise SystemExit(1)
