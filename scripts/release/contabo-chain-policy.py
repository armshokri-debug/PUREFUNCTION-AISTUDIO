#!/usr/bin/python3 -I
"""Trusted Contabo adapter. The accept subcommand never adopts or activates."""
import argparse
import contextlib
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import tempfile
import types

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent


def module(name, filename):
    spec = importlib.util.spec_from_file_location(name, HERE / filename)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


def protected_installation():
    if os.geteuid() != 0 or not sys.flags.isolated:
        raise RuntimeError("TRUSTED_ROOT_REQUIRED")
    for path in [HERE / "verified", HERE, *HERE.parents]:
        info = path.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise RuntimeError("OPERATOR_DIRECTORY_PROTECTION")
    for name in ("contabo-chain-policy.py", "release-chain.py", "frontend-lifecycle.py",
                 "contabo-cutover.py", "contabo-baseline.py", "contabo-prepare.py",
                 "nginx-frontend-policy.conf", "nginx-frontend-rehearsal.py",
                 "verified/contabo-collaboration-v5.sh"):
        path = HERE / name
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise RuntimeError("OPERATOR_FILE_PROTECTION")


def read_config(store, chain):
    path = store.root / "contabo-policy.json"
    st = path.lstat()
    chain.need(st.st_uid == 0 and not st.st_mode & 0o022, "POLICY_CONFIGURATION_PROTECTION")
    cfg = json.loads(chain.bounded(path, 8192))
    chain.need(set(cfg) == {"legacyCommit", "legacySeal", "legacyLock", "activeConfigSha256"}
               and re.fullmatch(r"[0-9a-f]{40}", cfg["legacyCommit"])
               and all(chain.life.digest_string(cfg[name]) for name in ("legacySeal", "activeConfigSha256")),
               "POLICY_CONFIGURATION")
    return cfg


def legacy(cutover, commit, seal):
    cutover.need(bool(re.fullmatch(r"[0-9a-f]{40}", commit)) and cutover.base.digest(seal),
                 "CHECKPOINT_IDENTITIES")
    return cutover.cutover_context(commit, seal, require_fresh=False)


def exact_checkpoint(tx):
    driver = tx.driver
    driver.worker.check_scratch_absent()
    if tx.state() != "ACTIVATED" or driver.current_variant() != "candidate":
        raise RuntimeError("LEGACY_CHECKPOINT_NOT_ACTIVE")
    driver.verify("candidate")
    return driver


def current_inventory(driver):
    root, hashes = driver.target("candidate")
    return {name: {"sha256": checksum, "size": (root / name).stat().st_size}
            for name, checksum in hashes.items()}


def acceptance(prepare, cutover, nginx, commit, seal):
    with legacy(cutover, commit, seal) as tx:
        driver = exact_checkpoint(tx)
        worker, helper = driver.worker, driver.helper
        name, digest = worker.backup_pick(helper)
        with tempfile.TemporaryDirectory(prefix="pf-chain-accept-", dir="/var/tmp") as scratch:
            restored = prepare.restore_backup(worker, helper, name, digest, Path(scratch))
        cutover.need(restored["catalog"] == restored["dataPreservation"] == "PASS", "RESTORE_RECEIPT")
        # Reuse the immutable transition from the verified active release.
        prepare.lifecycle.rehearse_unprivileged(tx.path.parent,
            json.loads((tx.path.parent / "PREPARATION.json").read_bytes())["transitionSha256"])
        nginx.rehearse(HERE / "nginx-frontend-policy.conf")
        driver = exact_checkpoint(tx)
        # A protected digest identifies the actual receipt while public output
        # contains no archive path, settings, user identifiers or credentials.
        record = {"commit": commit, "sealSha256": seal, "backupSha256": digest,
                  "configSha256": hashlib.sha256(driver.configs["candidate"]).hexdigest(),
                  "rolesDatabaseAndStorage": "PASS",
                  "files": len(current_inventory(driver)), "status": "ACCEPTED_WITHOUT_ACTIVATION"}
        print(json.dumps(record, sort_keys=True))


