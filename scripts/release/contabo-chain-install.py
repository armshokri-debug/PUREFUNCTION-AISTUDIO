#!/usr/bin/python3 -I
"""Install the signed release infrastructure without changing the production build."""
import argparse
import base64
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import types

sys.dont_write_bytecode = True
from importlib.util import module_from_spec, spec_from_file_location

HERE = Path(__file__).resolve().parent
ROOT = Path("/var/www/pf-release-chain")
PIN = "60aa9dd373ac07b32d214f6f7477c5917a94b477"
SEAL = "f136cbb1d1a2369da4ff5f31c0568cbfa29360335c169ef7369857d310532fc2"
LOCK = Path("/var/lib/purefunction-coach-release-acaa89b/cutover.lock")
SYSTEMCTL = "/usr/bin/systemctl"
PYTHON = "/usr/bin/python3"
COMMAND = [PYTHON, "-I", "-u", str(HERE / "contabo-chain-install.py")]
SOURCES = { "contabo-baseline.py", "contabo-chain-install.py", "contabo-chain-operator.py",
            "contabo-chain-policy.py", "contabo-cutover.py", "contabo-prepare.py",
            "contabo-stable-nginx.py", "frontend-lifecycle.py", "nginx-frontend-policy.conf",
            "nginx-frontend-rehearsal.py", "release-chain.py", "verified/contabo-collaboration-v5.sh" }


def module(name):
    spec = spec_from_file_location(name, HERE / (name + ".py"))
    value = module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


def need(ok, code):
    if not ok:
        raise RuntimeError(code)


def run(args, *, timeout=45):
    subprocess.run(args, check=True, timeout=timeout)


def protected(path, mode=None):
    info = path.lstat()
    need(info.st_uid == 0 and not info.st_mode & 0o022 and not path.is_symlink() and
         (mode is None or stat.S_IMODE(info.st_mode) == mode), "UNTRUSTED_INSTALLATION")


def seed(path, data, mode=0o600):
    if path.exists():
        protected(path, mode)
        need(path.is_file() and path.read_bytes() == data, "INSTALLED_FILE_DRIFT")
        return
    fd, name = tempfile.mkstemp(dir=path.parent)
    scratch = Path(name)
    try:
        with os.fdopen(fd, "wb") as stream:
            os.fchmod(stream.fileno(), mode)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.link(scratch, path)
        chain.sync_dir(path.parent)
    finally:
        scratch.unlink()


def install():
    if not ROOT.exists():
        ROOT.mkdir(mode=0o755)
        ROOT.chmod(0o755)
        chain.sync_dir(ROOT.parent)
    protected(ROOT, 0o755)
    need(ROOT.is_dir(), "STORE_LAYOUT")
    # Bind every runtime file to the installed version; seal drift can never
    # be bypassed by modifying a sibling while keeping the wrapper unchanged.
    sums = {name: chain.sha_file(HERE / name) for name in sorted(SOURCES)}
    checks = str(HERE / "OPERATOR.json")
    seed(Path(checks), chain.canonical(sums))
    wrapper = f"""#!/usr/bin/python3 -I
import hashlib, json, os
from pathlib import Path
root = Path({str(HERE)!r})
record = Path({checks!r})
assert hashlib.sha256(record.read_bytes()).hexdigest() == {chain.sha_file(Path(checks))!r}
for name, checksum in json.loads(record.read_bytes()).items():
    assert hashlib.sha256((root / name).read_bytes()).hexdigest() == checksum
target = str(root / "contabo-chain-policy.py")
os.execv(target, [target, *os.sys.argv[1:]])
"""
    seed(ROOT / "policy", wrapper.encode(), 0o755)


def inventory(tx):
    driver = adapter.exact_checkpoint(tx)
    return driver, chain.canonical(dict(version=1, commit=PIN, parent=None, database="retain",
                                        files=adapter.current_inventory(driver)))


def genesis(packet, tx, store):
    driver, raw = inventory(tx)
    name, _, manifest, signature = chain.signed(packet, store.key)
    need(manifest == raw, "GENESIS_INVENTORY_CHANGED")
    if store.current() is not None:
        need(store.current() == name, "GENESIS_ALREADY_SUPERSEDED")
        store.verify_web(name)
        return name
    root, _ = driver.target("candidate")
    with tempfile.TemporaryDirectory(prefix=".genesis-", dir=ROOT) as directory:
        private = Path(directory)
        (private / "objects").mkdir()
        for filename, identifying in json.loads(raw)["files"].items():
            path = private / "objects" / identifying["sha256"]
            if not path.exists():
                data = chain.bounded(root / filename, chain.MAX_OBJECT)
                need(chain.life.sha(data) == identifying["sha256"], "GENESIS_SOURCE_DRIFT")
                chain.life.atomic(path, data)
        chain.life.atomic(private / "manifest.json", manifest)
        chain.life.atomic(private / "manifest.sig", signature)
        approval = "BOOTSTRAP " + name
        proof = private / "approval.sig"
        chain.life.atomic(proof, chain.bounded(packet / "approval.sig", 64))
        # Reuse the exact live receipt held under the legacy lock above.
        evidence = chain.life.sha(chain.canonical({"legacySeal": tx.identity, "manifest": name}))
        need(store.prepare(private, approval, proof, bootstrap_evidence=evidence) == name, "GENESIS_RESULT")
    return name


