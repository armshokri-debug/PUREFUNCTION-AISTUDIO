#!/usr/bin/env python3
"""Build, verify and optionally install an exact reviewed operator archive.

No SSH, database access, application build, service reload or activation.
Install only after independently checking the archive digest and this verifier.
"""
import argparse
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile

FILES = (
    "contabo-baseline.py", "contabo-prepare.py", "contabo-cutover.py",
    "frontend-lifecycle.py", "frontend-stage.mjs",
    "operator-package.py", "verified/contabo-collaboration-v5.sh",
)
BASE = "16ebf116a37290a68889267c1a88f8b75de00cb6"
V5 = "1848f7f7a7aa282e31271111ad0429d0fb6935a1b2dcb3f838c8c12b1c82e1a8"
LIMIT = 4 * 1024 * 1024
MANIFEST = "MANIFEST.json"


def need(ok, code):
    if not ok:
        raise ValueError(code)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def hex_value(value, length):
    return isinstance(value, str) and bool(re.fullmatch(r"[a-f0-9]{" + str(length) + "}", value))


def metadata(data):
    return {"sha256": sha(data), "bytes": len(data)}


def manifest(candidate, tree, files):
    need(hex_value(candidate, 40) and hex_value(tree, 40) and candidate != BASE, "SOURCE_IDENTITY")
    need(set(files) == set(FILES), "OPERATOR_FILE_SET")
    need(sha(files["verified/contabo-collaboration-v5.sh"]) == V5, "V5_REFERENCE_HASH")
    return {"version": 1, "candidate": candidate, "tree": tree, "baseline": BASE,
            "status": "OPERATOR_ONLY_NOT_ACTIVATED",
            "database": {"mode": "retain", "migrations": []},
            "files": {name: metadata(files[name]) for name in sorted(files)}}


def encode(candidate, tree, files):
    entries = dict(files)
    entries[MANIFEST] = (json.dumps(manifest(candidate, tree, files), sort_keys=True) + "\n").encode()
    stream = io.BytesIO()
    with gzip.GzipFile(filename="", fileobj=stream, mode="wb", mtime=0) as zipped:
        with tarfile.open(fileobj=zipped, mode="w", format=tarfile.USTAR_FORMAT) as archive:
            for name, data in sorted(entries.items()):
                need(len(data) <= LIMIT, "MEMBER_SIZE")
                entry = tarfile.TarInfo(name)
                entry.size, entry.mode, entry.mtime = len(data), 0o644, 0
                entry.uid = entry.gid = 0
                entry.uname = entry.gname = ""
                archive.addfile(entry, io.BytesIO(data))
    result = stream.getvalue()
    need(len(result) <= LIMIT, "ARCHIVE_SIZE")
    return result


def decode(raw, candidate, expected):
    need(len(raw) <= LIMIT and hex_value(expected, 64) and sha(raw) == expected, "ARCHIVE_HASH")
    need(hex_value(candidate, 40), "CANDIDATE_IDENTITY")
    with gzip.GzipFile(fileobj=io.BytesIO(raw)) as zipped:
        plain = zipped.read(LIMIT + 1)
    need(len(plain) <= LIMIT, "EXPANSION_LIMIT")
    files = {}
    with tarfile.open(fileobj=io.BytesIO(plain), mode="r:") as archive:
        for member in archive:
            need(member.name in (*FILES, MANIFEST) and member.name not in files
                 and member.isfile() and member.type == tarfile.REGTYPE
                 and not member.pax_headers and 0 <= member.size <= LIMIT,
                 "UNEXPECTED_ARCHIVE_MEMBER")
            stream = archive.extractfile(member)
            need(stream is not None, "MISSING_ARCHIVE_MEMBER")
            files[member.name] = stream.read()
            need(len(files[member.name]) == member.size, "TRUNCATED_MEMBER")
    need(set(files) == {*FILES, MANIFEST}, "INCOMPLETE_ARCHIVE")
    recorded = json.loads(files[MANIFEST])
    payload = {name: files[name] for name in FILES}
    need(recorded == manifest(candidate, recorded.get("tree"), payload), "MANIFEST_MISMATCH")
    # Reject alternate encodings, hidden trailers and noncanonical metadata.
    need(encode(candidate, recorded["tree"], payload) == raw, "NONCANONICAL_ARCHIVE")
    return recorded, files


def git(root, *args):
    return subprocess.check_output(["git", "-C", str(root), *args], stderr=subprocess.DEVNULL)


