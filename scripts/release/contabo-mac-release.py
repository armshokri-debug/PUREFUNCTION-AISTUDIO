"""Mac client embedded with a SHA-256-pinned Contabo operator bundle."""
import argparse
import base64
import getpass
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile

HOST = "armin@66.94.122.150"
INSTALL = "/opt/purefunction/release-chain-v1"
STORE = "/var/www/pf-release-chain"
HOME = Path.home()
KEY_HOME = HOME / ".pure-function-release"
KEY = KEY_HOME / "owner-ed25519.pem"
FINGERPRINT = "SHA256:YpHXCzGnmLnlKdaVR/X2Qoyz7ddPpPUqtzLWCrIeaAc"
SSH = []
INBOX = "/home/armin/.pf-release-intake"
HEX64 = re.compile(r"[0-9a-f]{64}")
INSTALL_GATE = """set -eu
umask 077
parent=/opt/purefunction
if ! test -e "$parent"; then install -d -m 755 "$parent"; fi
test ! -L "$parent"
case "$(stat -c '%u:%a' "$parent")" in 0:755|0:750|0:700) ;; *) exit 1;; esac
stage=$(mktemp -d "$parent/.chain-install-XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
install -m 600 -- "$1" "$stage/bundle.zip"
printf '%s  %s\n' "$2" "$stage/bundle.zip" | sha256sum -c -
python3 -I -m zipfile -e "$stage/bundle.zip" "$stage/operator"
chmod 755 "$stage/operator" "$stage/operator/verified" "$stage/operator/contabo-chain-policy.py"
cp "$stage/operator/SHA256SUMS" "$stage/expected"
if ! test -e "$3"; then mv -T -n -- "$stage/operator" "$3"; fi
test ! -L "$3"
(cd "$3" && sha256sum -c "$stage/expected") >/dev/null
python3 -I "$3/contabo-chain-install.py" inventory
"""

MISSING = """import hashlib, json, sys
from pathlib import Path
root = Path('/var/www/pf-release-chain/objects')
for digest, size in json.load(sys.stdin).items():
    target = root / digest
    if not target.is_file() or target.is_symlink() or target.stat().st_size != size:
        print(digest)
        continue
    with target.open('rb') as f:
        if hashlib.file_digest(f, 'sha256').hexdigest() != digest:
            print(digest)
"""


def need(ok, message):
    if not ok:
        raise RuntimeError(message)


