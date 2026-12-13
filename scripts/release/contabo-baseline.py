#!/usr/bin/env python3
"""Read-only Contabo checkpoint attestation. No deployment, no SQL migration.

The historical V5 reference is verified byte-for-byte before loading its worker.
The host-specific mode deliberately exposes only fixed labels and digest evidence.
"""
import argparse
from contextlib import contextmanager
import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
sys.dont_write_bytecode = True  # Never mutate a sealed operator installation.
import types

BASE = "16ebf116a37290a68889267c1a88f8b75de00cb6"
V5_SHA = "1848f7f7a7aa282e31271111ad0429d0fb6935a1b2dcb3f838c8c12b1c82e1a8"
REQUIRED = {"index.html", "sw.js", "manifest.webmanifest"}


class Hold(RuntimeError):
    pass


def need(ok, code):
    if not ok:
        raise Hold(code)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def digest(value):
    return isinstance(value, str) and bool(re.fullmatch(r"[a-f0-9]{64}", value))


def safe_name(name):
    return isinstance(name, str) and bool(re.fullmatch(r"[A-Za-z0-9_./-]+", name)) and all(
        part not in ("", ".", "..") for part in name.split("/")
    ) and (name in REQUIRED or name.startswith(("assets/", "icons/")))


def inventory(value):
    need(isinstance(value, dict) and REQUIRED <= set(value) and len(value) <= 8192
         and all(safe_name(key) and digest(hash_value) for key, hash_value in value.items()), "INVENTORY")
    return value


def combined_inventory(selected, previous):
    selected, previous = inventory(selected), inventory(previous)
    result = dict(selected)
    for name, value in previous.items():
        if name.startswith("assets/"):
            need(name not in result or result[name] == value, "ASSET_COLLISION")
            result.setdefault(name, value)
    return dict(sorted(inventory(result).items()))


def baseline_bytes(selected, previous):
    return (json.dumps(combined_inventory(selected, previous), sort_keys=True, separators=(",", ":")) + "\n").encode()


def worker_reference(path):
    need(path.is_file() and not path.is_symlink() and path.stat().st_size <= 200_000, "REFERENCE_FILE")
    raw = path.read_bytes()
    need(sha(raw) == V5_SHA, "REFERENCE_HASH")
    start = b"""cat > "$scratch/worker.py" <<'PF_COLLAB_WORKER'\n"""
    end = b"\nPF_COLLAB_WORKER\n"
    need(raw.count(start) == raw.count(end) == 1, "REFERENCE_BOUNDARY")
    worker = raw.split(start, 1)[1].split(end, 1)[0] + b"\n"
    return compile(worker, "<verified V5 reference>", "exec")


def existing_lock(path):
    # Existing shared lock only; do not create or rewrite even a lock file.
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        need(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022, "LOCK_PROTECTION")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return fd
    except BaseException:
        os.close(fd)
        raise