class Adoption:
    def __init__(self, helper, worker, web, before, after, config_file=None):
        self.helper, self.worker, self.web = helper, worker, web
        self.config = config_file or helper.CFG
        self.configs = {"baseline": before, "candidate": after}

    def current(self):
        actual = self.config.read_bytes()
        return next((name for name, body in self.configs.items() if actual == body), "unknown")

    def apply(self, side):
        need(self.current() != "unknown", "UNKNOWN_CONFIG_NO_WRITE")
        self.helper.change_config(self.configs[side])

    def verify(self, side):
        self.worker.ready(self.helper, self.web, self.configs[side])
        _, psql = self.worker.live_psql(self.helper)
        need(self.worker.db_mode(psql) == "applied", "DATABASE_CONTRACT")
        if side == "candidate":
            if not os.access(self.web, os.X_OK):
                raise RuntimeError("SIGNED_WEBROOT")
            headers(self.helper, self.web)


def headers(helper, web):
    html = (web / "index.html").read_bytes()
    entry = re.findall(rb'<script\b[^>]*\bsrc="(/assets/[A-Za-z0-9_.-]+\.js)"', html)
    need(len(entry) == 1, "ENTRYPOINT")
    def get(resource):
        result = subprocess.run(["/usr/bin/curl", "-q", "--noproxy", "*", "--fail", "--silent",
            "--connect-timeout", "4", "--max-time", "12", "--compressed", "-D", "-", "-o", "/dev/null",
            "--resolve", helper.HOST + ":443:127.0.0.1", "https://" + helper.HOST + resource],
            capture_output=True, check=True, timeout=15)
        return result.stdout.lower()
    digest_headers = get(entry[0].decode())
    need(b"content-encoding: gzip" in digest_headers and b"vary: accept-encoding" in digest_headers
         and b"max-age=31536000" in digest_headers, "STATIC_CACHE_POLICY")
    for path in ("/", "/sw.js", "/manifest.webmanifest"):
        response = get(path)
        need(b"no-cache" in response or b"no-store" in response or b"max-age=0" in response,
             "ENTRYPOINT_CACHE_POLICY")


def adoption(store):
    cfg = adapter.read_config(store, chain)
    worker = types.ModuleType("pf_stable_reference")
    worker.__file__ = str(cutover.REFERENCE)
    exec(cutover.base.worker_reference(cutover.REFERENCE), worker.__dict__)
    worker.path_guard()
    worker.check_idle()
    helper = worker.get_tool()
    raw = (ROOT / "adoption-plan.json").read_bytes()
    plan = json.loads(raw)
    original = (ROOT / "nginx-before.conf").read_bytes()
    candidate = (ROOT / "nginx-stable.conf").read_bytes()
    need(plan == dict(genesis=plan.get("genesis"), before=chain.life.sha(original), after=chain.life.sha(candidate))
         and cfg["activeConfigSha256"] == plan["after"], "ADOPTION_PLAN_DRIFT")
    release, data = store.verify_web(plan["genesis"])
    need(data["commit"] == PIN and data["parent"] is None, "ADOPTION_GENESIS")
    current = store.current()
    need(current == plan["genesis"] or (ROOT / "adopted.json").is_file(), "ADOPTION_POINTER")
    driver = Adoption(helper, worker, release / "web", original, candidate)
    return chain.life.sha(raw), driver


def history():
    path = ROOT / "adoption"
    path.mkdir(mode=0o700, exist_ok=True)
    protected(path, 0o700)
    return [p for p in path.glob("*.json") if re.fullmatch(r"[0-9]+\.json", p.name)]