def run(args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def configure_ssh(directory):
    identity = HOME / ".ssh/purefunction_contabo_v2"
    known = HOME / ".ssh/known_hosts"
    need(identity.is_file() and known.is_file(), "MAC_SSH_KEY_OR_KNOWN_HOSTS_MISSING")
    result = run(["/usr/bin/ssh-keygen", "-F", HOST.split("@")[1], "-f", str(known)],
                 capture_output=True, text=True)
    pinned = []
    for line in result.stdout.splitlines():
        if not line or line.startswith("#"):
            continue
        found = run(["/usr/bin/ssh-keygen", "-lf", "-"], input=line + "\n", capture_output=True, text=True)
        fields = found.stdout.split()
        if len(fields) >= 4 and fields[1] == FINGERPRINT and fields[-1] == "(ED25519)":
            pinned.append(line)
    need(pinned, "PINNED_CONTABO_HOST_KEY_NOT_FOUND")
    lookup = directory / "known_hosts"
    lookup.write_text("\n".join(pinned) + "\n")
    SSH[:] = ["/usr/bin/ssh", "-F", "/dev/null", "-4", "-i", str(identity), "-o", "UseKeychain=yes",
              "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=yes",
              "-o", "HostKeyAlgorithms=ssh-ed25519", "-o", "UpdateHostKeys=no",
              "-o", "UserKnownHostsFile=" + str(lookup), "-o", "GlobalKnownHostsFile=/dev/null",
              "-o", "ClearAllForwardings=yes", "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=3",
              "-o", "ConnectTimeout=10"]


def remote(args, *, interactive=False, payload=None, capture=False):
    command = SSH + (["-tt"] if interactive else ["-T"]) + [HOST, shlex.join(args)]
    if interactive and capture:
        # ssh has a real stdin for sudo. Relay output without keeping password
        # prompts or entire sudo session transcripts in logs.
        markers = []
        print("Contabo: enter the existing sudo password if requested.", file=sys.stderr, flush=True)
        with subprocess.Popen(command, stdout=subprocess.PIPE) as connection:
            # sudo prompts have no terminating newline. Forward bytes as
            # they arrive, keeping only one bounded line for marker parsing.
            line = b""
            while chunk := connection.stdout.read1(4096):
                sys.stderr.buffer.write(chunk)
                sys.stderr.buffer.flush()
                line += chunk
                parts = line.split(b"\n")
                line = parts.pop()[-4096:]
                for complete in parts:
                    match = re.search(rb"PF_(?:INVENTORY |PREPARED |ALREADY_READY)[ -~]*", complete)
                    if match:
                        markers.append(match[0].decode().strip())
            need(connection.wait() == 0, "REMOTE_HOLD")
        return markers
    return run(command, input=payload, stdout=subprocess.PIPE if capture else None).stdout


def openssl():
    for name in ("/opt/homebrew/opt/openssl@3/bin/openssl", "/usr/local/opt/openssl@3/bin/openssl",
                 shutil.which("openssl")):
        if name and os.path.isfile(name):
            out = subprocess.run([name, "version"], capture_output=True, check=False).stdout
            if re.match(rb"OpenSSL [3-9]\.", out):
                return name
    raise RuntimeError("OPENSSL_3_REQUIRED_ON_MAC")


def protected(path, permissions):
    info = path.lstat()
    need(not path.is_symlink() and info.st_uid == os.getuid() and
         stat.S_IMODE(info.st_mode) == permissions, "UNSAFE_MAC_KEY_PATH")


def openssl_private(binary, secret, args, **kwargs):
    read_fd, write_fd = os.pipe()
    try:
        os.write(write_fd, secret + b"\n")
    finally:
        os.close(write_fd)
    try:
        return run([binary, *args, f"fd:{read_fd}"], pass_fds=(read_fd,), **kwargs)
    finally:
        os.close(read_fd)


def open_key(binary, create):
    KEY_HOME.mkdir(mode=0o700, exist_ok=True)
    protected(KEY_HOME, 0o700)
    exists = os.path.lexists(KEY)
    if exists:
        protected(KEY, 0o600)
        need(KEY.is_file() and KEY.read_bytes().startswith(b"-----BEGIN ENCRYPTED PRIVATE KEY-----\n"),
             "ENCRYPTED_OWNER_KEY_REQUIRED")
    else:
        need(create, "OWNER_KEY_NOT_ENROLLED")
    secret = getpass.getpass("Owner signing passphrase (Mac only): ").encode()
    need(12 <= len(secret) <= 512 and b"\n" not in secret, "SIGNING_PASSPHRASE_LENGTH")
    if not exists:
        need(secret == getpass.getpass("Confirm the new passphrase: ").encode(), "PASSPHRASE_MISMATCH")
        with tempfile.TemporaryDirectory(dir=KEY_HOME) as tmp:
            path = Path(tmp) / "signing.pem"
            openssl_private(binary, secret, ["genpkey", "-algorithm", "ED25519", "-aes-256-cbc",
                            "-out", str(path), "-pass"])
            path.chmod(0o600)
            with path.open("rb") as stream:
                os.fsync(stream.fileno())
            os.link(path, KEY)
    return secret


def sign(binary, secret, src, target):
    openssl_private(binary, secret, ["pkeyutl", "-rawin", "-sign", "-inkey", str(KEY), "-in", str(src),
                    "-out", str(target), "-passin"])
    need(target.stat().st_size == 64, "SIGNATURE_LENGTH")


def approve(binary, secret, directory, message):
    text = directory / "approval.txt"
    text.write_bytes(("pure-function-release-approval-v1\n" + message + "\n").encode())
    sign(binary, secret, text, directory / "approval.sig")


def intake(name):
    need(name == "setup" or bool(HEX64.fullmatch(name)), "INTAKE_ID")
    path = INBOX + "/" + name
    remote(["/bin/sh", "-eu", "-c",
           'umask 077; for d in "$1" "$2" "$2/objects"; do '
           'test ! -L "$d"; mkdir -p -- "$d"; test "$(stat -c %u:%a "$d")" = "$(id -u):700"; done',
           "sh", INBOX, path])
    return path


def transfer(directory, destination, names):
    if not names:
        return
    listing = ("\n".join(names) + "\n").encode()
    # Preserve partial transfers for the same content-addressed packet.
    # Neither a finished filename nor rsync metadata is trusted by the server.
    for attempt in range(3):
        result = subprocess.run(["/usr/bin/rsync", "-rt", "--partial", "--timeout=45",
                                 "--files-from=-", "-e", shlex.join(SSH),
                                 str(directory) + "/", HOST + ":" + destination + "/"], input=listing)
        if result.returncode == 0:
            return
        if attempt == 2:
            raise RuntimeError("TRANSFER_INCOMPLETE_RERUN_TO_RESUME")


def action(operation, fields=(), *, capture=False):
    return remote(["sudo", "/usr/bin/python3", "-I", "-u", INSTALL + "/contabo-chain-install.py",
                   operation, *fields], interactive=True, capture=capture)


def setup(directory, bundle, digest):
    binary = openssl()
    path = intake("setup")
    (directory / "bundle.zip").write_bytes(bundle)
    transfer(directory, path, ["bundle.zip"])
    markers = remote(["sudo", "/bin/sh", "-ec", INSTALL_GATE, "sh", path + "/bundle.zip",
                      digest, INSTALL], interactive=True, capture=True)
    if markers == ["PF_ALREADY_READY"]:
        print("RELEASE_INFRASTRUCTURE_ALREADY_READY")
        return
    need(len(markers) == 1 and markers[0].startswith("PF_INVENTORY "), "GENESIS_INVENTORY")
    raw = base64.b64decode(markers[0].split()[1], validate=True)
    manifest = json.loads(raw)
    need(manifest["commit"] == "60aa9dd373ac07b32d214f6f7477c5917a94b477" and manifest["parent"] is None,
         "GENESIS_IDENTITY")
    secret = open_key(binary, create=True)
    public = directory / "signing.pub"
    openssl_private(binary, secret, ["pkey", "-in", str(KEY), "-pubout", "-out", str(public), "-passin"])
    message = directory / "manifest.json"
    message.write_bytes(raw)
    sign(binary, secret, message, directory / "manifest.sig")
    approve(binary, secret, directory, "BOOTSTRAP " + hashlib.sha256(raw).hexdigest())
    transfer(directory, path, ["signing.pub", "manifest.json", "manifest.sig", "approval.sig"])
    der = run([binary, "pkey", "-pubin", "-in", str(public), "-outform", "DER"],
              capture_output=True).stdout
    fingerprint = hashlib.sha256(der).hexdigest()
    action("setup", [path, fingerprint])


def packet(directory, dist, commit, parent):
    need(dist.is_dir() and not dist.is_symlink(), "DIST_DIRECTORY")
    files, sizes = {}, {}
    (directory / "objects").mkdir()
    for source in sorted(dist.rglob("*")):
        need(not source.is_symlink(), "DIST_SYMLINK")
        if source.is_dir():
            continue
        name = source.relative_to(dist).as_posix()
        if name.startswith("backup-tool/"):
            continue
        need(re.fullmatch(r"[a-zA-Z0-9_./-]+", name) and source.is_file()
             and source.stat().st_size <= 64 * 1024 * 1024, "DIST_INVENTORY")
        data = source.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        files[name] = {"sha256": digest, "size": len(data)}
        if digest not in sizes:
            (directory / "objects" / digest).write_bytes(data)
            sizes[digest] = len(data)
    need({"index.html", "sw.js", "manifest.webmanifest"} <= files.keys() and
         all(name in ("index.html", "sw.js", "manifest.webmanifest") or name.startswith(("assets/", "icons/"))
             for name in files), "DIST_CONTRACT")
    manifest = dict(version=1, commit=commit, parent=parent, files=files, database="retain")
    raw = (json.dumps(manifest, sort_keys=True, separators=(",", ":")) + "\n").encode()
    (directory / "manifest.json").write_bytes(raw)
    return hashlib.sha256(raw).hexdigest(), sizes


def release(directory, args, *, expected_parent=None):
    binary = openssl()
    secret = open_key(binary, create=False)
    parent = remote(["/usr/bin/readlink", STORE + "/live"], capture=True).decode().strip().split("/")
    need(len(parent) == 3 and parent[0] == "releases" and parent[2] == "web" and
         bool(HEX64.fullmatch(parent[1])), "ACTIVE_CHAIN_POINTER")
    need(expected_parent is None or parent[1] == expected_parent, "ACTIVE_POINTER_CHANGED")
    release_id, sizes = packet(directory, args.dist, args.commit, parent[1])
    sign(binary, secret, directory / "manifest.json", directory / "manifest.sig")
    sealed = intake(release_id)
    output = remote(["/usr/bin/python3", "-I", "-c", MISSING], payload=json.dumps(sizes).encode(),
                    capture=True).decode().splitlines()
    need(set(output) <= sizes.keys() and len(set(output)) == len(output), "DELTA_INVENTORY")
    print(f"TRANSFER: {len(output)}/{len(sizes)} objects ({sum(sizes[x] for x in output)} bytes)", flush=True)
    transfer(directory, sealed, ["manifest.json", "manifest.sig", *["objects/" + item for item in output]])
    marker = action("prepare", [sealed], capture=True)
    need(len(marker) == 1 and re.fullmatch("PF_PREPARED " + release_id + r" [a-f0-9]{64}", marker[0]),
         "RELEASE_SEAL")
    print(marker[0], flush=True)
    if args.mode == "prepare":
        return marker[0].split()[-1]
    if args.mode == "release" and input("Activate this reviewed release? Type ACTIVATE: ") == "ACTIVATE":
        seal = marker[0].split()[-1]
        approve(binary, secret, directory, "ACTIVATE " + release_id + " " + seal)
        approval = "activate-" + seal + ".sig"
        (directory / "approval.sig").rename(directory / approval)
        transfer(directory, sealed, [approval])
        action("activate", [sealed + "/" + approval, release_id])


def main(bundle_b64, expected_sha):
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", nargs="?", choices=("setup", "prepare", "release", "rollback"), default="setup")
    parser.add_argument("dist", nargs="?", type=Path)
    parser.add_argument("commit", nargs="?")
    args = parser.parse_args()
    if args.mode in ("release", "prepare"):
        need(args.dist and args.commit and re.fullmatch(r"[a-f0-9]{40}", args.commit),
             "USAGE_RELEASE_DIST_COMMIT")
    if args.mode == "rollback":
        need(args.dist and HEX64.fullmatch(str(args.dist)) and args.commit and
             HEX64.fullmatch(args.commit), "USAGE_ROLLBACK_RELEASE_AND_SEAL")
    raw = base64.b64decode(bundle_b64, validate=True)
    need(hashlib.sha256(raw).hexdigest() == expected_sha, "OPERATOR_BUNDLE_HASH")
    with tempfile.TemporaryDirectory(prefix="pf-contabo-") as work:
        directory = Path(work)
        configure_ssh(directory)
        if args.mode == "setup":
            setup(directory, raw, expected_sha)
        elif args.mode == "rollback":
            release_id, seal = str(args.dist), args.commit
            need(input("Roll back to the signed predecessor? Type ROLLBACK: ") == "ROLLBACK", "ROLLBACK_DECLINED")
            binary = openssl()
            secret = open_key(binary, create=False)
            sealed = intake(release_id)
            approve(binary, secret, directory, "ROLLBACK " + release_id + " " + seal)
            name = "rollback-" + seal + ".sig"
            (directory / "approval.sig").rename(directory / name)
            transfer(directory, sealed, [name])
            action("rollback", [sealed + "/" + name, release_id])
        else:
            release(directory, args)
