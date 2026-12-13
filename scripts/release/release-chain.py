#!/usr/bin/env python3
"""Signed frontend releases using a private store and a stable webroot pointer.

A host-policy executable supplies independent backup, rehearsal and live checks.
The operator contains no migration, service-installation or network credentials.
"""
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
import subprocess
import tempfile

spec = importlib.util.spec_from_file_location("frontend_lifecycle", Path(__file__).with_name("frontend-lifecycle.py"))
life = importlib.util.module_from_spec(spec)
spec.loader.exec_module(life)
need = life.need
MAX_OBJECT = 64 * 1024 * 1024
REQUIRED = {"index.html", "sw.js", "manifest.webmanifest"}


def canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True) + "\n").encode()


def sha_file(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def bounded(path, limit):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        stats = os.fstat(stream.fileno())
        need(stat.S_ISREG(stats.st_mode) and stats.st_size <= limit, "BOUNDED_FILE")
        raw = stream.read(limit + 1)
        need(len(raw) == stats.st_size, "BOUNDED_FILE_CHANGED")
        return raw


def verify_signature(key, raw, signature, failure):
    need(len(signature) == 64, failure)
    with tempfile.TemporaryDirectory() as directory:
        message = Path(directory) / "message"
        proof = Path(directory) / "signature"
        message.write_bytes(raw)
        proof.write_bytes(signature)
        command = ["/usr/bin/openssl", "pkeyutl", "-rawin", "-verify", "-pubin",
                   "-inkey", str(key), "-in", str(message), "-sigfile", str(proof)]
        need(subprocess.run(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            timeout=10).returncode == 0, failure)


def signed(path, key, *, create=False):
    manifest, signature = path / "manifest.json", path / "manifest.sig"
    raw = bounded(manifest, 2_000_000)
    data = json.loads(raw)
    need(raw == canonical(data) and set(data) == {"version", "commit", "parent", "files", "database"}
         and data["version"] == 1 and data["database"] == "retain"
         and re.fullmatch("[0-9a-f]{40}", data["commit"])
         and (data["parent"] is None or life.digest_string(data["parent"])), "MANIFEST_CONTRACT")
    files = data["files"]
    need(isinstance(files, dict) and REQUIRED <= set(files) and len(files) <= 5000, "INVENTORY")
    for name, item in files.items():
        need(life.valid_name(name) and set(item) == {"sha256", "size"}
             and life.digest_string(item["sha256"]) and type(item["size"]) is int
             and 0 <= item["size"] <= MAX_OBJECT, "INVENTORY_ENTRY")
    if create:
        command = ["/usr/bin/openssl", "pkeyutl", "-rawin", "-sign", "-inkey", str(key),
                   "-in", str(manifest), "-out", str(signature)]
        need(subprocess.run(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            timeout=10).returncode == 0, "MANIFEST_SIGN")
    signature_data = bounded(signature, 64)
    if not create:
        # An intake writer can replace files concurrently. Verify the bytes
        # we parsed, rather than asking OpenSSL to reopen an intake path.
        verify_signature(key, raw, signature_data, "MANIFEST_SIGNATURE")
    return life.sha(raw), data, raw, signature_data


def pack(source, target, commit, parent, key):
    files = {}
    target.mkdir(mode=0o700)
    need(source.is_dir() and not source.is_symlink(), "SOURCE_DIRECTORY")
    objects = target / "objects"
    objects.mkdir(mode=0o700)
    for path in sorted(source.rglob("*")):
        need(not path.is_symlink(), "SOURCE_SYMLINK")
        if path.is_dir():
            continue
        name = path.relative_to(source).as_posix()
        if name.startswith("backup-tool/"):
            continue
        need(path.is_file() and life.valid_name(name) and path.stat().st_size <= MAX_OBJECT, "SOURCE_FILE")
        data = bounded(path, MAX_OBJECT)
        checksum = life.sha(data)
        if not (objects / checksum).exists():
            life.atomic(objects / checksum, data)
        files[name] = {"sha256": checksum, "size": len(data)}
    life.atomic(target / "manifest.json", canonical(dict(version=1, commit=commit, parent=parent, files=files, database="retain")))
    return signed(target, key, create=True)[0]


def matches(path, item):
    return (path.is_file() and not path.is_symlink() and path.stat().st_size == item["size"]
            and sha_file(path) == item["sha256"])


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


class Store:
    def __init__(self, root):
        self.root = root.resolve(strict=True)
        self.objects = self.root / "objects"
        self.releases = self.root / "releases"
        self.retained = self.root / "retained"
        self.live = self.root / "live"
        self.key = self.root / "signing.pub"
        self.policy = self.root / "policy"
        for path in (self.root, self.key, self.policy):
            info = path.lstat()
            kind = stat.S_ISDIR if path == self.root else stat.S_ISREG
            need(kind(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o022,
                 "STORE_OR_POLICY_PROTECTION")
        for path in (self.objects, self.releases, self.retained):
            try:
                path.mkdir(mode=0o755)
                path.chmod(0o755)
            except FileExistsError:
                pass
            info = path.lstat()
            need(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid()
                 and not info.st_mode & 0o022, "STORE_DIRECTORY_PROTECTION")

    @contextlib.contextmanager
    def locked(self, *, legacy=True):
        with contextlib.ExitStack() as locks:
            local = locks.enter_context(os.fdopen(
                os.open(self.root / "lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), "r+b"))
            fcntl.flock(local, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fd = None
            configuration = self.root / "contabo-policy.json"
            if legacy and os.path.lexists(configuration):
                info = configuration.lstat()
                need(info.st_uid == os.geteuid() and not info.st_mode & 0o022, "POLICY_CONFIGURATION_PROTECTION")
                path = Path(json.loads(bounded(configuration, 8192))["legacyLock"])
                need(path.is_absolute(), "LEGACY_LOCK_PATH")
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                locks.callback(os.close, fd)
                legacy_info = os.fstat(fd)
                need(stat.S_ISREG(legacy_info.st_mode) and legacy_info.st_uid == os.geteuid()
                     and not legacy_info.st_mode & 0o022, "LEGACY_LOCK_PROTECTION")
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.legacy_fd = fd
            try:
                yield
            finally:
                self.legacy_fd = None

    def current(self):
        if not os.path.lexists(self.live):
            return None
        need(self.live.is_symlink(), "LIVE_POINTER_TYPE")
        match = re.fullmatch(r"releases/([a-f0-9]{64})/web", os.readlink(self.live))
        need(match is not None, "UNKNOWN_LIVE_POINTER")
        return match[1]

    def pointer(self, release):
        link = self.root / ".live-next"
        if link.is_symlink():
            link.unlink()
        link.symlink_to(f"releases/{release}/web")
        os.replace(link, self.live)
        sync_dir(self.root)

    def evidence(self, phase, release, parent):
        environment = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C"}
        fd = getattr(self, "legacy_fd", None)
        if fd is not None:
            environment["PF_LEGACY_LOCK_FD"] = str(fd)
        result = subprocess.run([str(self.policy), phase, release, parent or "-"],
                                cwd=self.root, env=environment, pass_fds=() if fd is None else (fd,),
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=2400 if phase == "rehearse" else 120, check=True)
        evidence = result.stdout.decode("ascii").strip()
        need(life.digest_string(evidence), "POLICY_EVIDENCE")
        return evidence

    def load(self, release):
        need(life.digest_string(release), "RELEASE_ID")
        path = self.releases / release
        identity, data, _, _ = signed(path, self.key)
        need(identity == release, "RELEASE_IDENTITY")
        return path, data

    def missing(self, packet):
        _, data, _, _ = signed(packet, self.key)
        return sorted({item["sha256"] for item in data["files"].values()
                       if not matches(self.objects / item["sha256"], item)})

    def verify_web(self, release):
        path, data = self.load(release)
        files = self.inventory(data)
        life.tree(path / "web", {name: obj["sha256"] for name, obj in files.items()})
        return path, data

    def inventory(self, data):
        files = dict(data["files"])
        if data["parent"]:
            _, old = self.load(data["parent"])
            # Keep one predecessor generation of hashed URLs for clients
            # still running its HTML. Never combine mutable entrypoints.
            for name, item in old["files"].items():
                if name.startswith("assets/"):
                    need(name not in files or files[name] == item, "RETAINED_ASSET_COLLISION")
                    files.setdefault(name, item)
        return files

    def retain_assets(self, release):
        _, data = self.load(release)
        # The web server may serve this fallback independently of the active
        # pointer. Only a signed, authorized activation may populate it.
        for name, item in data["files"].items():
            if not name.startswith("assets/"):
                continue
            target = self.retained / name
            if os.path.lexists(target):
                need(matches(target, item), "HISTORICAL_ASSET_COLLISION")
                continue
            source = self.objects / item["sha256"]
            need(matches(source, item), "MISSING_RETAINED_OBJECT")
            missing = []
            directory = target.parent
            while not directory.exists():
                missing.append(directory)
                directory = directory.parent
            for directory in reversed(missing):
                directory.mkdir(mode=0o755)
                directory.chmod(0o755)
            os.link(source, target)
            for directory in (target.parent, *target.parent.parents):
                sync_dir(directory)
                if directory == self.retained:
                    break

    def no_pending(self, except_release=None):
        for path in self.releases.iterdir():
            if not life.digest_string(path.name) or path.name == except_release:
                continue
            journal = path / "activation.json"
            if journal.exists():
                need(json.loads(journal.read_bytes())["state"] not in life.PENDING,
                     "OTHER_RELEASE_RECOVERY_REQUIRED")

    def prepare(self, packet, bootstrap=None, approval_signature=None, *, bootstrap_evidence=None):
        self.no_pending()
        release, data, raw, sig = signed(packet, self.key)
        parent = data["parent"]
        need(parent == self.current() and (parent is not None or bootstrap == "BOOTSTRAP " + release),
             "PREDECESSOR_OR_BOOTSTRAP")
        if parent:
            self.verify_web(parent)
        else:
            self.authorize("BOOTSTRAP " + release, bootstrap, approval_signature)
        path = self.releases / release
        if not path.exists():
            for item in data["files"].values():
                target = self.objects / item["sha256"]
                if matches(target, item):
                    continue
                incoming = packet / "objects" / item["sha256"]
                fd = os.open(incoming, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                with os.fdopen(fd, "rb") as stream:
                    need(stat.S_ISREG(os.fstat(stream.fileno()).st_mode), "OBJECT_TYPE")
                    blob = stream.read(item["size"] + 1)
                need(len(blob) == item["size"] and life.sha(blob) == item["sha256"], "OBJECT_HASH")
                life.atomic(target, blob)
                target.chmod(0o444)
            with tempfile.TemporaryDirectory(dir=self.releases) as tmpdir:
                temporary = Path(tmpdir) / "release"
                temporary.mkdir(mode=0o755)
                temporary.chmod(0o755)
                web = temporary / "web"
                web.mkdir(mode=0o755)
                for name, item in self.inventory(data).items():
                    target = web / name
                    target.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
                    source = self.objects / item["sha256"]
                    need(matches(source, item), "MISSING_OBJECT")
                    shutil.copyfile(source, target)
                    target.chmod(0o644)
                    with target.open("rb") as stream:
                        os.fsync(stream.fileno())
                for directory, _, _ in os.walk(web, topdown=False):
                    Path(directory).chmod(0o755)
                    sync_dir(directory)
                life.atomic(temporary / "manifest.json", raw)
                life.atomic(temporary / "manifest.sig", sig)
                temporary.rename(path)
                sync_dir(self.releases)
        self.verify_web(release)
        if parent is None:
            evidence = bootstrap_evidence or self.evidence("bootstrap", release, None)
            need(life.digest_string(evidence), "BOOTSTRAP_EVIDENCE")
            life.atomic(path / "bootstrap.json", canonical(dict(release=release, evidence=evidence)))
            self.retain_assets(release)
            self.pointer(release)
            return release
        need(not (path / "activation.json").exists(), "EXISTING_JOURNAL_NO_REPLAY")
        seal_path = path / "seal.json"
        backup = self.evidence("backup", release, parent)
        policy = sha_file(self.policy)
        if seal_path.exists():
            prior = bounded(seal_path, 4096)
            recorded = json.loads(prior)
            if recorded["backup"] == backup and recorded["policy"] == policy:
                return life.sha(prior)
        rehearsal = self.evidence("rehearse", release, parent)
        need(self.evidence("backup", release, parent) == backup and sha_file(self.policy) == policy,
             "EVIDENCE_CHANGED_DURING_REHEARSAL")
        seal = canonical(dict(release=release, parent=parent, backup=backup, rehearsal=rehearsal, policy=policy))
        digest = life.sha(seal)
        retained = path / ("seal-" + digest + ".json")
        if not retained.exists():
            life.atomic(retained, seal)
        life.atomic(seal_path, seal)
        return digest

    def authorize(self, message, approval, signature):
        need(approval == message and isinstance(signature, Path), "OWNER_APPROVAL")
        verify_signature(self.key, ("pure-function-release-approval-v1\n" + message + "\n").encode(),
                         bounded(signature, 64), "OWNER_APPROVAL_SIGNATURE")

    def operate(self, release, mode, approval=None, approval_signature=None):
        self.no_pending(release if mode == "recover" else None)
        path, data = self.load(release)
        if mode == "activate":
            self.verify_web(release)
        parent = data["parent"]
        need(parent is not None, "GENESIS_IMMUTABLE")
        self.verify_web(parent)
        raw = (path / "seal.json").read_bytes()
        seal = json.loads(raw)
        need(seal.get("parent") == parent and seal.get("release") == release
             and all(life.digest_string(seal.get(field)) for field in ("backup", "rehearsal")), "SEAL_IDENTITY")
        receipt = life.sha(raw)
        if mode in ("activate", "rollback"):
            self.authorize(mode.upper() + " " + release + " " + receipt, approval, approval_signature)
        store = self

        class Driver:
            def current(self):
                current = store.current()
                return {parent: "baseline", release: "candidate"}.get(current, "unknown")

            def apply(self, label):
                if label == "candidate":
                    store.retain_assets(release)
                store.pointer(parent if label == "baseline" else release)

            def verify(self, label):
                expected = parent if label == "baseline" else release
                need(store.current() == expected, "LIVE_POINTER_DRIFT")
                store.verify_web(expected)
                store.evidence("health", expected, None)

        transaction = life.Transaction(path / "activation.json", receipt, Driver())
        if mode == "activate":
            need(seal.get("policy") == sha_file(self.policy), "SEALED_POLICY_CHANGED")
            need(self.evidence("backup", release, parent) == seal["backup"], "BACKUP_EVIDENCE_CHANGED")
        getattr(transaction, mode)()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--store", type=Path)
    commands = parser.add_subparsers(dest="mode", required=True)
    build = commands.add_parser("pack")
    for name in ("source", "packet", "key"):
        build.add_argument("--" + name, required=True, type=Path)
    build.add_argument("--commit", required=True)
    build.add_argument("--parent")
    for mode in ("missing", "bootstrap", "prepare"):
        command = commands.add_parser(mode)
        command.add_argument("packet", type=Path)
        if mode == "bootstrap":
            command.add_argument("--approve", required=True)
            command.add_argument("--approval-signature", required=True, type=Path)
    for mode in ("activate", "rollback", "recover"):
        command = commands.add_parser(mode)
        command.add_argument("release")
        if mode != "recover":
            command.add_argument("--approve", required=True)
            command.add_argument("--approval-signature", required=True, type=Path)
    args = parser.parse_args()
    if args.mode == "pack":
        print(pack(args.source, args.packet, args.commit, args.parent, args.key))
        return
    store = Store(args.store)
    with store.locked(legacy=args.mode != "bootstrap"):
        if args.mode == "missing":
            for item in store.missing(args.packet):
                print("objects/" + item)
        elif args.mode in ("bootstrap", "prepare"):
            print(store.prepare(args.packet, getattr(args, "approve", None), getattr(args, "approval_signature", None)))
        else:
            store.operate(args.release, args.mode, getattr(args, "approve", None), getattr(args, "approval_signature", None))


if __name__ == "__main__":
    main()