def reconcile(store, *, switch=False):
    identity, driver = adoption(store)
    receipts = sorted(history(), key=lambda p: int(p.stem))
    transactions = [chain.life.Transaction(p, identity, driver) for p in receipts]
    active = [t for t in transactions if t.state() in chain.life.PENDING]
    need(len(active) <= 1, "AMBIGUOUS_RECOVERY")
    if active:
        active[0].recover()
        if not switch:
            print("RECOVERED_BASELINE", flush=True)
            return
    if not switch:
        return
    if transactions and transactions[-1].state() == "ACTIVATED":
        driver.verify("candidate")
    else:
        journal = ROOT / "adoption" / (str((int(receipts[-1].stem) if receipts else 0) + 1) + ".json")
        chain.life.Transaction(journal, identity, driver).activate()
    seed(ROOT / "adopted.json", chain.canonical({"plan": identity, "status": "RELEASE_INFRASTRUCTURE_READY"}))
    print("RELEASE_INFRASTRUCTURE_READY " + PIN, flush=True)


def monitor_units():
    service = ("[Unit]\nDescription=Pure Function signed frontend health and recovery\n"
               "After=nginx.service\n"
               "[Service]\nType=oneshot\nUMask=0077\nTimeoutStartSec=450\n"
               "ExecStart=" + " ".join(COMMAND + ["monitor"]) + "\n")
    timer = ("[Unit]\nDescription=Check Pure Function signed release\n"
             "[Timer]\nOnBootSec=3min\nOnUnitInactiveSec=5min\n"
             "[Install]\nWantedBy=timers.target\n")
    for suffix, content in (("service", service), ("timer", timer)):
        seed(Path("/etc/systemd/system") / ("pf-release-health." + suffix), content.encode(), 0o644)
    run([SYSTEMCTL, "daemon-reload"])
    run([SYSTEMCTL, "enable", "pf-release-health.timer"])


def read_only_inventory(store, pending_check):
    """Verify the active signed release while holding existing locks; never repair or write host state."""
    lock_path = store.root / "lock"
    try:
        lock_info = lock_path.lstat()
    except FileNotFoundError:
        raise RuntimeError("STORE_LOCK_MISSING") from None
    need(stat.S_ISREG(lock_info.st_mode) and lock_info.st_uid == os.geteuid()
         and stat.S_IMODE(lock_info.st_mode) == 0o600, "STORE_LOCK_PROTECTION")
    with store.locked():
        need(not pending_check(), "PENDING_RELEASE_REQUIRES_REVIEW")
        pointer = store.current()
        need(pointer is not None and re.fullmatch(r"[a-f0-9]{64}", pointer), "ACTIVE_POINTER_MISSING")
        release, manifest = store.verify_web(pointer)
        need(store.current() == pointer, "ACTIVE_POINTER_CHANGED_DURING_INVENTORY")
        commit = manifest.get("commit")
        need(isinstance(commit, str) and re.fullmatch(r"[a-f0-9]{40}", commit), "ACTIVE_COMMIT_IDENTITY")
    return pointer, release, manifest


def monitor(store):
    if not (ROOT / "adopted.json").exists():
        if (ROOT / "adoption-plan.json").exists():
            reconcile(store)
        return
    pending = [p.name for p in store.releases.iterdir() if chain.life.digest_string(p.name)
               and operator.pending(chain, store, p.name)]
    need(len(pending) <= 1, "AMBIGUOUS_RECOVERY")
    if pending:
        store.operate(pending[0], "recover")
    current = store.current()
    _, active = store.verify_web(current)
    store.evidence("health", current, None)
    try:
        store.evidence("backup", current, active["parent"])
    except Exception:
        raise RuntimeError("BACKUP_FRESHNESS_CHECK_FAILED") from None
    print("RELEASE_HEALTH_PASS " + active["commit"], flush=True)


