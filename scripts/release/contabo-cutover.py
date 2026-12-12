#!/usr/bin/env python3
"""Frontend-only Contabo cutover adapter. Review on an isolated host first.

Seal an already rehearsed, digest-bound preparation; activate only with an
explicit matching owner authorization. No database migration or account write.
Production execution requires a root-owned reviewed operator installation.
"""
import argparse
from contextlib import contextmanager
import datetime as dt
import importlib.util
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import stat
import subprocess
import sys
sys.dont_write_bytecode = True  # Never mutate a sealed operator installation.
import tempfile
import types

HERE = Path(__file__).resolve().parent
REFERENCE = HERE / "verified" / "contabo-collaboration-v5.sh"


def module(name, filename):
    spec = importlib.util.spec_from_file_location(name, HERE / filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


base = module("pf_baseline", "contabo-baseline.py")
life = module("pf_lifecycle", "frontend-lifecycle.py")
BASE = base.BASE
need = base.need
sha = base.sha


def protected(path, directory=False):
    info = path.lstat()
    kind = stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)
    need(kind and info.st_uid == 0 and not info.st_mode & 0o022, "UNPROTECTED_OPERATOR_INPUT")
    if not directory:
        need(info.st_nlink == 1, "UNEXPECTED_HARDLINK")


def trusted_installation():
    need(os.geteuid() == 0 and sys.flags.isolated, "ROOT_ISOLATED_PYTHON_REQUIRED")
    for path in [HERE, *HERE.parents]:
        protected(path, True)
    for name in ("contabo-cutover.py", "contabo-baseline.py", "contabo-prepare.py",
                 "frontend-lifecycle.py", "frontend-stage.mjs"):
        protected(HERE / name)
    protected(REFERENCE.parent, True)
    protected(REFERENCE)
    need(bool(re.fullmatch(r"/[A-Za-z0-9_./-]+", str(HERE))), "OPERATOR_PATH")


def read_protected(path):
    protected(path)
    need(path.stat().st_size <= 2_000_000, "RECEIPT_SIZE")
    return path.read_bytes()


def fresh(value, hours):
    now = dt.datetime.now(dt.timezone.utc)
    when = dt.datetime.fromisoformat(value)
    need(when.tzinfo is not None and dt.timedelta(0) <= now - when <= dt.timedelta(hours=hours),
         "STALE_PREPARATION")


def preparation_contract(p, candidate, require_fresh):
    need(p.get("version") == 1 and p.get("status") == "HOST_PREPARATION_PASS_NOT_ACTIVATED"
         and p.get("candidate") == candidate and p.get("baseline") == BASE
         and base.digest(p.get("planSha256")) and base.digest(p.get("transitionSha256"))
         and p.get("database") == {"mode": "retain", "migrations": []}
         and p.get("nginxRendererSandbox") == "PASS"
         and p.get("actualCandidateLifecycle") == "PASS_ISOLATED_UNPRIVILEGED", "PREPARATION_CONTRACT")
    restored = p.get("restore", {})
    need(restored.get("catalog") == "PASS" and restored.get("dataPreservation") == "PASS"
         and isinstance(restored.get("restoredTables"), int) and restored["restoredTables"] > 0,
         "BACKUP_RESTORE_REQUIRED")
    evidence = p.get("baselineEvidence", {})
    need(evidence.get("status") == "READ_ONLY_BASELINE_PASS" and evidence.get("baseline") == BASE
         and evidence.get("database") == "retain" and evidence.get("migrations") == []
         and all(base.digest(evidence.get(k)) for k in ("baselineManifestSha256", "activationReceiptSha256",
                 "configSha256", "freshBackupManifestSha256")), "BASELINE_EVIDENCE")
    if require_fresh:
        fresh(p["utc"], 24)
        fresh(evidence["utc"], 24)
    return evidence