def build(root, candidate, output):
    need(hex_value(candidate, 40), "CANDIDATE_IDENTITY")
    tree = git(root, "rev-parse", candidate + "^{tree}").decode().strip()
    need(git(root, "rev-parse", "HEAD^{tree}").decode().strip() == tree, "REVIEWED_TREE_MISMATCH")
    need(git(root, "rev-parse", candidate + "^{commit}").decode().strip() == candidate, "COMMIT_MISMATCH")
    git(root, "merge-base", "--is-ancestor", BASE, candidate)
    need(not git(root, "diff", "--name-only", BASE, candidate, "--", "supabase/proposals", "supabase/migrations"),
         "DATABASE_DIFF_REFUSED")
    payload = {}
    for name in FILES:
        path = "scripts/release/" + name
        listing = git(root, "ls-tree", candidate, "--", path).decode()
        need(re.fullmatch(r"100(?:644|755) blob [0-9a-f]{40}\t" + re.escape(path) + "\n", listing),
             "SOURCE_MODE_REFUSED")
        payload[name] = git(root, "show", candidate + ":" + path)
    raw = encode(candidate, tree, payload)
    decode(raw, candidate, sha(raw))
    need(encode(candidate, tree, payload) == raw, "NONDETERMINISTIC_PACKAGE")
    with output.open("xb") as stream:
        stream.write(raw)
    need(output.read_bytes() == raw, "PACKAGE_WRITE_MISMATCH")
    print("RESULT: OPERATOR_PACKAGE " + candidate + " " + sha(raw))


def protected_directory(path):
    item = path.lstat()
    need(stat.S_ISDIR(item.st_mode) and item.st_uid == 0 and not item.st_mode & 0o022,
         "UNPROTECTED_INSTALL_DIRECTORY")


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def verify_installed(root, files):
    protected_directory(root)
    found = set()
    for path in root.rglob("*"):
        item = path.lstat()
        if stat.S_ISDIR(item.st_mode):
            protected_directory(path)
            need(path.relative_to(root).as_posix() == "verified", "INSTALLED_EXTRA_DIRECTORY")
            continue
        name = path.relative_to(root).as_posix()
        need(stat.S_ISREG(item.st_mode) and item.st_uid == 0 and item.st_nlink == 1
             and not item.st_mode & 0o222 and name in files
             and item.st_size == len(files[name]) and path.read_bytes() == files[name],
             "INSTALLED_FILE_MISMATCH")
        found.add(name)
    need(found == set(files), "INSTALLED_INCOMPLETE")


def install_into(root, candidate, files):
    need(os.geteuid() == 0 and sys.flags.isolated, "ROOT_ISOLATED_PYTHON_REQUIRED")
    protected_directory(root)
    need(hex_value(candidate, 40) and set(files) == {*FILES, MANIFEST}, "INSTALL_INPUTS")
    destination = root / candidate
    if not os.path.lexists(destination):
        scratch = Path(tempfile.mkdtemp(prefix=".operator-", dir=root))
        try:
            for name, data in files.items():
                target = scratch / name
                target.parent.mkdir(mode=0o755, exist_ok=True)
                with target.open("xb") as stream:
                    stream.write(data)
                    stream.flush()
                    os.fsync(stream.fileno())
                target.chmod(0o444)
            sync_dir(scratch / "verified")
            sync_dir(scratch)
            verify_installed(scratch, files)
            need(not os.path.lexists(destination), "OPERATOR_DESTINATION_EXISTS")
            scratch.rename(destination)
            sync_dir(root)
        finally:
            if scratch.exists():
                shutil.rmtree(scratch)
    verify_installed(destination, files)
    return destination


def install(candidate, files):
    need(os.geteuid() == 0 and sys.flags.isolated, "ROOT_ISOLATED_PYTHON_REQUIRED")
    root = Path("/opt/purefunction/operators")
    protected_directory(Path("/"))
    protected_directory(Path("/opt"))
    for folder in (root.parent, root):
        if not os.path.lexists(folder):
            folder.mkdir(mode=0o755)
            sync_dir(folder.parent)
        protected_directory(folder)
    install_into(root, candidate, files)
    print("RESULT: OPERATOR_INSTALLED_NOT_ACTIVATED " + candidate)