def setup(packet, fingerprint):
    install()
    need(chain.life.digest_string(fingerprint), "MAC_PUBLIC_KEY_FINGERPRINT")
    operator.enroll(chain, ROOT, packet / "signing.pub", "ENROLL " + fingerprint)
    store = chain.Store(ROOT)
    with store.locked(legacy=False):
        if (ROOT / "adopted.json").exists():
            print("RELEASE_INFRASTRUCTURE_ALREADY_READY", flush=True)
            return
        if not (ROOT / "adoption-plan.json").exists():
            with adapter.legacy(cutover, PIN, SEAL) as tx:
                identity = genesis(packet, tx, store)
                driver = tx.driver
                before = driver.configs["candidate"]
                baseline, _ = driver.target("candidate")
                cfg = module("contabo-stable-nginx")
                after = cfg.render(before, os.fsencode(baseline), os.fsencode(store.live),
                                   os.fsencode(store.retained), (HERE / "nginx-frontend-policy.conf").read_bytes())
                seed(ROOT / "nginx-before.conf", before)
                seed(ROOT / "nginx-stable.conf", after)
                seed(ROOT / "contabo-policy.json", chain.canonical(dict(legacyCommit=PIN, legacySeal=SEAL,
                     legacyLock=str(LOCK), activeConfigSha256=chain.life.sha(after))))
                seed(ROOT / "adoption-plan.json", chain.canonical(dict(genesis=identity,
                     before=chain.life.sha(before), after=chain.life.sha(after))))
    monitor_units()
    recovery = COMMAND + ["recover-adoption"]
    run(["/usr/bin/systemd-run", "--unit=pf-release-adoption", "--wait", "--collect",
         "--property=Type=exec", "--property=UMask=0077", "--property=RuntimeMaxSec=600",
         "--property=TimeoutStopSec=170", "--property=ExecStopPost=" + " ".join(recovery),
         *COMMAND, "adopt"], timeout=800)
    run([SYSTEMCTL, "start", "pf-release-health.timer"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("inventory", "setup", "adopt", "recover-adoption", "monitor",
                                         "prepare", "activate", "rollback"))
    parser.add_argument("packet", nargs="?", type=Path)
    parser.add_argument("identity", nargs="?")
    args = parser.parse_args()
    operator.strict_path(HERE)
    for name in SOURCES:
        protected(HERE / name)
    if args.mode == "inventory":
        if (ROOT / "adopted.json").exists():
            # Inventory is strictly read-only: no timer start, recovery, lock creation or evidence writes.
            store = chain.Store(ROOT)
            pending_check = lambda: [p.name for p in store.releases.iterdir() if chain.life.digest_string(p.name)
                                     and operator.pending(chain, store, p.name)]
            pointer, _, active = read_only_inventory(store, pending_check)
            print("LIVE_COMMIT " + active["commit"], flush=True)
            print("LIVE_POINTER " + pointer, flush=True)
            print("PF_ALREADY_READY", flush=True)
        elif (ROOT / "adoption-plan.json").exists():
            store = chain.Store(ROOT)
            with store.locked():
                plan = json.loads((ROOT / "adoption-plan.json").read_bytes())
                data = chain.bounded(store.load(plan["genesis"])[0] / "manifest.json", 2_000_000)
                print("PF_INVENTORY " + base64.b64encode(data).decode(), flush=True)
        else:
            with adapter.legacy(cutover, PIN, SEAL) as tx:
                _, raw = inventory(tx)
                print("PF_INVENTORY " + base64.b64encode(raw).decode(), flush=True)
        return
    if args.mode == "setup":
        setup(args.packet, args.identity)
        return
    store = chain.Store(ROOT)
    if args.mode in ("activate", "rollback"):
        path, target = store.load(args.identity)
        raw = chain.bounded(path / "seal.json", 4096)
        approval = args.mode.upper() + " " + args.identity + " " + chain.life.sha(raw)
        run([PYTHON, "-I", str(HERE / "contabo-chain-operator.py"), "--store", str(ROOT), args.mode,
             args.identity, "--approve", approval, "--approval-signature", str(args.packet)], timeout=675)
        with store.locked():
            expected = args.identity if args.mode == "activate" else target["parent"]
            need(store.current() == expected, "SIGNED_POINTER_DRIFT")
            _, live = store.verify_web(expected)
            print("RELEASE_ACTIVE " + live["commit"], flush=True)
        return
    with store.locked():
        if args.mode == "adopt":
            reconcile(store, switch=True)
        elif args.mode == "recover-adoption":
            if (ROOT / "adoption-plan.json").exists() and not (ROOT / "adopted.json").exists():
                reconcile(store)
        elif args.mode == "monitor":
            monitor(store)
        else:
            need((ROOT / "adopted.json").exists(), "ADOPTION_REQUIRED")
            release, manifest, _, _ = chain.signed(args.packet, store.key)
            _, current = store.load(store.current())
            need(current["commit"] != manifest["commit"], "COMMIT_ALREADY_ACTIVE")
            seal = store.prepare(args.packet)
            print("PF_PREPARED " + release + " " + seal, flush=True)


if __name__ == "__main__":
    try:
        need(os.geteuid() == 0 and sys.flags.isolated, "TRUSTED_ROOT_REQUIRED")
        chain = module("release-chain")
        cutover = module("contabo-cutover")
        adapter = module("contabo-chain-policy")
        operator = module("contabo-chain-operator")
        main()
    except Exception as exc:
        code = str(exc)
        print("HOLD: " + (code if re.fullmatch(r"[A-Z0-9_]{1,100}", code) else "INSTALLATION_CHECK_FAILED"),
              file=sys.stderr, flush=True)
        raise SystemExit(1)
