#!/usr/bin/env python3
"""Read-only Contabo signed-release inventory; no app, DB, DNS or backup writes."""
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import sys
import tempfile

HOST = "armin@66.94.122.150"
HOST_FINGERPRINT = "SHA256:YpHXCzGnmLnlKdaVR/X2Qoyz7ddPpPUqtzLWCrIeaAc"
IDENTITY = Path.home() / ".ssh/purefunction_contabo_v2"
KNOWN_HOSTS = Path.home() / ".ssh/known_hosts"

REMOTE_PROGRAM = r'''import hashlib, importlib.util, json, os, re, stat, sys
from pathlib import Path

sys.dont_write_bytecode = True
INSTALL = Path("/opt/purefunction/release-chain-v1")
ROOT = Path("/var/www/pf-release-chain")

def need(ok, message):
    if not ok:
        raise RuntimeError(message)

def protected(path, kind, mode=None):
    info = path.lstat()
    need(kind(info.st_mode) and info.st_uid == os.geteuid()
         and not info.st_mode & 0o022, "PATH_PROTECTION:" + str(path))
    if mode is not None:
        need(stat.S_IMODE(info.st_mode) == mode, "PATH_MODE:" + str(path))

protected(INSTALL, stat.S_ISDIR)
protected(INSTALL / "release-chain.py", stat.S_ISREG)
protected(INSTALL / "contabo-chain-operator.py", stat.S_ISREG)
protected(INSTALL / "SHA256SUMS", stat.S_ISREG)
for line in (INSTALL / "SHA256SUMS").read_text().splitlines():
    match = re.fullmatch(r"([a-f0-9]{64})  ([A-Za-z0-9_./-]+)", line)
    need(match is not None, "OPERATOR_CHECKSUMS_FORMAT")
    digest, name = match.groups()
    relative = Path(name)
    need(not relative.is_absolute() and ".." not in relative.parts, "OPERATOR_CHECKSUM_PATH")
    target = INSTALL / relative
    protected(target, stat.S_ISREG)
    need(hashlib.sha256(target.read_bytes()).hexdigest() == digest, "OPERATOR_FILE_HASH:" + name)
protected(ROOT, stat.S_ISDIR)
for name in ("objects", "releases", "retained"):
    protected(ROOT / name, stat.S_ISDIR)
for name in ("signing.pub", "policy"):
    protected(ROOT / name, stat.S_ISREG)
protected(ROOT / "lock", stat.S_ISREG, 0o600)

def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    need(spec is not None and spec.loader is not None, "MODULE_SPEC:" + name)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module

chain = load("pf_readonly_release_chain", INSTALL / "release-chain.py")
operator = load("pf_readonly_release_operator", INSTALL / "contabo-chain-operator.py")
store = chain.Store(ROOT)
with store.locked():
    pending = [
        path.name for path in store.releases.iterdir()
        if chain.life.digest_string(path.name) and operator.pending(chain, store, path.name)
    ]
    need(not pending, "PENDING_RELEASE_REQUIRES_REVIEW:" + ",".join(pending))
    pointer = store.current()
    need(pointer is not None and re.fullmatch(r"[a-f0-9]{64}", pointer),
         "ACTIVE_POINTER_MISSING")
    release, manifest = store.verify_web(pointer)
    need(store.current() == pointer, "ACTIVE_POINTER_CHANGED_DURING_INVENTORY")
    commit = manifest.get("commit")
    need(isinstance(commit, str) and re.fullmatch(r"[a-f0-9]{40}", commit),
         "ACTIVE_COMMIT_IDENTITY")
    raw = chain.bounded(release / "manifest.json", 2_000_000)
    manifest_sha256 = hashlib.sha256(raw).hexdigest()

print("LIVE_COMMIT " + commit, flush=True)
print("LIVE_POINTER " + pointer, flush=True)
print("MANIFEST_SHA256 " + manifest_sha256, flush=True)
print("PENDING_RELEASES 0", flush=True)
print("READ_ONLY_INVENTORY_PASS", flush=True)
'''

def need(ok, message):
    if not ok:
        raise RuntimeError(message)

def self_test():
    compile(REMOTE_PROGRAM, "<contabo-readonly-inventory-remote>", "exec")
    forbidden = ("systemctl", "monitor(", "recover(", "evidence(", "write_text(", "write_bytes(",
                 "mkdir(", "unlink(", "subprocess.run")
    for token in forbidden:
        need(token not in REMOTE_PROGRAM, "REMOTE_PROGRAM_MUTATION_PRIMITIVE:" + token)
    for token in ("SHA256SUMS", "hashlib.sha256", "store.locked()", "operator.pending", "store.verify_web(pointer)", "store.current() == pointer"):
        need(token in REMOTE_PROGRAM, "REMOTE_PROGRAM_VERIFICATION_MISSING:" + token)
    print("PASS: remote inventory program compiles, verifies the signed active release, and contains no recovery/service/file-write operation")

def main():
    if "--self-test" in sys.argv:
        self_test()
        return
    need(IDENTITY.is_file() and not IDENTITY.is_symlink(), "MAC_SSH_IDENTITY_MISSING")
    need(KNOWN_HOSTS.is_file() and not KNOWN_HOSTS.is_symlink(), "MAC_KNOWN_HOSTS_MISSING")
    identity_info = IDENTITY.lstat()
    need(identity_info.st_uid == os.getuid() and stat.S_IMODE(identity_info.st_mode) in (0o400, 0o600),
         "MAC_SSH_IDENTITY_PERMISSIONS")
    found = subprocess.run(
        ["/usr/bin/ssh-keygen", "-F", HOST.split("@", 1)[1], "-f", str(KNOWN_HOSTS)],
        capture_output=True, text=True, check=False
    )
    need(found.returncode == 0, "PINNED_CONTABO_HOST_KEY_NOT_FOUND")
    pinned = []
    for line in found.stdout.splitlines():
        if not line or line.startswith("#"):
            continue
        result = subprocess.run(
            ["/usr/bin/ssh-keygen", "-lf", "-"], input=line + "\n",
            capture_output=True, text=True, check=False
        )
        fields = result.stdout.split()
        if result.returncode == 0 and len(fields) >= 4 and fields[1] == HOST_FINGERPRINT and fields[-1] == "(ED25519)":
            pinned.append(line)
    need(pinned, "CONTABO_HOST_KEY_FINGERPRINT_MISMATCH")
    with tempfile.TemporaryDirectory(prefix="pf-readonly-inventory-") as temp:
        known = Path(temp) / "known_hosts"
        known.write_text("\n".join(pinned) + "\n")
        known.chmod(0o600)
        command = [
            "/usr/bin/ssh", "-F", "/dev/null", "-4", "-tt", "-i", str(IDENTITY),
            "-o", "UseKeychain=yes", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes",
            "-o", "StrictHostKeyChecking=yes", "-o", "HostKeyAlgorithms=ssh-ed25519",
            "-o", "UpdateHostKeys=no", "-o", "UserKnownHostsFile=" + str(known),
            "-o", "GlobalKnownHostsFile=/dev/null", "-o", "ClearAllForwardings=yes",
            "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=3", "-o", "ConnectTimeout=10",
            HOST, shlex.join(["sudo", "/usr/bin/python3", "-I", "-c", REMOTE_PROGRAM])
        ]
        print("READ-ONLY ONLY: enter the existing Contabo sudo password if requested.", file=sys.stderr)
        print("No application, database, DNS, backup, secret or release-pointer changes are performed.", file=sys.stderr)
        subprocess.run(command, check=True)

if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("BLOCKED: " + str(exc), file=sys.stderr)
        sys.exit(2)
