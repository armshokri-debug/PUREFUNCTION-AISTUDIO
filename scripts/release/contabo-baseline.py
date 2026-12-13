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

BASE = "f3329e46f27688f780c5d4233c7725a186527050"
HISTORICAL_BASE = "16ebf116a37290a68889267c1a88f8b75de00cb6"
BASE_SEAL = "4776e126218de0f9cd3a2456415f73fe04a15972ced52d2aa30414173f6d82c8"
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


def predecessor(worker, *, webroot=Path('/var/www'), seal_digest=BASE_SEAL):
    """Validate the pinned, previously activated frontend without live writes.

    Derive its config from the immutable historical configuration, not the
    currently effective config (which may already be the next candidate).
    """
    stage = worker.STATE / "frontend-prepared" / BASE
    need(worker.secure_dir(stage.parent) and worker.secure_dir(stage), "PREDECESSOR_DIRECTORY")
    paths = [stage / name for name in ("ACTIVATION.json", "CUTOVER.json", "PREPARATION.json",
                                       "TRANSITION.json", "BASELINE.json")]
    config_path = worker.STATE / "nginx.candidate.v5"
    paths.append(config_path)
    for path in paths:
        need(worker.protected(path) and path.stat().st_nlink == 1
             and path.stat().st_size <= 2_000_000, "PREDECESSOR_PROTECTION")
    raw = [p.read_bytes() for p in paths]
    journal, sealed, prepared, transition, original = map(json.loads, raw[:5])
    need(sha(raw[1]) == seal_digest and journal == {
        "version": 1, "identity": seal_digest, "state": "ACTIVATED"}, "PREDECESSOR_ACTIVATION")
    need(sealed.get("version") == 1 and sealed.get("status") == "SEALED_NOT_ACTIVATED"
         and sealed.get("candidate") == BASE and sealed.get("baseline") == HISTORICAL_BASE
         and sealed.get("preparationSha256") == sha(raw[2])
         and sealed.get("database") == {"mode": "retain", "migrations": []}, "PREDECESSOR_SEAL")
    need(prepared.get("candidate") == BASE and prepared.get("baseline") == HISTORICAL_BASE
         and prepared.get("status") == "HOST_PREPARATION_PASS_NOT_ACTIVATED"
         and prepared.get("transitionSha256") == sha(raw[3])
         and prepared.get("database") == sealed["database"], "PREDECESSOR_PREPARATION")
    evidence = prepared["baselineEvidence"]
    need(sha(raw[4]) == evidence["baselineManifestSha256"]
         and sha(raw[5]) == evidence["configSha256"], "PREDECESSOR_ORIGINAL_EVIDENCE")
    need(transition.get("version") == 1 and transition.get("status") == "REVIEW_ONLY_NOT_ACTIVATED"
         and transition.get("candidate") == BASE and transition.get("baseline") == HISTORICAL_BASE
         and transition.get("planSha256") == prepared["planSha256"]
         and transition.get("baselineManifestSha256") == sha(raw[4])
         and transition.get("database") == sealed["database"], "PREDECESSOR_TRANSITION")
    roots = transition["roots"]
    need(set(roots) == {"candidate", "rollback"}, "PREDECESSOR_ROOTS")
    selected, rollback = inventory(roots["candidate"]), inventory(roots["rollback"])
    inventory(original)
    need(all(rollback.get(k) == v for k, v in original.items())
         and all(k in original or k.startswith("assets/") for k in rollback)
         and {k:v for k,v in selected.items() if k.startswith("assets/")} ==
             {k:v for k,v in rollback.items() if k.startswith("assets/")}, "PREDECESSOR_RETENTION")
    old = b"/var/www/pf-frontend-16ebf11"
    root = webroot / ("pf-frontend-" + BASE + "-transition") / "candidate"
    target = str(root).encode()
    before = raw[5]
    pattern = rb"(?m)^([ \t]*root[ \t]+)" + re.escape(old) + rb"([ \t]*;[ \t]*(?:#[^\r\n]*)?)$"
    need(before.count(old) == 1 and target not in before, "PREDECESSOR_CONFIG_ROOT")
    config, count = re.subn(pattern, lambda m: m[1] + target + m[2], before)
    need(count == 1 and config.replace(target, old) == before
         and sha(config) == sealed["configHashes"]["candidate"], "PREDECESSOR_CONFIG_HASH")
    need(not root.parent.is_symlink() and root.parent.stat().st_uid == os.geteuid()
         and stat.S_IMODE(root.parent.stat().st_mode) == 0o755, "PREDECESSOR_WEBROOT")
    worker.tree(root, selected, True)
    return root, selected, config, paths, [sha(x) for x in raw]


