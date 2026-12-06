"""Private release state, scoped installation and rollback."""
import argparse
import datetime
from hashlib import sha256
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import time

CHECKPOINT = "eedcfe9a1648c13ea7101f389a73644df113269c"
TREE = "d600a965f7597f9be58aafc2b779c8ca3bddbcd3"
APP = "d9dae99b83993c220d0f7b40c04d8596136c27c3"
SCHEMA_SHA = "c3290dd6c1f2d919cfb61ecc91aaed7b32e6633c7fd45a7b761c8aec0cbaa2f2"
APP_TREE = "a2e329986eafc2c027aab26a3c1569566af6cd35"
UPSTREAM = "d65dacdb74d173f73839c98c09d74ddcc88a6502"
AGE_KEY = Path("/home/armin/pf-transfer/migration-20261204/age-key.txt")
REPO = "https://github.com/armshokri-debug/PUREFUNCTION-AISTUDIO.git"
SERVICES = ("db", "api-gw", "auth", "rest", "realtime", "storage", "imgproxy", "meta", "studio", "functions")
PROJECTS = {"control": 18751, "tenant": 18752}
GIB = 1024**3


class Blocked(RuntimeError):
    pass


def require(condition, reason):
    if not condition:
        raise Blocked(reason)


def private_run(args, timeout=60, data=None, cwd=None, diagnostic=None, umask=-1):
    env = {k: os.environ[k] for k in ("PATH", "HOME", "LANG") if k in os.environ}
    env.update(DOCKER_HOST="unix:///var/run/docker.sock", GIT_TERMINAL_PROMPT="0")
    result = subprocess.run(args, input=data, capture_output=True, timeout=timeout, cwd=cwd, env=env, umask=umask)
    if result.returncode and diagnostic:
        with diagnostic.open("ab") as out:
            out.write(result.stderr[-65536:])
    require(result.returncode == 0, f"{Path(args[0]).name} exit {result.returncode} ({args[1]})")
    return result.stdout.decode()


def atomic(path, value):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as handle:
        json.dump(value, handle, ensure_ascii=False)
        handle.write("\n")
        handle.flush()
        os.fsync(handle.fileno())
        pending = handle.name
    os.replace(pending, path)
    directory = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


