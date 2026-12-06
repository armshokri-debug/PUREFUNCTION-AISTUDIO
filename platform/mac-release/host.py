"""Install a verified payload and attach to its independent systemd job."""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import time
import zipfile

BASE = Path("/var/lib/purefunction-commercial/eedcfe9-private")
UNIT = "pf-eedcfe9-private"
FILES = {"lifecycle.py", "commission.py", "pg-restore", "schema.tar.age", "manifest.json"}


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def system(*command, check=True):
    return subprocess.run(command, check=check, timeout=30, stdin=subprocess.DEVNULL,
                          text=True, capture_output=True)


def stage(path, expected):
    require(re.fullmatch(r"/home/armin/\.pf-eedcfe9-[0-9a-f]{24}\.zip", str(path)),
            "unexpected upload path")
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as handle:
        meta = os.fstat(handle.fileno())
        require(stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1 and
                0 < meta.st_size <= 2 * 1024**2, "unexpected upload")
        raw = handle.read(2 * 1024**2)
    require(hashlib.sha256(raw).hexdigest() == expected, "upload digest differs")
    directory = BASE / ("payload-" + expected)
    if directory.exists():
        return directory
    pending = Path(tempfile.mkdtemp(prefix="staged-upload-", dir=BASE))
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        entries = archive.infolist()
        require(len(entries) == len(FILES) and {e.filename for e in entries} == FILES,
                "unexpected package inventory")
        require(all(0 <= e.file_size <= 1024**2 for e in entries), "a package member exceeds its bound")
        receipt = json.loads(archive.read("manifest.json"))
        require(set(receipt) == FILES - {"manifest.json"}, "invalid manifest")
        for filename, digest in receipt.items():
            body = archive.read(filename)
            require(hashlib.sha256(body).hexdigest() == digest, "package member digest differs")
            target = pending / filename
            target.write_bytes(body)
            target.chmod(0o700 if filename == "pg-restore" else 0o600)
    pending.rename(directory)
    return directory


def active():
    result = system("systemctl", "is-active", UNIT, check=False)
    return result.stdout.strip() in {"active", "activating", "reloading"}


def follow():
    deadline = time.monotonic() + 1800
    position = 0
    log = BASE / "events.jsonl"
    while time.monotonic() < deadline:
        status = active()
        if log.exists():
            with log.open() as handle:
                handle.seek(position)
                while line := handle.readline():
                    if not line.endswith("\n"):
                        break
                    event = json.loads(line)
                    stage_name = event["stage"]
                    state_name = event["status"]
                    print(f"{state_name:8s} {stage_name}", flush=True)
                    if state_name == "blocked" and event.get("reason"):
                        print(event["reason"], flush=True)
                    position = handle.tell()
        if not status:
            return
        time.sleep(2)
    raise RuntimeError("wait timed out; background job retains its checkpoint")


def run():
    require(os.geteuid() == 0, "root is required for the scoped service")
    action, path, digest = sys.argv[1:]
    require(action in {"run", "rollback", "status"} and re.fullmatch(r"[a-f0-9]{64}", digest),
            "invalid package action")
    os.umask(0o077)
    BASE.mkdir(parents=True, mode=0o700, exist_ok=True)
    metadata = BASE.lstat()
    require(stat.S_ISDIR(metadata.st_mode) and metadata.st_uid == 0 and not metadata.st_mode & 0o077,
            "release state must be root-owned and private")
    if action != "status" and not active():
        payload = stage(Path(path), digest)
        result = system("systemd-run", "--quiet", "--collect", f"--unit={UNIT}",
                        "--property=RuntimeMaxSec=1740", "--property=TimeoutStopSec=30",
                        "--property=UMask=0077", "--property=KillMode=control-group",
                        "/usr/bin/python3", "-B", "-s", str(payload / "lifecycle.py"),
                        action, str(BASE), str(payload), check=False)
        require(not result.returncode or (action == "run" and active()), "could not start the scoped release job")
    elif action == "rollback" and active():
        raise RuntimeError("a release is active; wait until it has checkpointed before rolling back")
    follow()


if __name__ == "__main__":
    try:
        run()
    except (RuntimeError, ValueError, OSError, subprocess.SubprocessError) as error:
        sys.exit(f"مسدود: {error}")