def read_preparation(worker, candidate, expected, require_fresh):
    stage = worker.STATE / "frontend-prepared" / candidate
    for path in (stage.parent, stage):
        need(worker.secure_dir(path), "PRIVATE_PREPARATION_REQUIRED")
    raw = read_protected(stage / "PREPARATION.json")
    need(base.digest(expected) and sha(raw) == expected, "PREPARATION_DIGEST")
    p = json.loads(raw)
    evidence = preparation_contract(p, candidate, require_fresh)
    transition = life.load_review(stage, p["transitionSha256"])
    need(transition["candidate"] == candidate and transition["planSha256"] == p["planSha256"]
         and transition["baselineManifestSha256"] == evidence["baselineManifestSha256"], "TRANSITION_IDENTITY")
    manifest = read_protected(stage / "BASELINE.json")
    need(sha(manifest) == evidence["baselineManifestSha256"], "BASELINE_MANIFEST_DIGEST")
    original = base.inventory(json.loads(manifest))
    rollback = transition["roots"]["rollback"]
    need(all(rollback.get(k) == v for k, v in original.items())
         and all(k in original or k.startswith("assets/") for k in rollback), "ROLLBACK_BASELINE_MISMATCH")
    return stage, p, transition, evidence, original


def render_root(raw, old, target):
    need(isinstance(raw, bytes) and b"\0" not in raw, "CONFIG_BYTES")
    for path in (old, target):
        need(bool(re.fullmatch(r"/var/www/[A-Za-z0-9_./-]+", str(path)))
             and ".." not in path.parts, "UNSAFE_WEBROOT")
    old_bytes, target_bytes = str(old).encode(), str(target).encode()
    pattern = rb"(?m)^([ \t]*root[ \t]+)" + re.escape(old_bytes) + rb"([ \t]*;[ \t]*(?:#[^\r\n]*)?)$"
    need(raw.count(old_bytes) == 1 and target_bytes not in raw, "AMBIGUOUS_ROOT")
    output, count = re.subn(pattern, lambda m: m[1] + target_bytes + m[2], raw)
    need(count == 1 and output.replace(target_bytes, old_bytes) == raw, "ROOT_RENDER_REFUSED")
    return output


def config_set(worker, candidate, evidence):
    path = worker.STATE / "nginx.candidate.v5"
    before = read_protected(path)
    need(sha(before) == evidence["configSha256"], "ORIGINAL_CONFIG_DIGEST")
    activated = read_protected(worker.STATE / worker.V5_JOURNAL)
    need(sha(activated) == evidence["activationReceiptSha256"]
         and json.loads(activated).get("status") == "ACTIVATED", "ORIGINAL_ACTIVATION_DRIFT")
    output = Path("/var/www") / ("pf-frontend-" + candidate + "-transition")
    return output, {"original": before,
                    "candidate": render_root(before, worker.NEW, output / "candidate"),
                    "rollback": render_root(before, worker.NEW, output / "rollback")}


def public_transition_root(path):
    protected(path, True)
    need(stat.S_IMODE(path.stat().st_mode) == 0o755, "WEBROOT_TRAVERSAL_MODE")


def verify_public_access(output, transition):
    account = pwd.getpwnam("nobody")
    need(account.pw_uid != 0 and account.pw_gid != 0, "UNPRIVILEGED_ACCOUNT")
    # Open the real published paths, without a staging copy or a privileged
    # reader. HTTPS/worker checks during preparation separately run Nginx.
    paths = {str(output / label / name): digest
             for label, files in transition["roots"].items() for name, digest in files.items()}
    probe = ("import hashlib,json,sys; from pathlib import Path; "
             "sys.exit(not all(hashlib.sha256(Path(p).read_bytes()).hexdigest()==h "
             "for p,h in json.load(sys.stdin).items()))")
    result = subprocess.run(["/usr/bin/python3", "-I", "-c", probe],
                            input=json.dumps(paths).encode(), stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, cwd="/", env={"LC_ALL": "C"}, timeout=60,
                            user=account.pw_uid, group=account.pw_gid, extra_groups=[])
    need(result.returncode == 0, "UNPRIVILEGED_WEBROOT_READ_FAILED")