def read_archive(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        need(stat.S_ISREG(info.st_mode) and info.st_size <= LIMIT, "ARCHIVE_FILE")
        return stream.read(LIMIT + 1)


def self_test(reference):
    files = {name: name.encode() for name in FILES}
    files["verified/contabo-collaboration-v5.sh"] = reference.read_bytes()
    candidate, tree = "a" * 40, "b" * 40
    raw = encode(candidate, tree, files)
    _, checked = decode(raw, candidate, sha(raw))
    need(all(checked[name] == data for name, data in files.items()), "ROUNDTRIP")
    need(raw == encode(candidate, tree, files), "DETERMINISM")
    for damaged, identity, digest in ((raw, "c" * 40, sha(raw)), (raw, candidate, "d" * 64),
                                      (raw + b"\0", candidate, sha(raw + b"\0"))):
        try:
            decode(damaged, identity, digest)
        except (ValueError, OSError, tarfile.TarError):
            continue
        raise AssertionError("invalid package accepted")
    plain = io.BytesIO()
    with tarfile.open(fileobj=plain, mode="w") as archive:
        entry = tarfile.TarInfo("../outside")
        entry.size = 1
        archive.addfile(entry, io.BytesIO(b"x"))
    invalid = gzip.compress(plain.getvalue(), mtime=0)
    try:
        decode(invalid, candidate, sha(invalid))
    except ValueError:
        pass
    else:
        raise AssertionError("traversal accepted")
    print("PASS: deterministic operator archive, exact candidate binding, tamper and traversal refusal")


def installation_test(reference):
    # Exercise the actual root installer in a disposable directory, not /opt.
    need(os.geteuid() == 0 and sys.flags.isolated, "ROOT_ISOLATED_PYTHON_REQUIRED")
    payload = {name: name.encode() for name in FILES}
    payload["verified/contabo-collaboration-v5.sh"] = reference.read_bytes()
    candidate = "a" * 40
    raw = encode(candidate, "b" * 40, payload)
    _, files = decode(raw, candidate, sha(raw))
    with tempfile.TemporaryDirectory(prefix="pf-operator-install-test-") as tmp:
        parent = Path(tmp)
        dest = install_into(parent, candidate, files)
        need(install_into(parent, candidate, files) == dest, "REPEAT_INSTALL")
        sample = dest / "contabo-cutover.py"
        sample.chmod(0o644)
        sample.write_bytes(b"tampered")
        sample.chmod(0o444)
        try:
            install_into(parent, candidate, files)
        except ValueError as exc:
            need(str(exc) == "INSTALLED_FILE_MISMATCH", "WRONG_TAMPER_REFUSAL")
        else:
            raise AssertionError("tampered install accepted")
        need(sample.read_bytes() == b"tampered", "TAMPER_OVERWRITTEN")
        sample.unlink()
        sample.symlink_to(dest / "frontend-lifecycle.py")
        try:
            install_into(parent, candidate, files)
        except ValueError as exc:
            need(str(exc) == "INSTALLED_FILE_MISMATCH", "WRONG_LINK_REFUSAL")
        else:
            raise AssertionError("symlink accepted")
        need(sample.is_symlink(), "SYMLINK_OVERWRITTEN")
        need(set(p.name for p in parent.iterdir()) == {candidate}, "SCRATCH_LEAK")
    print("PASS: actual root installer on disposable path; immutable files, repeat, tamper and symlink refusal")


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group(required=True)
    for name in ("self-test", "installation-test", "build", "verify", "install"):
        modes.add_argument("--" + name, action="store_true")
    parser.add_argument("--candidate")
    parser.add_argument("--archive", type=Path)
    parser.add_argument("--sha256")
    parser.add_argument("--repo", type=Path)
    args = parser.parse_args()
    try:
        if args.self_test:
            self_test(Path(__file__).resolve().parent / "verified" / "contabo-collaboration-v5.sh")
        elif args.installation_test:
            installation_test(Path(__file__).resolve().parent / "verified" / "contabo-collaboration-v5.sh")
        elif args.build:
            need(args.repo and args.archive, "BUILD_INPUTS")
            build(args.repo, args.candidate, args.archive)
        else:
            need(args.archive is not None, "ARCHIVE_REQUIRED")
            data, files = decode(read_archive(args.archive), args.candidate, args.sha256)
            if args.install:
                install(args.candidate, files)
            else:
                print("RESULT: OPERATOR_VERIFIED_NOT_ACTIVATED " + data["candidate"])
    except Exception as exc:
        label = str(exc)
        print("HOLD: " + (label if re.fullmatch(r"[A-Z0-9_]+", label) else type(exc).__name__),
              file=sys.stderr)
        sys.exit(1)
