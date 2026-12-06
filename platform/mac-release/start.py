"""Single macOS entry point using the existing trusted Contabo identity."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import secrets
import shlex
import subprocess
import sys
import tempfile
import zipfile

HOST = "66.94.122.150"
ACCOUNT = "armin"
FINGERPRINT = "SHA256:YpHXCzGnmLnlKdaVR/X2Qoyz7ddPpPUqtzLWCrIeaAc"
FILES = ("lifecycle.py", "commission.py", "pg-restore", "schema.tar.age")
OLD_ARCHIVE = Path("PureFunction-Release/archives/db-20261206T030015Z-501557")
OLD_FILES = {"database.dump.age", "globals.sql.age", "storage.tar.age"}


def ssh_options(temporary):
    ssh = Path.home() / ".ssh"
    known = ssh / "known_hosts"
    identity = ssh / "purefunction_contabo_v2"
    if not identity.is_file() or not known.is_file():
        raise RuntimeError("کلید یا میزبان تأییدشدهٔ Contabo روی این مک پیدا نشد.")
    records = subprocess.check_output(["ssh-keygen", "-F", HOST, "-f", str(known)], timeout=8)
    for line in records.splitlines():
        if line.startswith(b"#") or len(line.split()) < 3 or line.split()[1] != b"ssh-ed25519":
            continue
        fingerprint = subprocess.check_output(["ssh-keygen", "-lf", "-"], input=line + b"\n", timeout=8).split()
        if len(fingerprint) > 1 and fingerprint[1].decode() == FINGERPRINT:
            pinned = temporary / "known_hosts"
            pinned.write_bytes(line + b"\n")
            return ["-i", str(identity), "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=yes",
                    "-o", "HostKeyAlgorithms=ssh-ed25519", "-o", f"UserKnownHostsFile={pinned}",
                    "-o", "GlobalKnownHostsFile=/dev/null", "-o", "ConnectTimeout=12", "-o",
                    "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2", "-o", "ClearAllForwardings=yes"]
    raise RuntimeError("اثر انگشت Contabo با اتصال مورد اعتماد برابر نیست.")


def verified_archive(folder):
    receipt = folder / "SHA256SUMS"
    if folder.is_symlink() or receipt.is_symlink() or not receipt.is_file():
        raise RuntimeError("آرشیو رمزگذاری‌شدهٔ قبلی روی مک پیدا نشد.")
    rows = [re.fullmatch(r"([a-f0-9]{64})  ([a-z.]+)", line)
            for line in receipt.read_text(encoding="ascii").splitlines()]
    if len(rows) != len(OLD_FILES) or not all(rows) or {row[2] for row in rows} != OLD_FILES:
        raise RuntimeError("رسید آرشیو قبلی معتبر نیست.")
    for row in rows:
        digest, name = row.groups()
        path = folder / name
        if not path.is_file() or path.is_symlink():
            raise RuntimeError("یکی از فایل‌های آرشیو قبلی پیدا نشد.")
        hasher = hashlib.sha256()
        with path.open("rb") as handle:
            for chunk in iter(lambda: handle.read(1024**2), b""):
                hasher.update(chunk)
        if hasher.hexdigest() != digest:
            raise RuntimeError("صحت آرشیو رمزگذاری‌شدهٔ قبلی تأیید نشد.")


def pack(package, output):
    receipt = {}
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        for name in FILES:
            data = (package / name).read_bytes()
            receipt[name] = hashlib.sha256(data).hexdigest()
            archive.writestr(zipfile.ZipInfo(name), data, zipfile.ZIP_DEFLATED)
        archive.writestr(zipfile.ZipInfo("manifest.json"), json.dumps(receipt), zipfile.ZIP_DEFLATED)
    return hashlib.sha256(output.read_bytes()).hexdigest()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("run", "status", "rollback"), nargs="?", default="run")
    args = parser.parse_args()
    if args.action == "run":
        verified_archive(Path.home() / OLD_ARCHIVE)
    package = Path(__file__).resolve().parent
    remote = ACCOUNT + "@" + HOST
    with tempfile.TemporaryDirectory(prefix="pf-eedcfe9-") as directory:
        temporary = Path(directory)
        options = ssh_options(temporary)
        path = f"/home/{ACCOUNT}/.pf-eedcfe9-{secrets.token_hex(12)}.zip"
        zipped = temporary / "payload.zip"
        digest = pack(package, zipped)
        if args.action != "status":
            subprocess.run(["scp", "-q", *options, str(zipped), remote + ":" + path], check=True, timeout=180)
        command = shlex.join(("sudo", "--", "/usr/bin/python3", "-I", "-c",
                             (package / "host.py").read_text(), args.action, path, digest))
        return subprocess.run(["ssh", "-tt", *options, remote, command], timeout=1850).returncode


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (RuntimeError, OSError, subprocess.SubprocessError) as error:
        sys.exit(f"مسدود: {error}")
