#!/usr/bin/python3 -I
"""Explicit owner enrollment and systemd-supervised release transactions."""
import argparse
import fcntl
import hashlib
import importlib.util
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
SAFE_PATH = re.compile(r"/[A-Za-z0-9_./-]+")


def protected(path, directory=False):
    info = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    if not kind(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
        raise RuntimeError("OPERATOR_PATH_PROTECTION")


def strict_path(path):
    if not SAFE_PATH.fullmatch(str(path)) or path.resolve(strict=True) != path:
        raise RuntimeError("SUPERVISOR_PATH")
    protected(path, True)
    for parent in path.parents:
        protected(parent, True)
    return path


def load_chain():
    spec = importlib.util.spec_from_file_location("pf_chain_supervisor", HERE / "release-chain.py")
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


def public_fingerprint(raw):
    # A public key is the only admissible input, even if OpenSSL could extract
    # a public component from some other format.
    if not re.fullmatch(rb"-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+-----END PUBLIC KEY-----\n?", raw):
        raise RuntimeError("PUBLIC_KEY_PEM_REQUIRED")
    result = subprocess.run(["/usr/bin/openssl", "pkey", "-pubin", "-outform", "DER"],
                            input=raw, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            timeout=10, check=True)
    # SubjectPublicKeyInfo with the Ed25519 OID and a 32-byte public key.
    if not result.stdout.startswith(bytes.fromhex("302a300506032b6570032100")) or len(result.stdout) != 44:
        raise RuntimeError("ED25519_PUBLIC_KEY_REQUIRED")
    return hashlib.sha256(result.stdout).hexdigest()


def enroll(chain, root, source, approval):
    raw = chain.bounded(source, 4096)
    digest = public_fingerprint(raw)
    chain.need(approval == "ENROLL " + digest, "ENROLLMENT_APPROVAL")
    key = root / "signing.pub"
    with os.fdopen(os.open(root / "lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600), "r+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if os.path.lexists(key):
            protected(key)
            chain.need(public_fingerprint(chain.bounded(key, 4096)) == digest, "KEY_ROTATION_REFUSED")
        else:
            chain.need(not os.path.lexists(root / "live"), "ENROLLMENT_ALREADY_BOOTSTRAPPED")
            chain.life.atomic(key, raw)
    print("PASS: enrolled Ed25519 public key " + digest)


def pending(chain, store, release):
    path, _ = store.load(release)
    journal = path / "activation.json"
    return journal.exists() and __import__("json").loads(chain.bounded(journal, 4096))["state"] in chain.life.PENDING


def unit_command(root, release, mode, approval, proof):
    script = HERE / "contabo-chain-operator.py"
    worker = ["/usr/bin/python3", "-I", "-u", str(script), "--store", str(root)]
    recovery = worker + ["recover-if-pending", release]
    # All values in the ExecStopPost string have a restricted safe alphabet.
    unit = "pf-release-chain-" + hashlib.sha256(os.fsencode(root)).hexdigest()[:24]
    return ["/usr/bin/systemd-run", "--unit=" + unit, "--wait", "--collect",
            "--property=Type=exec", "--property=RuntimeMaxSec=480",
            "--property=TimeoutStopSec=150", "--property=UMask=0077",
            "--property=ExecStopPost=" + " ".join(recovery),
            *worker, "worker-" + mode, release, "--approve", approval,
            "--approval-signature", str(proof)]


def supervise(chain, store, args):
    chain.need(chain.life.digest_string(args.release) and re.fullmatch(
        r"(ACTIVATE|ROLLBACK) [a-f0-9]{64} [a-f0-9]{64}", args.approve), "SUPERVISOR_IDENTITIES")
    # Copy the proof out of the caller's intake before handing it to systemd.
    # Content addressing means concurrent callers cannot replace it with other bytes.
    raw = chain.bounded(args.approval_signature, 64)
    receipts = store.root / "approvals"
    receipts.mkdir(mode=0o700, exist_ok=True)
    protected(receipts, True)
    proof = receipts / (chain.life.sha(raw) + ".sig")
    if not proof.exists():
        chain.life.atomic(proof, raw)
    command = unit_command(store.root, args.release, args.operation, args.approve, proof)
    subprocess.run(command, check=True, timeout=650)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--store", required=True, type=Path)
    modes = parser.add_subparsers(dest="operation", required=True)
    key = modes.add_parser("enroll")
    key.add_argument("public_key", type=Path)
    key.add_argument("--approve", required=True)
    for name in ("activate", "rollback", "worker-activate", "worker-rollback", "recover-if-pending"):
        mode = modes.add_parser(name)
        mode.add_argument("release")
        if name != "recover-if-pending":
            mode.add_argument("--approve", required=True)
            mode.add_argument("--approval-signature", required=True, type=Path)
    args = parser.parse_args()
    if os.geteuid() != 0 or not sys.flags.isolated:
        raise RuntimeError("TRUSTED_ROOT_REQUIRED")
    strict_path(HERE)
    protected(HERE / "release-chain.py")
    protected(HERE / "frontend-lifecycle.py")
    root = strict_path(args.store)
    chain = load_chain()
    if args.operation == "enroll":
        enroll(chain, root, args.public_key, args.approve)
        return
    store = chain.Store(root)
    if args.operation in ("activate", "rollback"):
        supervise(chain, store, args)
        return
    with store.locked():
        if args.operation == "recover-if-pending":
            if pending(chain, store, args.release):
                store.operate(args.release, "recover")
        else:
            store.operate(args.release, args.operation.removeprefix("worker-"),
                          args.approve, args.approval_signature)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        message = str(exc)
        print("HOLD: " + (message if re.fullmatch(r"[A-Z0-9_]{1,100}", message)
                          else "OPERATOR_CHECK_FAILED"), file=sys.stderr)
        raise SystemExit(1)