def rehearsal(chain, prepare, worker, helper, store, release, parent):
    new, candidate = store.verify_web(release)
    old, baseline = store.verify_web(parent)
    inventory = [store.inventory(data) for data in (candidate, baseline)]
    assets = {}
    for files in inventory:
        for name, item in files.items():
            if name.startswith("assets/"):
                chain.need(name not in assets or assets[name] == item, "REHEARSAL_ASSET_COLLISION")
                assets[name] = item
    roots = {}
    with tempfile.TemporaryDirectory(prefix="pf-chain-rehearsal-", dir="/var/tmp") as scratch:
        directory = Path(scratch)
        for label, path, files in zip(("candidate", "rollback"), (new, old), inventory, strict=True):
            roots[label] = {}
            for name, item in {**files, **assets}.items():
                output = directory / label / name
                output.parent.mkdir(parents=True, exist_ok=True)
                source = path / "web" / name
                if not source.exists():
                    source = store.objects / item["sha256"]
                chain.need(chain.matches(source, item), "REHEARSAL_OBJECT")
                shutil.copyfile(source, output)
                roots[label][name] = item["sha256"]
        receipt = chain.canonical({"version": 1, "status": "REVIEW_ONLY_NOT_ACTIVATED",
                                   "baseline": baseline["commit"], "candidate": candidate["commit"],
                                   "planSha256": release, "baselineManifestSha256": parent,
                                   "database": {"mode": "retain", "migrations": []}, "roots": roots})
        (directory / "TRANSITION.json").write_bytes(receipt)
        prepare.lifecycle.rehearse_unprivileged(directory, chain.life.sha(receipt), baseline["commit"])
    name, digest = worker.backup_pick(helper)
    with tempfile.TemporaryDirectory(prefix="pf-chain-restore-", dir="/var/tmp") as scratch:
        restored = prepare.restore_backup(worker, helper, name, digest, Path(scratch))
    return chain.life.sha(chain.canonical({"backup": digest, "receipt": chain.life.sha(receipt), "restore": restored}))


def policy(chain, prepare, cutover, phase, release, parent):
    store = chain.Store(Path.cwd())
    cfg = read_config(store, chain)
    path, data = store.verify_web(release)
    if phase == "bootstrap":
        chain.need(data["commit"] == cfg["legacyCommit"] and data["parent"] is None, "BOOTSTRAP_COMMIT")
        with legacy(cutover, cfg["legacyCommit"], cfg["legacySeal"]) as tx:
            driver = exact_checkpoint(tx)
            chain.need(data["files"] == current_inventory(driver), "BOOTSTRAP_INVENTORY")
            return chain.life.sha(chain.canonical({"legacySeal": tx.identity, "manifest": release}))
    worker = types.ModuleType("pf_contabo_chain_reference")
    worker.__file__ = str(cutover.REFERENCE)
    exec(cutover.base.worker_reference(cutover.REFERENCE), worker.__dict__)
    worker.path_guard()
    chain.need(cfg["legacyLock"] == str(worker.PLAN / "cutover.lock"), "LEGACY_LOCK_IDENTITY")
    # Require the inherited descriptor from the coordinator. A separately
    # locked file would not establish that this invocation owns the lock.
    fd = int(os.environ.get("PF_LEGACY_LOCK_FD", "-1"))
    inherited, expected = os.fstat(fd), Path(cfg["legacyLock"]).lstat()
    chain.need(stat.S_ISREG(expected.st_mode) and inherited.st_dev == expected.st_dev
               and inherited.st_ino == expected.st_ino, "LEGACY_LOCK_REQUIRED")
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    worker.check_idle()
    helper = worker.get_tool()
    config = helper.CFG.read_bytes()
    chain.need(chain.life.sha(config) == cfg["activeConfigSha256"], "ACTIVE_NGINX_CONFIG_DRIFT")
    chain.need(re.search(rb"(?m)^\s*root\s+" + re.escape(os.fsencode(store.live)) + rb"\s*;", config),
               "STABLE_NGINX_ROOT")
    if phase == "backup":
        _, digest = worker.backup_pick(helper)
        return digest
    if phase == "rehearse":
        return rehearsal(chain, prepare, worker, helper, store, release, parent)
    chain.need(phase == "health" and store.current() == release, "LIVE_RELEASE_DRIFT")
    worker.ready(helper, path / "web", config)
    _, psql = worker.live_psql(helper)
    chain.need(worker.db_mode(psql) == "applied", "DATABASE_CONTRACT")
    return chain.life.sha(chain.canonical({"release": release, "config": cfg["activeConfigSha256"]}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("accept", "bootstrap", "backup", "rehearse", "health"))
    parser.add_argument("release")
    parser.add_argument("evidence")
    args = parser.parse_args()
    protected_installation()
    cutover = module("pf_chain_cutover", "contabo-cutover.py")
    prepare = module("pf_chain_prepare", "contabo-prepare.py")
    if args.operation == "accept":
        nginx = module("pf_chain_nginx", "nginx-frontend-rehearsal.py")
        acceptance(prepare, cutover, nginx, args.release, args.evidence)
        return
    # The stdout contract is one digest. Existing helpers may emit diagnostics.
    with contextlib.redirect_stdout(sys.stderr):
        chain = module("pf_chain", "release-chain.py")
        result = policy(chain, prepare, cutover, args.operation, args.release, args.evidence)
    print(result)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        message = str(exc)
        print("HOLD: " + (message if re.fullmatch(r"[A-Z0-9_]{1,100}", message)
                          else "HOST_POLICY_CHECK_FAILED"), file=sys.stderr)
        raise SystemExit(1)