def sync_directory(path):
    fd = os.open(path, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def verify_webroot_tree(worker, path, files, label):
    try:
        worker.tree(path, files, True)
    except (worker.Stop, worker.Hold):
        raise life.Hold("ROOT_INVENTORY_DRIFT_" + label.upper()) from None


def publish_roots(worker, stage, output, transition, assert_baseline):
    protected(output.parent, True)
    if not os.path.lexists(output):
        with tempfile.TemporaryDirectory(prefix=".pf-cutover-", dir=output.parent) as tmp:
            artifact = Path(tmp) / "transition"
            artifact.mkdir(mode=0o755)
            artifact.chmod(0o755)  # Explicitly override the private operator umask.
            public_transition_root(artifact)
            for label, files in transition["roots"].items():
                target = artifact / label
                target.mkdir(mode=0o755)
                for name, digest in files.items():
                    source = stage / label / name
                    protected(source)
                    data = source.read_bytes()
                    need(sha(data) == digest, "STAGED_FILE_DRIFT")
                    dest = target / name
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    with dest.open("xb") as stream:
                        stream.write(data)
                        stream.flush()
                        os.fchmod(stream.fileno(), 0o644)
                        os.fsync(stream.fileno())
                for directory in [target, *[p for p in target.rglob("*") if p.is_dir()]]:
                    directory.chmod(0o755)
                verify_webroot_tree(worker, target, files, label)
            for directory in sorted([artifact, *[p for p in artifact.rglob("*") if p.is_dir()]],
                                    key=lambda p: len(p.parts), reverse=True):
                sync_directory(directory)
            need(not os.path.lexists(output), "WEBROOT_ALREADY_EXISTS")
            artifact.rename(output)
            sync_directory(output.parent)
    protected(output, True)
    mode = stat.S_IMODE(output.stat().st_mode)
    need(mode in (0o700, 0o755), "WEBROOT_TRAVERSAL_MODE")
    need(set(p.name for p in output.iterdir()) == {"candidate", "rollback"}, "OUTPUT_INVENTORY")
    for label, files in transition["roots"].items():
        verify_webroot_tree(worker, output / label, files, label)
    if mode == 0o700:
        # Repair only the known historical umask failure, with exact verified
        # content and the original baseline still active under the shared lock.
        assert_baseline()
        output.chmod(0o755)
        sync_directory(output)
    public_transition_root(output)
    verify_public_access(output, transition)


def check_other_transactions(parent, candidate):
    for stage in parent.iterdir():
        if stage.name == candidate or not re.fullmatch(r"[a-f0-9]{40}", stage.name):
            continue
        protected(stage, True)
        journal = stage / "ACTIVATION.json"
        if os.path.lexists(journal):
            record = json.loads(read_protected(journal))
            need(record.get("version") == 1 and base.digest(record.get("identity"))
                 and record.get("state") in life.ALL_STATES, "HISTORICAL_JOURNAL_UNRECOGNIZED")
            need(record["state"] not in life.PENDING, "PRIOR_TRANSACTION_REQUIRES_RECOVERY")


def seal(candidate, preparation_digest, reviewed_plan=None):
    with base.locked_evidence(REFERENCE) as (worker, helper, _, attestation, _, assert_current):
        if reviewed_plan is not None:
            stage = worker.STATE / "frontend-prepared" / candidate
            need(worker.secure_dir(stage.parent) and worker.secure_dir(stage), "PRIVATE_PREPARATION_REQUIRED")
            preparation_digest = sha(read_protected(stage / "PREPARATION.json"))
        stage, receipt, transition, evidence, _ = read_preparation(worker, candidate, preparation_digest, True)
        if reviewed_plan is not None:
            need(receipt["planSha256"] == reviewed_plan, "PREPARATION_PLAN_DRIFT")
        for key in ("baselineManifestSha256", "activationReceiptSha256", "configSha256",
                    "freshBackupManifestSha256"):
            need(attestation[key] == evidence[key], "PREPARATION_EVIDENCE_DRIFT")
        need(not os.path.lexists(stage / "ACTIVATION.json"), "ACTIVATION_JOURNAL_EXISTS")
        check_other_transactions(stage.parent, candidate)
        output, configs = config_set(worker, candidate, evidence)
        publish_roots(worker, stage, output, transition, assert_current)
        assert_current()
        record = {"version": 1, "status": "SEALED_NOT_ACTIVATED", "candidate": candidate,
                  "baseline": BASE, "preparationSha256": preparation_digest,
                  "configHashes": {k: sha(v) for k, v in configs.items()},
                  "database": {"mode": "retain", "migrations": []}}
        data = (json.dumps(record, sort_keys=True) + "\n").encode()
        path = stage / "CUTOVER.json"
        if os.path.lexists(path):
            need(read_protected(path) == data, "SEALED_PLAN_CHANGED")
        else:
            life.atomic(path, data)
        print("RESULT: SEALED_NOT_ACTIVATED " + candidate + " " + sha(data), flush=True)


def prepare_and_seal(args):
    need(args.plan and args.build_dir and base.digest(args.plan_sha256), "REVIEWED_INPUTS_REQUIRED")
    worker = types.ModuleType("pf_v5_prepare_reference")
    worker.__file__ = str(REFERENCE)
    exec(base.worker_reference(REFERENCE), worker.__dict__)
    worker.path_guard()
    stage = worker.STATE / "frontend-prepared" / args.candidate
    if not os.path.lexists(stage):
        module("pf_prepare", "contabo-prepare.py").prepare(args)
    seal(args.candidate, None, args.plan_sha256)


class HostDriver:
    def __init__(self, worker, helper, output, configs, transition, original):
        self.worker, self.helper, self.output = worker, helper, output
        self.configs, self.transition, self.original = configs, transition, original

    def current_variant(self):
        raw = self.helper.CFG.read_bytes()
        return next((name for name, value in self.configs.items() if raw == value), "unknown")

    def current(self):
        variant = self.current_variant()
        return "baseline" if variant in ("original", "rollback") else variant

    def target(self, variant):
        if variant == "original":
            return self.worker.NEW, self.original
        return self.output / variant, self.transition["roots"][variant]

    def database(self):
        _, psql = self.worker.live_psql(self.helper)
        life.need(self.worker.db_mode(psql) == "applied", "DATABASE_CONTRACT_DRIFT")

    def verify(self, label):
        variant = self.current_variant()
        life.need(self.current() == label and variant in self.configs, "ACTIVE_CONFIG_MISMATCH")
        root, files = self.target(variant)
        verify_webroot_tree(self.worker, root, files, variant)
        try:
            self.worker.ready(self.helper, root, self.configs[variant])
        except (self.worker.Stop, self.worker.Hold, self.helper.Hold):
            raise life.Hold("LIVE_READINESS_FAILED_" + variant.upper()) from None
        self.database()

    def apply(self, label):
        life.need(self.current_variant() in self.configs, "UNKNOWN_CONFIG_NO_WRITE")
        variant = "candidate" if label == "candidate" else "rollback"
        root, files = self.target(variant)
        verify_webroot_tree(self.worker, root, files, variant)
        self.database()
        master = self.helper.master_identity()
        previous = set(self.helper.worker_generation(master))
        life.need(bool(previous), "NO_NGINX_WORKERS")
        # No migration means no write freeze is needed. Retained hashed assets
        # keep both browser generations compatible. Never force-kill old workers.
        try:
            self.helper.change_config(self.configs[variant])
        except self.helper.Hold:
            raise life.Hold("NGINX_CONFIG_CHANGE_FAILED_" + variant.upper()) from None
        def drained():
            current = self.helper.worker_generation(master)
            return bool(set(current) - previous) and not (set(current) & previous)
        life.poll(drained, "OLD_WORKERS_NOT_DRAINED", timeout=60)


@contextmanager
def cutover_context(candidate, seal_digest, require_fresh):
    worker = types.ModuleType("pf_v5_cutover_reference")
    worker.__file__ = str(REFERENCE)
    exec(base.worker_reference(REFERENCE), worker.__dict__)
    worker.path_guard()
    need(worker.SHA == BASE, "BASELINE_IDENTITY")
    lock = base.existing_lock(worker.PLAN / "cutover.lock")
    try:
        worker.check_idle()
        stage = worker.STATE / "frontend-prepared" / candidate
        protected(stage, True)
        if require_fresh:
            check_other_transactions(stage.parent, candidate)
        raw = read_protected(stage / "CUTOVER.json")
        need(base.digest(seal_digest) and sha(raw) == seal_digest, "SEAL_DIGEST")
        sealed = json.loads(raw)
        need(sealed.get("version") == 1 and sealed.get("status") == "SEALED_NOT_ACTIVATED"
             and sealed.get("candidate") == candidate and sealed.get("baseline") == BASE
             and sealed.get("database") == {"mode": "retain", "migrations": []}, "SEAL_CONTRACT")
        stage, _, transition, evidence, original = read_preparation(
            worker, candidate, sealed["preparationSha256"], require_fresh)
        output, configs = config_set(worker, candidate, evidence)
        need(sealed["configHashes"] == {k: sha(v) for k, v in configs.items()}, "CONFIG_SEAL_DRIFT")
        public_transition_root(output)
        for label, files in transition["roots"].items():
            verify_webroot_tree(worker, output / label, files, label)
        helper = worker.get_tool()
        if require_fresh:
            _, backup = worker.backup_pick(helper)
            need(backup == evidence["freshBackupManifestSha256"], "FRESH_REHEARSED_BACKUP_REQUIRED")
        journal = stage / "ACTIVATION.json"
        if os.path.lexists(journal):
            read_protected(journal)
        driver = HostDriver(worker, helper, output, configs, transition, original)
        yield life.Transaction(journal, seal_digest, driver)
    finally:
        os.close(lock)


def worker_mode(mode, candidate, seal_digest, approval):
    if mode in ("activate", "rollback"):
        need(approval == mode.upper() + " " + candidate + " " + seal_digest, "EXPLICIT_APPROVAL_REQUIRED")
    with cutover_context(candidate, seal_digest, mode == "activate") as tx:
        if mode == "activate":
            tx.activate()
        elif mode == "rollback":
            tx.rollback()
        elif mode == "recover":
            if tx.state() in life.PENDING:
                tx.recover()
        else:
            need(mode == "status", "UNKNOWN_MODE")
            for path in sorted(tx.path.parent.glob("ACTIVATION.json.failure-*.json"))[-8:]:
                record = json.loads(read_protected(path))
                operation, code = record.get("operation", ""), record.get("code", "")
                need(record.get("identity") == seal_digest
                     and operation in ("activation", "automatic_rollback", "explicit_rollback", "recovery")
                     and isinstance(code, str) and re.fullmatch(r"[A-Z0-9_]{1,96}", code),
                     "FAILURE_RECEIPT_CONTRACT")
                print("DIAGNOSTIC: " + operation.upper() + "_" + code, flush=True)
        print("RESULT: " + (tx.state() or "SEALED_NOT_ACTIVATED") + " " + candidate, flush=True)


def launch(mode, candidate, seal_digest, approval):
    need(approval == mode.upper() + " " + candidate + " " + seal_digest, "EXPLICIT_APPROVAL_REQUIRED")
    # Use a fixed per-candidate unit so two launchers cannot start the same
    # release simultaneously. ExecStopPost is independent of the SSH session
    # and never replays activation, only an already-pending journal.
    script = str(HERE / "contabo-cutover.py")
    recover = "/usr/bin/python3 -I -u " + script + " --recover --candidate " + candidate + " --seal-sha256 " + seal_digest
    cmd = ["/usr/bin/systemd-run", "--unit=pf-frontend-" + candidate, "--wait", "--collect",
           "--property=Type=exec", "--property=RuntimeMaxSec=480", "--property=TimeoutStopSec=150",
           "--property=UMask=0077", "--property=ExecStopPost=" + recover,
           "/usr/bin/python3", "-I", "-u", script, "--worker-" + mode,
           "--candidate", candidate, "--seal-sha256", seal_digest, "--approval", approval]
    result = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    worker_mode("status", candidate, seal_digest, "")
    need(result.returncode == 0, "SYSTEMD_OPERATION_FAILED")


def self_test():
    with tempfile.TemporaryDirectory(prefix="pf-webroot-mode-") as tmp:
        root = Path(tmp) / "transition"
        old_umask = os.umask(0o077)
        try:
            root.mkdir(mode=0o755)
            need(stat.S_IMODE(root.stat().st_mode) == 0o700, "UMASK_REGRESSION_FIXTURE")
            root.chmod(0o755)
            need(stat.S_IMODE(root.stat().st_mode) == 0o755, "WEBROOT_MODE_REGRESSION")
        finally:
            os.umask(old_umask)
    old = Path("/var/www/pf-frontend-16ebf11")
    target = Path("/var/www/pf-frontend-candidate/candidate")
    config = b"server {\n  root /var/www/pf-frontend-16ebf11; # preserved\n  location / { try_files $uri /index.html; }\n}\n"
    expected = config.replace(str(old).encode(), str(target).encode())
    need(render_root(config, old, target) == expected, "SELFTEST_RENDER")
    for invalid in (config + config, b"root /wrong;\n", config + b"# /var/www/pf-frontend-16ebf11\n"):
        try:
            render_root(invalid, old, target)
        except base.Hold:
            continue
        raise AssertionError("ambiguous root accepted")
    p = {"version": 1, "status": "HOST_PREPARATION_PASS_NOT_ACTIVATED", "candidate": "a" * 40,
         "baseline": BASE, "planSha256": "b" * 64, "transitionSha256": "c" * 64,
         "database": {"mode": "retain", "migrations": []}, "nginxRendererSandbox": "PASS",
         "actualCandidateLifecycle": "PASS_ISOLATED_UNPRIVILEGED",
         "restore": {"catalog": "PASS", "dataPreservation": "PASS", "restoredTables": 3},
         "baselineEvidence": {"status": "READ_ONLY_BASELINE_PASS", "baseline": BASE,
             "database": "retain", "migrations": [], **{k: "d" * 64 for k in
             ("baselineManifestSha256", "activationReceiptSha256", "configSha256", "freshBackupManifestSha256")}}}
    preparation_contract(p, "a" * 40, False)
    for bad in (dict(p, database={"mode": "retain", "migrations": ["old.sql"]}),
                dict(p, actualCandidateLifecycle="PENDING"), dict(p, restore={})):
        try:
            preparation_contract(bad, "a" * 40, False)
        except base.Hold:
            continue
        raise AssertionError("unrehearsed preparation accepted")
    print("PASS: exact one-root renderer, ambiguous-config refusal, preparation and no-SQL contracts")


def publish_test():
    need(os.geteuid() == 0, "ROOT_TEST_REQUIRED")
    worker = types.ModuleType("pf_v5_publication_test")
    worker.__file__ = str(REFERENCE)
    exec(base.worker_reference(REFERENCE), worker.__dict__)
    with tempfile.TemporaryDirectory(prefix="pf-webroot-test-", dir="/var/tmp") as tmp:
        root = Path(tmp)
        root.chmod(0o755)
        stage, output = root / "stage", root / "transition"
        files = {"index.html": sha(b"entry"), "assets/entry.js": sha(b"entry")}
        transition = {"roots": {"candidate": files, "rollback": files}}
        for label in transition["roots"]:
            for name in files:
                path = stage / label / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"entry")
        publish_roots(worker, stage, output, transition, lambda: None)
        identity = output.stat().st_ino
        output.chmod(0o700)
        try:
            verify_public_access(output, transition)
            raise AssertionError("historical mode was readable")
        except base.Hold as exc:
            need(str(exc) == "UNPRIVILEGED_WEBROOT_READ_FAILED", "WRONG_PROBE_FAILURE")
        def deny_repair():
            raise base.Hold("BASELINE_CHANGED")
        try:
            publish_roots(worker, stage, output, transition, deny_repair)
            raise AssertionError("repair accepted changed baseline")
        except base.Hold as exc:
            need(str(exc) == "BASELINE_CHANGED" and stat.S_IMODE(output.stat().st_mode) == 0o700,
                 "REPAIR_CHANGED_DENIED_ROOT")
        publish_roots(worker, stage, output, transition, lambda: None)
        publish_roots(worker, stage, output, transition, deny_repair)
        need(output.stat().st_ino == identity, "REPAIR_REPLACED_EXISTING_ARTIFACT")
        output.chmod(0o700)
        (output / "candidate" / "index.html").write_bytes(b"altered")
        try:
            publish_roots(worker, stage, output, transition, lambda: None)
            raise AssertionError("altered artifact was made public")
        except life.Hold as exc:
            need(str(exc) == "ROOT_INVENTORY_DRIFT_CANDIDATE"
                 and stat.S_IMODE(output.stat().st_mode) == 0o700, "DIRTY_WEBROOT_EXPOSED")
        history = root / ("a" * 40)
        history.mkdir()
        journal = history / "ACTIVATION.json"
        journal.write_text(json.dumps({"version": 1, "identity": "c" * 64, "state": "ROLLING_BACK"}))
        before = journal.read_bytes()
        try:
            check_other_transactions(root, "b" * 40)
            raise AssertionError("pending prior transaction accepted")
        except base.Hold as exc:
            need(str(exc) == "PRIOR_TRANSACTION_REQUIRES_RECOVERY" and journal.read_bytes() == before,
                 "PRIOR_JOURNAL_CHANGED")
        journal.write_text(json.dumps({"version": 1, "identity": "c" * 64, "state": "RECOVERED_BASELINE"}))
        check_other_transactions(root, "b" * 40)
    print("PASS: production publisher under umask 0077, non-root read, guarded repair and drift refusal")


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group(required=True)
    for name in ("self-test", "publish-test", "prepare-and-seal", "seal", "activate",
                 "rollback", "recover", "status", "worker-activate", "worker-rollback"):
        modes.add_argument("--" + name, action="store_true")
    parser.add_argument("--candidate")
    parser.add_argument("--preparation-sha256")
    parser.add_argument("--plan", type=Path)
    parser.add_argument("--plan-sha256")
    parser.add_argument("--build-dir", type=Path)
    parser.add_argument("--seal-sha256")
    parser.add_argument("--approval", default="")
    args = parser.parse_args()
    try:
        if args.self_test:
            self_test()
        elif args.publish_test:
            publish_test()
        else:
            trusted_installation()
            need(isinstance(args.candidate, str) and re.fullmatch(r"[a-f0-9]{40}", args.candidate)
                 and args.candidate != BASE, "CANDIDATE_REQUIRED")
            if args.prepare_and_seal:
                prepare_and_seal(args)
            elif args.seal:
                need(base.digest(args.preparation_sha256), "PREPARATION_DIGEST_REQUIRED")
                seal(args.candidate, args.preparation_sha256)
            else:
                need(base.digest(args.seal_sha256), "SEAL_DIGEST_REQUIRED")
                if args.activate or args.rollback:
                    launch("activate" if args.activate else "rollback", args.candidate, args.seal_sha256, args.approval)
                else:
                    mode = "activate" if args.worker_activate else "rollback" if args.worker_rollback else "recover" if args.recover else "status"
                    worker_mode(mode, args.candidate, args.seal_sha256, args.approval)
    except (base.Hold, life.Hold) as exc:
        # Only closed, machine-readable labels leave the operator.
        label = str(exc)
        print("HOLD: " + (label if re.fullmatch(r"[A-Z0-9_]+", label) else "OPERATOR_HELD"), file=sys.stderr)
        sys.exit(1)
    except Exception as exc:
        print("HOLD: " + type(exc).__name__ + "; private details withheld; inspect journal before retry", file=sys.stderr)
        sys.exit(1)
