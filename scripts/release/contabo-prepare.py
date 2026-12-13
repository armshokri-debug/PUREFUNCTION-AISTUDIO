#!/usr/bin/env python3
"""Prepare a reviewed frontend on the trusted Contabo host without activation.

Uses the exact protected V5 baseline, stages two private immutable review roots,
and rehearses a fresh encrypted backup on a disposable network-none database.
No live webroot/configuration, account, SQL migration or running service changes.
The operator must supply an independently reviewed production build and plan.
"""
import argparse
import datetime as dt
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
sys.dont_write_bytecode = True  # Never mutate a sealed operator installation.
import tempfile

HERE = Path(__file__).resolve().parent
BASE = "16ebf116a37290a68889267c1a88f8b75de00cb6"


def module(name, filename):
    spec = importlib.util.spec_from_file_location(name, HERE / filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


baseline = module("pf_baseline", "contabo-baseline.py")
lifecycle = module("pf_lifecycle", "frontend-lifecycle.py")
need = baseline.need
sha = baseline.sha


def binding(receipt, candidate, plan_digest, baseline_digest):
    need(receipt["candidate"] == candidate and receipt["baseline"] == BASE
         and receipt["planSha256"] == plan_digest
         and receipt["baselineManifestSha256"] == baseline_digest
         and receipt["database"] == {"mode": "retain", "migrations": []}, "TRANSITION_BINDING")


def private_directory(path):
    if not os.path.lexists(path):
        path.mkdir(mode=0o700)
    info = path.lstat()
    need(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid()
         and stat.S_IMODE(info.st_mode) == 0o700, "PRIVATE_STAGE_REQUIRED")


def frozen_file(path, data):
    with path.open("xb") as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    path.chmod(0o600)


def fsync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def sync_tree(root):
    for path in root.rglob("*"):
        if path.is_file():
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
    for path in sorted((p for p in root.rglob("*") if p.is_dir()), key=lambda p: len(p.parts), reverse=True):
        fsync_dir(path)
    fsync_dir(root)


def restore_backup(worker, helper, name, digest, scratch):
    # All data writes below are restricted to V5's independently guarded
    # network-none restore container and this disposable private directory.
    worker.check_scratch_absent()
    worker.resources()
    need(shutil.which("age") and shutil.which("docker"), "RESTORE_TOOLS")
    need(worker.IDENTITY.stat().st_mode & 0o077 == 0, "RECOVERY_IDENTITY")
    folder = worker.BACKUPS / name
    ident, live = worker.live_psql(helper)
    need(worker.db_mode(live) == "applied", "LIVE_CONTRACT")
    image = json.loads(worker.run("docker", "inspect", ident))[0]["Image"]
    need(re.fullmatch(r"sha256:[0-9a-f]{64}", image), "RESTORE_IMAGE")
    helper.backup(worker.BACKUPS, name, expected=digest, max_age=24)
    storage = worker.restore_storage(folder, scratch / "storage")
    with worker.scratch_db(ident, image) as (dx, dbopt, psql0):
        psql = psql0 + ["-v", "VERBOSITY=verbose", "-d", "postgres"]
        worker.check_sandbox(dx, ident)
        worker.restore_roles(psql0, folder)
        worker.pipe_checked([worker.age_argv(folder / "database.dump.age"),
                             dx + ["pg_restore", *dbopt, "-d", "template1", "--create", "--exit-on-error"]])
        worker.check_sandbox(dx, ident)
        counts = worker.inventory_from_archive(dx, folder)
        checks = []
        for (schema, table), count in sorted(counts.items()):
            need(re.fullmatch(r"[a-z0-9_]+", schema) and re.fullmatch(r"[a-z0-9_]+", table)
                 and isinstance(count, int) and count >= 0, "ARCHIVE_IDENTIFIER")
            checks.append(f'(SELECT count(*)={count} FROM ONLY "{schema}"."{table}")')
        need(bool(checks) and worker.pg(psql, "SET statement_timeout='45s'; SELECT "
             + " AND ".join(checks) + ";", "Restore row counts") == b"t", "RESTORE_COUNTS")
        # No migration or test writes on the restored data. Check the deployed
        # collaboration contract, exact private publication and direct-write denial.
        initial = worker.data_state(psql, False)
        need(worker.db_mode(psql) == "applied", "RESTORED_CONTRACT")
        contract = """BEGIN READ ONLY; SET LOCAL statement_timeout='15s';
SELECT current_setting('server_version_num')::int BETWEEN 170000 AND 179999
AND (SELECT array_agg(tablename::text ORDER BY tablename) FROM pg_publication_tables
     WHERE pubname='supabase_realtime' AND schemaname='public') = ARRAY['exercises','messages']
AND NOT has_table_privilege('authenticated','public.coach_notes_secure','INSERT')
AND NOT has_table_privilege('authenticated','public.coach_notes_secure','UPDATE')
AND NOT has_table_privilege('authenticated','public.coach_notes_secure','DELETE')
AND NOT has_table_privilege('anon','public.coach_notes_secure','INSERT')
AND NOT has_table_privilege('anon','public.coach_notes_secure','UPDATE')
AND NOT has_table_privilege('anon','public.coach_notes_secure','DELETE')
AND has_table_privilege('authenticated','public.coach_notes_secure','SELECT');
ROLLBACK;"""
        need(worker.pg(psql, contract, "Restored security catalog") == b"t", "RESTORED_SECURITY")
        need(worker.data_state(psql, False) == initial, "RESTORE_DATA_CHANGED")
    need(worker.dbid() == ident and worker.db_mode(live) == "applied", "LIVE_DB_DRIFT")
    helper.backup(worker.BACKUPS, name, expected=digest, max_age=24)
    return {"restoredTables": len(counts), "storageFiles": storage[0], "storageBytes": storage[1],
            "catalog": "PASS", "dataPreservation": "PASS"}


def prepare(args):
    need(os.geteuid() == 0, "TRUSTED_ROOT_OPERATOR_REQUIRED")
    need(re.fullmatch(r"[a-f0-9]{40}", args.candidate) and args.candidate != BASE
         and baseline.digest(args.plan_sha256), "CANDIDATE_IDENTITY")
    reference = HERE / "verified" / "contabo-collaboration-v5.sh"
    with baseline.locked_evidence(reference) as (worker, helper, manifest, attestation, backup_name, assert_current):
        parent = worker.STATE / "frontend-prepared"
        private_directory(parent)
        destination = parent / args.candidate
        need(not os.path.lexists(destination), "EXISTING_PREPARATION_NO_OVERWRITE")
        scratch = Path(tempfile.mkdtemp(prefix=".prepare-", dir=parent))
        try:
            manifest_path = scratch / "BASELINE.json"
            frozen_file(manifest_path, manifest)
            node = shutil.which("node")
            need(node is not None, "NODE_REQUIRED")
            # This script and sibling assembler must come from the trusted
            # reviewed checkout, not from the untrusted build input directory.
            completed = subprocess.run([node, str(HERE / "frontend-stage.mjs"), "--transition",
                str(args.plan.resolve()), args.candidate, args.plan_sha256, str(args.build_dir.resolve()),
                str(manifest_path), sha(manifest), str(worker.NEW), str(scratch)],
                check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=180,
                env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"})
            lines = completed.stdout.decode().splitlines()
            need(len(lines) == 1 and lines[0].startswith("REVIEW_TRANSITION_ONLY "), "STAGING_RESULT")
            transition = Path(lines[0].split(" ", 1)[1])
            need(transition.parent == scratch and transition.name.startswith("pf-transition-review-")
                 and transition.is_dir() and not transition.is_symlink(), "STAGING_PATH")
            receipt_digest = sha((transition / "TRANSITION.json").read_bytes())
            receipt = lifecycle.load_review(transition, receipt_digest)
            binding(receipt, args.candidate, args.plan_sha256, sha(manifest))
            expected = json.loads(manifest)
            rollback = receipt["roots"]["rollback"]
            need(all(rollback.get(k) == v for k, v in expected.items())
                 and all(k in expected or k.startswith("assets/") for k in rollback), "ROLLBACK_BASELINE")
            print("PASS: actual baseline and reviewed candidate staged; no SQL", flush=True)
            worker.sandbox_nginx(helper)
            print("CHECK: exact staged candidate and rollback on unprivileged isolated Nginx", flush=True)
            lifecycle.rehearse_unprivileged(transition, receipt_digest)
            print("CHECK: authenticated fresh backup restore in disposable resources", flush=True)
            # Restore data is destroyed before publication of the stage.
            with tempfile.TemporaryDirectory(prefix="pf-frontend-restore-", dir="/var/tmp") as tmp:
                restored = restore_backup(worker, helper, backup_name, attestation["freshBackupManifestSha256"], Path(tmp))
            lifecycle.load_review(transition, receipt_digest)
            worker.tree(worker.NEW, expected, True)
            need(sha(helper.CFG.read_bytes()) == attestation["configSha256"], "CONFIG_DRIFT")
            record = {"version": 1, "status": "HOST_PREPARATION_PASS_NOT_ACTIVATED",
                      "candidate": args.candidate, "baseline": BASE,
                      "utc": dt.datetime.now(dt.timezone.utc).isoformat(),
                      "planSha256": args.plan_sha256, "transitionSha256": receipt_digest,
                      "baselineEvidence": attestation, "restore": restored,
                      "nginxRendererSandbox": "PASS",
                      "actualCandidateLifecycle": "PASS_ISOLATED_UNPRIVILEGED",
                      "database": {"mode": "retain", "migrations": []}}
            frozen_file(transition / "BASELINE.json", manifest)
            frozen_file(transition / "PREPARATION.json", (json.dumps(record, sort_keys=True) + "\n").encode())
            sync_tree(transition)
            # Check protected live receipts while still holding the shared lock,
            # before publishing any successful preparation receipt.
            assert_current()
            need(not os.path.lexists(destination), "STAGE_DESTINATION_CHANGED")
            transition.rename(destination)
            fsync_dir(parent)
        finally:
            shutil.rmtree(scratch)
    print("RESULT: " + json.dumps(record, sort_keys=True), flush=True)


def self_test():
    sample = {"candidate": "a" * 40, "baseline": BASE, "planSha256": "b" * 64,
              "baselineManifestSha256": "c" * 64, "database": {"mode": "retain", "migrations": []}}
    binding(sample, "a" * 40, "b" * 64, "c" * 64)
    for bad in (dict(sample, candidate="d" * 40),
                dict(sample, database={"mode": "retain", "migrations": ["replay.sql"]}),
                dict(sample, baselineManifestSha256="e" * 64)):
        try:
            binding(bad, "a" * 40, "b" * 64, "c" * 64)
        except baseline.Hold:
            continue
        raise AssertionError("invalid binding accepted")
    with tempfile.TemporaryDirectory() as tmp:
        parent = Path(tmp) / "private"
        private_directory(parent)
        frozen_file(parent / "receipt", b"receipt")
        sync_tree(parent)
        need((parent / "receipt").read_bytes() == b"receipt", "SELFTEST_RECEIPT")
    print("PASS: candidate/baseline/no-SQL binding and private durable preparation receipt")


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--candidate")
    parser.add_argument("--plan", type=Path)
    parser.add_argument("--plan-sha256")
    parser.add_argument("--build-dir", type=Path)
    args = parser.parse_args()
    try:
        if args.self_test:
            self_test()
        else:
            need(all((args.candidate, args.plan, args.plan_sha256, args.build_dir)), "REVIEWED_INPUTS_REQUIRED")
            prepare(args)
    except baseline.Hold as exc:
        print("HOLD: " + str(exc), file=sys.stderr)
        sys.exit(1)
    except Exception as exc:
        print("HOLD: " + type(exc).__name__ + "; private details withheld", file=sys.stderr)
        sys.exit(1)