@contextmanager
def locked_evidence(reference):
    # Verified historical source is loaded without its CLI entry point. Only
    # explicitly enumerated inspection routines below are used.
    worker = types.ModuleType("pf_verified_reference")
    worker.__file__ = str(reference)
    exec(worker_reference(reference), worker.__dict__)
    worker.path_guard()
    need(worker.SHA == BASE, "BASELINE_IDENTITY")
    fd = existing_lock(worker.PLAN / "cutover.lock")
    try:
        worker.check_idle()
        activated_path = worker.STATE / worker.V5_JOURNAL
        receipt_path = worker.STATE / worker.V5_PROOF
        manifest_path = worker.PRIOR / "manifest.json"
        config_path = worker.STATE / "nginx.candidate.v5"
        paths = (activated_path, receipt_path, manifest_path, config_path)
        need(all(worker.protected(p) for p in paths), "PROTECTED_EVIDENCE")
        hashes = [worker.sha_file(p) for p in paths]
        activated = worker.read_record(activated_path)
        proof = worker.read_record(receipt_path)
        need(activated.get("status") == "ACTIVATED" and proof.get("status") == "V5_PREFLIGHT_PASS"
             and digest(activated.get("backup_manifest"))
             and activated["backup_manifest"] == proof.get("backup_manifest"), "ACTIVATION_RECEIPTS")
        baseline = baseline_bytes(proof.get("frontend"), json.loads(manifest_path.read_bytes()))
        expected = json.loads(baseline)
        config = config_path.read_bytes()
        worker.tree(worker.NEW, expected, True)
        helper = worker.get_tool()
        need(helper.CFG.read_bytes() == config, "EFFECTIVE_CONFIG")
        worker.ready(helper, worker.NEW, config)
        _, psql = worker.live_psql(helper)
        # db_mode is BEGIN READ ONLY, catalog predicates and ROLLBACK only.
        # The historical migration and rollback routines are never called.
        need(worker.db_mode(psql) == "applied", "DATABASE_CONTRACT")
        backup_name, fresh_backup = worker.backup_pick(helper)
        need(digest(fresh_backup), "BACKUP_DIGEST")
        need([worker.sha_file(p) for p in paths] == hashes
             and helper.CFG.read_bytes() == config, "EVIDENCE_DRIFT")
        worker.tree(worker.NEW, expected, True)
        result = {
            "status": "READ_ONLY_BASELINE_PASS",
            "baseline": BASE,
            "utc": dt.datetime.now(dt.timezone.utc).isoformat(),
            "frontendFiles": len(expected),
            "baselineManifestSha256": sha(baseline),
            "activationReceiptSha256": hashes[0],
            "configSha256": hashes[3],
            "freshBackupManifestSha256": fresh_backup,
            "database": "retain",
            "migrations": [],
        }
        def assert_current():
            need([worker.sha_file(p) for p in paths] == hashes
                 and helper.CFG.read_bytes() == config, "EVIDENCE_DRIFT_AFTER_INSPECTION")
            worker.tree(worker.NEW, expected, True)
            need(worker.db_mode(psql) == "applied", "DATABASE_CONTRACT_DRIFT")
        yield worker, helper, baseline, result, backup_name, assert_current
    finally:
        os.close(fd)


def evidence(reference):
    with locked_evidence(reference) as (_, _, baseline, result, _, assert_current):
        assert_current()
    print("RESULT: " + json.dumps(result, sort_keys=True), flush=True)
    return baseline


def self_test(reference):
    worker_reference(reference)
    selected = {name: sha(name.encode()) for name in REQUIRED}
    previous = {name: sha(("old-" + name).encode()) for name in REQUIRED}
    selected["assets/new.js"] = sha(b"new")
    previous["assets/old.js"] = sha(b"old")
    original = dict(previous)
    manifest = json.loads(baseline_bytes(selected, previous))
    need(manifest == {**selected, "assets/old.js": previous["assets/old.js"]}, "SELFTEST_MERGE")
    need(previous == original, "SELFTEST_MUTATION")
    for bad in ({**previous, "assets/new.js": sha(b"collision")},
                {**previous, "assets/../bad": sha(b"bad")}, {"index.html": sha(b"x")}):
        try:
            combined_inventory(selected, bad)
        except Hold:
            continue
        raise AssertionError("invalid inventory accepted")
    print("PASS: exact archived V5 source, retained baseline inventory, collision and unsafe path refusal")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reference", type=Path, required=True)
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument("--self-test", action="store_true")
    modes.add_argument("--inspect", action="store_true")
    args = parser.parse_args()
    try:
        if args.self_test:
            self_test(args.reference)
        else:
            evidence(args.reference)
    except Hold as exc:
        print("HOLD: " + str(exc), file=sys.stderr)
        sys.exit(1)
    except Exception as exc:
        # Never print host logs, config, environment, paths, or database output.
        print("HOLD: " + type(exc).__name__ + "; private details withheld", file=sys.stderr)
        sys.exit(1)