@contextmanager
def locked_evidence(reference):
    # Verified historical source is loaded without its CLI entry point. Only
    # explicitly enumerated inspection routines below are used.
    worker = types.ModuleType("pf_verified_reference")
    worker.__file__ = str(reference)
    exec(worker_reference(reference), worker.__dict__)
    worker.path_guard()
    need(worker.SHA == HISTORICAL_BASE, "BASELINE_IDENTITY")
    fd = existing_lock(worker.PLAN / "cutover.lock")
    try:
        worker.check_idle()
        worker.NEW, expected, config, paths, hashes = predecessor(worker)
        baseline = (json.dumps(expected, sort_keys=True, separators=(",", ":")) + "\n").encode()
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
            "configSha256": sha(config),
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


def predecessor_self_test():
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        state = Path(tmp)
        stage = state / "frontend-prepared" / BASE
        stage.mkdir(parents=True)
        root = state / ("pf-frontend-" + BASE + "-transition") / "candidate"
        root.mkdir(parents=True)
        root.parent.chmod(0o755)
        encode = lambda x: (json.dumps(x, sort_keys=True) + "\n").encode()
        original = {n: sha(n.encode()) for n in REQUIRED}
        chosen = {n: sha(("new-" + n).encode()) for n in REQUIRED}
        raw = encode(original)
        config = b"server {\n root /var/www/pf-frontend-16ebf11;\n}\n"
        db = {"mode": "retain", "migrations": []}
        transition = encode({"version": 1, "status": "REVIEW_ONLY_NOT_ACTIVATED",
            "candidate": BASE, "baseline": HISTORICAL_BASE, "planSha256": "a"*64,
            "baselineManifestSha256": sha(raw), "database": db,
            "roots": {"candidate": chosen, "rollback": original}})
        prepared = encode({"candidate": BASE, "baseline": HISTORICAL_BASE,
            "status": "HOST_PREPARATION_PASS_NOT_ACTIVATED", "database": db,
            "planSha256": "a"*64, "transitionSha256": sha(transition),
            "baselineEvidence": {"baselineManifestSha256": sha(raw), "configSha256": sha(config)}})
        expected_config = config.replace(b"/var/www/pf-frontend-16ebf11", str(root).encode())
        sealed = encode({"version": 1, "status": "SEALED_NOT_ACTIVATED",
            "candidate": BASE, "baseline": HISTORICAL_BASE, "database": db,
            "preparationSha256": sha(prepared), "configHashes": {"candidate": sha(expected_config)}})
        journal = encode({"version": 1, "identity": sha(sealed), "state": "ACTIVATED"})
        files = {"ACTIVATION.json": journal, "CUTOVER.json": sealed,
                 "PREPARATION.json": prepared, "TRANSITION.json": transition, "BASELINE.json": raw}
        for name, data in files.items():
            (stage / name).write_bytes(data)
        (state / "nginx.candidate.v5").write_bytes(config)
        def check_tree(path, expected, protected):
            need(path == root and expected == chosen and protected, "SELFTEST_TREE")
        worker = types.SimpleNamespace(STATE=state, secure_dir=lambda p: p.is_dir(),
            protected=lambda p: p.is_file() and not p.is_symlink(), tree=check_tree)
        args = {"webroot": state, "seal_digest": sha(sealed)}
        need(predecessor(worker, **args)[:3] == (root, chosen, expected_config), "SELFTEST_PREDECESSOR")
        for name, data in files.items():
            (stage / name).write_bytes(data + b" " if name != "ACTIVATION.json" else
                encode({"version": 1, "identity": sha(sealed), "state": "RECOVERED_BASELINE"}))
            try:
                predecessor(worker, **args)
            except Hold:
                pass
            else:
                raise AssertionError("changed predecessor accepted: " + name)
            finally:
                (stage / name).write_bytes(data)
        print("PASS: activated predecessor chain and changed receipt refusal")


def self_test(reference):
    predecessor_self_test()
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