class Release:
    def __init__(self, base, payload):
        self.base, self.payload = base, payload
        self.journal = base / "events.jsonl"
        self.record = base / "checkpoint.json"
        self.state = json.loads(self.record.read_text()) if self.record.exists() else {}
        require(self.state.get("source", CHECKPOINT) == CHECKPOINT, "checkpoint belongs to a different release")

    def mark(self, name, status, **data):
        line = {"stage": name, "status": status, "at": datetime.datetime.now(datetime.timezone.utc).isoformat(), **data}
        rendered = json.dumps(line, ensure_ascii=False)
        with self.journal.open("a") as log:
            log.write(rendered + "\n")
            log.flush()
            os.fsync(log.fileno())
        print(rendered, flush=True)

    def complete(self, name, **details):
        self.state.update(source=CHECKPOINT, **{name: details or True})
        atomic(self.record, self.state)
        self.mark(name, "passed", **details)

    def checkout(self, name, repo, ref, expected, tree=None):
        target = self.base / name
        if not target.exists():
            staging = Path(tempfile.mkdtemp(prefix=name + "-", dir=self.base))
            private_run(["git", "init", "--quiet", str(staging)])
            private_run(["git", "-C", str(staging), "fetch", "--quiet", "--depth=1", repo, ref], 180)
            # These are pinned, public sources. Non-root service UIDs must read the
            # copies mounted into their containers. The enclosing state stays 0700;
            # credentials and generated data never pass through this checkout.
            private_run(["git", "-C", str(staging), "checkout", "--quiet", "--detach", "FETCH_HEAD"],
                        90, umask=0o022)
            require(private_run(["git", "-C", str(staging), "rev-parse", "HEAD"]).strip() == expected,
                    f"{name} commit differs from the release pin")
            staging.rename(target)
        command = ["git", "-C", str(target)]
        require(private_run(command + ["rev-parse", "HEAD"]).strip() == expected, f"{name} commit drifted")
        if tree:
            require(private_run(command + ["rev-parse", "HEAD^{tree}"]).strip() == tree, f"{name} tree drifted")
        require(not private_run(command + ["status", "--porcelain", "--untracked-files=all"]).strip(),
                f"{name} checkout is modified")
        return target

    def projects(self):
        for plane, port in PROJECTS.items():
            yield plane, self.base / ("pf-clean-" + plane), port

    def preflight(self):
        require(os.geteuid() == 0 and socket.gethostname() == "vmi3804544", "execution requires the Contabo host")
        for program in ("docker", "git", "openssl", "age"):
            require(shutil.which(program), f"required dependency missing: {program}")
        require(AGE_KEY.is_file() and not AGE_KEY.is_symlink() and AGE_KEY.stat().st_mode & 0o077 == 0,
                "previous owner age identity unavailable")
        private_run(["docker", "compose", "version"])
        private_run(["docker", "info", "--format", "{{.ServerVersion}}"])
        require(os.cpu_count() >= 4, "insufficient host CPU for two scoped projects")
        available = self.have_capacity(2 if self.state.get("projects") else 8)
        self.complete("preflight", cpu=os.cpu_count(), memoryAvailableMiB=available // 1024**2,
                      diskFreeGiB=shutil.disk_usage(self.base).free // GIB)

    def have_capacity(self, minimum_ram):
        memory = Path("/proc/meminfo").read_text()
        available = int(re.search(r"^MemAvailable:\s+(\d+)", memory, re.M)[1]) * 1024
        require(available >= minimum_ram * GIB, f"requires {minimum_ram} GiB available memory")
        require(shutil.disk_usage(self.base).free >= 55 * GIB, "less than 55 GiB private installation headroom")
        return available

    def ownership(self, target):
        output = private_run(["docker", "ps", "-aq", "--filter", f"label=com.docker.compose.project={target.name}"])
        for identity in output.split():
            folder = private_run(["docker", "inspect", "--format",
                '{{index .Config.Labels "com.docker.compose.project.working_dir"}}', identity]).strip()
            require(folder == str(target) and (target / "installation.json").is_file(),
                    "found an unrelated Docker project with the same name")
        return bool(output.strip())

    def prepare(self, bootstrap, vendor, app):
        paths = list(self.projects())
        for plane, target, _ in paths:
            owned = self.ownership(target)
            if target.exists() and (not (target / "installation.json").is_file() or
                                    (target / "PREPARATION_INCOMPLETE").exists()):
                require(not owned, "incomplete project already has Docker services")
                retired = Path(tempfile.mkdtemp(prefix="preserved-incomplete-", dir=self.base))
                target.rename(retired / target.name)
            if not owned:
                with socket.socket() as test:
                    test.bind(("127.0.0.1", PROJECTS[plane]))
            if not target.exists():
                require((vendor / "docker/volumes/db/roles.sql").stat().st_mode & 0o004,
                        "public upstream initialization scripts must be readable by the database UID")
                bootstrap.build(target, vendor, PROJECTS[plane], app if plane == "tenant" else None)
            bootstrap.assert_ready(target)
        self.complete("definitions")
        for plane, target, _ in paths:
            self.mark(plane + "-services", "running")
            # Match the frozen passed invocation, including the project working directory.
            command = ["docker", "compose", "-p", target.name, "-f", "docker-compose.yml",
                       "-f", "compose.private.yml"]
            diagnostic = self.base / (plane + "-compose.log")
            if plane + "-images" not in self.state:
                private_run(command + ["pull", "--quiet", *SERVICES], 540, cwd=target, diagnostic=diagnostic)
                self.complete(plane + "-images")
            try:
                private_run(command + ["up", "--wait", "--wait-timeout", "210", "--quiet-pull", *SERVICES],
                            245, cwd=target, diagnostic=diagnostic)
            except (Blocked, subprocess.TimeoutExpired):
                with diagnostic.open("a") as out:
                    out.write(private_run(command + ["ps", "--all"], 15, cwd=target))
                raise
        self.complete("projects")

    def rollback(self, bootstrap):
        for _, target, _ in self.projects():
            if self.ownership(target):
                private_run(bootstrap.compose_command(target) + ["stop", "--timeout", "25", *SERVICES], 95)
        self.mark("rollback", "passed", volumesPreserved=True)

    def decrypt(self, folder):
        sealed = self.payload / "schema.tar.age"
        require(sealed.stat().st_size <= 1024**2 and sha256(sealed.read_bytes()).hexdigest() == SCHEMA_SHA,
                "encrypted schema does not match the verified CI output")
        archive = folder / "schema.tar"
        private_run(["age", "--decrypt", "--identity", str(AGE_KEY), "--output", str(archive),
                     str(sealed)], 30)
        allowed = {"pf-schema-only.dump": 100 * 1024**2, "pf-schema-receipt.json": 8192}
        with tarfile.open(archive, "r:") as bundle:
            members = bundle.getmembers()
            require(len(members) == len(allowed) and {m.name for m in members} == set(allowed),
                    "encrypted schema inventory invalid")
            for member in members:
                require(member.isfile() and 0 < member.size <= allowed[member.name], "encrypted schema member invalid")
                with bundle.extractfile(member) as source, (folder / member.name).open("xb") as output:
                    shutil.copyfileobj(source, output)
        return folder / "pf-schema-receipt.json"

    def sql(self, bootstrap, target, statement):
        return private_run(bootstrap.compose_command(target) + [
            "exec", "-T", "db", "psql", "-XqAt", "-U", "postgres", "-d", "postgres",
            "-v", "ON_ERROR_STOP=1", "-f", "-"], data=statement.encode()).strip()

    def install(self, bootstrap, application):
        with tempfile.TemporaryDirectory(prefix="app-only-", dir=self.base) as temp:
            receipt = self.decrypt(Path(temp))
            application.approved_baseline(receipt)
            for plane, target, _ in self.projects():
                self.mark(plane + "-ddl", "running")
                checks = {
                    "control": ("pf_platform.tenants", "pf_platform.operators", "pf_platform.audit"),
                    "tenant": ("public.clients", "public.workouts", "private.pf_tenant_entitlement"),
                }[plane]
                statement = "SELECT " + " || '|' || ".join(
                    f"(to_regclass('{name}') IS NOT NULL)::text" for name in checks) + ";"
                result = self.sql(bootstrap, target, statement)
                if result == "false|false|false":
                    require(plane + "-ddl" not in self.state, "verified schema disappeared")
                    tool = "/usr/lib/postgresql/17/bin/pg_restore"
                    application.install(target, plane, receipt,
                                        tool if Path(tool).is_file() else str(self.payload / "pg-restore"))
                    result = self.sql(bootstrap, target, statement)
                require(result == "true|true|true", f"{plane} schema is inconsistent")
                self.complete(plane + "-ddl")

    def inspect(self, bootstrap, smoke):
        sites = {}
        for plane, target, _ in self.projects():
            site = smoke.load(target)
            smoke.ready(site)
            sites[plane] = site
        require(all(sites["control"][key] != sites["tenant"][key] for key in ("project", "gateway", "anon", "service")),
                "private deployments unexpectedly share a credential")
        code, _ = smoke.call(sites["control"], "/rest/v1/rpc/pf_platform_snapshot", payload={})
        require(code in (401, 403), "anonymous central access was not blocked")
        code, _ = smoke.call(sites["tenant"], "/auth/v1/user", bearer=sites["control"]["service"])
        require(code in (401, 403), "control-plane credential crossed tenant boundary")
        self.complete("private-service-acceptance", mail=False, businessFlows=False)
        return sites

    def run(self, action):
        self.mark("preparation", "running", action=action)
        frozen = self.checkout("frozen", REPO, "refs/heads/freeze/pf-clean-bootstrap-eedcfe9", CHECKPOINT, TREE)
        sys.path.insert(0, str(frozen / "platform" / "clean-install"))
        sys.dont_write_bytecode = True
        import bootstrap
        if action == "rollback":
            return self.rollback(bootstrap)
        import application
        import importlib.util
        spec = importlib.util.spec_from_file_location("official_smoke",
            frozen / "platform" / "clean-install" / "official-smoke.py")
        smoke = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(smoke)
        self.preflight()
        vendor = self.checkout("upstream", "https://github.com/supabase/supabase.git",
                               "refs/tags/self-hosted/v0.8.6", UPSTREAM)
        app = self.checkout("app-source", REPO, APP, APP, APP_TREE)
        self.prepare(bootstrap, vendor, app)
        self.install(bootstrap, application)
        sites = self.inspect(bootstrap, smoke)
        self.measure(bootstrap)
        settings = self.base / "operator-enrollment.json"
        if settings.is_file():
            from commission import commission

            require(not settings.is_symlink() and settings.stat().st_mode & 0o077 == 0,
                    "operator enrollment must be private")
            option = json.loads(settings.read_text())
            commission(self, smoke, sites, option["organization"], option["operatorToken"])
        self.mark("operational-acceptance", "blocked", requires=["onboarding", "branded-email",
                  "browser", "production-like-workload", "release-manifest"])

    def measure(self, bootstrap):
        points = []
        for index in range(7):
            self.have_capacity(2)
            ids = []
            for _, target, _ in self.projects():
                ids += private_run(bootstrap.compose_command(target) + ["ps", "-q"]).split()
            require(len(ids) == len(PROJECTS) * len(SERVICES), "measured deployments differ from the expected services")
            stats = private_run(["docker", "stats", "--no-stream", "--format", "{{json .}}", *ids], 15)
            points.append([{"name": item["Name"], "cpu": item["CPUPerc"], "ram": item["MemUsage"],
                            "blockIO": item["BlockIO"]} for item in map(json.loads, stats.splitlines())])
            if index < 6:
                time.sleep(10)
        atomic(self.base / "idle-capacity.json", {"samples": points, "mode": "idle", "commercialCapacityVerified": False})
        self.complete("idle-capacity", samples=len(points))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("run", "rollback"))
    parser.add_argument("state", type=Path)
    parser.add_argument("payload", type=Path)
    options = parser.parse_args()
    os.umask(0o077)
    with (options.state / "execution.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("اجرای قبلی هنوز فعال است.", flush=True)
            return 75
        work = Release(options.state, options.payload)
        try:
            work.run(options.action)
        except (RuntimeError, ValueError, OSError, subprocess.SubprocessError) as error:
            reason = str(error) if isinstance(error, Blocked) else type(error).__name__
            work.mark(options.action, "blocked", reason=reason)
            return 1
    return 0 if options.action == "rollback" else 4


if __name__ == "__main__":
    sys.exit(main())
