#!/usr/bin/env python3
import atexit
import importlib.util
import os
from pathlib import Path
import shutil
import socket
import ssl
import time
import urllib.request
import subprocess
import tempfile

spec = importlib.util.spec_from_file_location("chain", Path(__file__).with_name("release-chain.py"))
chain = importlib.util.module_from_spec(spec)
spec.loader.exec_module(chain)


def rejects(code, callback):
    try:
        callback()
    except chain.life.Hold as exc:
        assert str(exc) == code, exc
    else:
        raise AssertionError("Expected " + code)


with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    private = root / "private.pem"
    store_root = root / "store"
    store_root.mkdir()
    subprocess.run(["openssl", "genpkey", "-algorithm", "Ed25519", "-out", private], check=True)
    subprocess.run(["openssl", "pkey", "-in", private, "-pubout", "-out", store_root / "signing.pub"], check=True)
    tls_port = None
    nginx = os.environ.get("PF_CHAIN_NGINX")
    if nginx:
        # The stable pointer is served by a private daemon, not the system nginx.
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            tls_port = sock.getsockname()[1]
        conf = root / "nginx.conf"
        for directory in ("body", "proxy", "fastcgi", "uwsgi", "scgi"):
            (root / directory).mkdir()
        cert, key = root / "cert.pem", root / "tls.pem"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                        "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
                        "-out", cert, "-keyout", key], check=True, stderr=subprocess.DEVNULL)
        conf.write_text(
            f"pid {root}/nginx.pid; error_log {root}/nginx.log; events {{}} http {{ access_log off; "
            f"client_body_temp_path {root}/body; proxy_temp_path {root}/proxy; fastcgi_temp_path {root}/fastcgi; "
            f"uwsgi_temp_path {root}/uwsgi; scgi_temp_path {root}/scgi; "
            f"server {{ listen 127.0.0.1:{tls_port} ssl; ssl_certificate {cert}; ssl_certificate_key {key}; "
            f"root {store_root}/live; open_file_cache off; "
            f"location /assets/ {{ try_files $uri @retained; }} "
            f"location @retained {{ root {store_root}/retained; }} }} }}"
        )
        nginx_process = subprocess.Popen([nginx, "-p", str(root), "-c", str(conf), "-g", "daemon off;"])
        def stop_nginx():
            if nginx_process.poll() is None:
                nginx_process.terminate()
                nginx_process.wait(timeout=10)
        atexit.register(stop_nginx)
        for _ in range(100):
            try:
                with socket.create_connection(("127.0.0.1", tls_port), timeout=0.1):
                    break
            except OSError:
                time.sleep(0.02)

    policy = store_root / "policy"
    policy_text = """#!/bin/sh
set -eu
case "$1" in
  backup|rehearse|bootstrap) test -f "releases/$2/web/index.html";;
  health) test "$(readlink live)" = "releases/$2/web"; test ! -f "reject-$2";;
  *) exit 2;;
esac
if test "$1" = backup && test -f backup-version; then
  cat backup-version
else
  printf '%064d\n' 1
fi
"""
    if tls_port is not None:
        policy_text = policy_text.replace('test ! -f "reject-$2";;',
            'test ! -f "reject-$2"; '
            f'/usr/bin/curl --max-time 3 -fsS --cacert {cert} https://127.0.0.1:{tls_port}/ '
            '| /usr/bin/cmp - "releases/$2/web/index.html";;')
    policy.write_text(policy_text)
    policy.chmod(0o700)
    store = chain.Store(store_root)

    def authorize(message):
        path = root / "approve.txt"
        path.write_text("pure-function-release-approval-v1\n" + message + "\n")
        signature = root / "approve.sig"
        subprocess.run(["openssl", "pkeyutl", "-rawin", "-sign", "-inkey", private,
                        "-in", path, "-out", signature], check=True)
        return message, signature
    source = root / "source"
    source.mkdir()
    (source / "assets").mkdir()
    (source / "assets/shared.js").write_bytes(b"x" * 10000)
    (source / "sw.js").write_text("worker")
    (source / "manifest.webmanifest").write_text("manifest")

    def packet(number, parent):
        (source / "index.html").write_text(f"release {number}")
        (source / "assets" / f"release-{number}.js").write_text(f"unique {number}")
        previous = source / "assets" / f"release-{number - 1}.js"
        if previous.exists():
            previous.unlink()
        directory = root / f"packet-{number}"
        return directory, chain.pack(source, directory, f"{number:040x}", parent, private)

    genesis, first = packet(0, None)
    rejects("PREDECESSOR_OR_BOOTSTRAP", lambda: store.prepare(genesis))
    assert store.prepare(genesis, *authorize("BOOTSTRAP " + first)) == first

    one, id_one = packet(1, first)
    again = root / "same-packet"
    assert chain.pack(source, again, f"{1:040x}", first, private) == id_one
    assert (one / "manifest.sig").read_bytes() == (again / "manifest.sig").read_bytes()
    missing = store.missing(one)
    total = sum(f.stat().st_size for f in (one / "objects").iterdir())
    transferred = sum((one / "objects" / h).stat().st_size for h in missing)
    assert len(missing) == 2 and transferred < total / 10
    intake = root / "intake"
    shutil.copytree(one, intake, ignore=shutil.ignore_patterns("objects"))
    (intake / "objects").mkdir()
    for h in missing:
        (intake / "objects" / h).write_bytes(b"partial")
    rejects("OBJECT_HASH", lambda: store.prepare(intake))
    for h in missing:
        shutil.copyfile(one / "objects" / h, intake / "objects" / h)
    seal_one = store.prepare(intake)
    assert store.prepare(intake) == seal_one
    assert not store.missing(intake)
    rejects("OWNER_APPROVAL", lambda: store.operate(id_one, "activate", "wrong"))
    approval = lambda verb, release, seal: authorize(f"{verb} {release} {seal}")
    document, _ = approval("ACTIVATE", id_one, seal_one)
    _, wrong_signature = approval("ROLLBACK", id_one, seal_one)
    rejects("OWNER_APPROVAL_SIGNATURE", lambda: store.operate(id_one, "activate", document, wrong_signature))
    (store_root / "backup-version").write_text("2" * 64 + "\n")
    rejects("BACKUP_EVIDENCE_CHANGED", lambda: store.operate(id_one, "activate", *approval("ACTIVATE", id_one, seal_one)))
    newer_seal = store.prepare(intake)
    assert newer_seal != seal_one
    assert (store.releases / id_one / f"seal-{seal_one}.json").exists()
    rejects("OWNER_APPROVAL", lambda: store.operate(id_one, "activate", *approval("ACTIVATE", id_one, seal_one)))
    seal_one = newer_seal
    store.operate(id_one, "activate", *approval("ACTIVATE", id_one, seal_one))
    assert store.current() == id_one
    assert (store.live / "assets/release-0.js").read_text() == "unique 0"
    rejects("EXISTING_JOURNAL_NO_REPLAY", lambda: store.operate(id_one, "activate", *approval("ACTIVATE", id_one, seal_one)))

    two, id_two = packet(2, id_one)
    seal_two = store.prepare(two)
    (store_root / f"reject-{id_two}").touch()
    try:
        store.operate(id_two, "activate", *approval("ACTIVATE", id_two, seal_two))
    except subprocess.CalledProcessError:
        assert store.current() == id_one
    else:
        raise AssertionError("Expected failed post-switch health check")

    three, id_three = packet(3, id_one)
    assert store.prepare(three)
    three_seal = store.prepare(three)
    # Simulate process loss after setting the live pointer but before health.
    path, _ = store.load(id_three)
    chain.life.atomic(path / "activation.json", chain.canonical(
        dict(version=1, identity=three_seal, state="SWITCHING")))
    store.pointer(id_three)
    rejects("OTHER_RELEASE_RECOVERY_REQUIRED", lambda: store.prepare(two))
    store.operate(id_three, "recover")
    assert store.current() == id_one

    four, id_four = packet(4, id_one)
    seal_four = store.prepare(four)
    store.operate(id_four, "activate", *approval("ACTIVATE", id_four, seal_four))
    five, id_five = packet(5, id_four)
    seal_five = store.prepare(five)
    store.operate(id_five, "activate", *approval("ACTIVATE", id_five, seal_five))
    assert store.current() == id_five
    store.operate(id_five, "rollback", *approval("ROLLBACK", id_five, seal_five))
    assert store.current() == id_four
    assert (store.retained / "assets/release-5.js").read_text() == "unique 5"
    if tls_port is not None:
        context = ssl.create_default_context(cafile=str(cert))
        with urllib.request.urlopen(f"https://127.0.0.1:{tls_port}/assets/release-5.js",
                                    context=context, timeout=3) as served:
            assert served.read() == b"unique 5"
    store.operate(id_four, "rollback", *approval("ROLLBACK", id_four, seal_four))
    assert store.current() == id_one
    forged = root / "forged"
    shutil.copytree(four, forged)
    (forged / "manifest.json").write_bytes((forged / "manifest.json").read_bytes().replace(b'"retain"', b'"delete"'))
    rejects("MANIFEST_CONTRACT", lambda: store.missing(forged))
    (forged / "manifest.json").write_bytes((four / "manifest.json").read_bytes().replace(b"0" * 39 + b"4", b"1" * 40))
    rejects("MANIFEST_SIGNATURE", lambda: store.missing(forged))
    with store.locked():
        try:
            with store.locked():
                raise AssertionError("Concurrent writer entered")
        except BlockingIOError:
            pass
    if tls_port is not None:
        stop_nginx()
        print("PASS: private Nginx HTTPS checked the live root at each health boundary")
    print(f"PASS: three successive activations and two interrupted/failed attempts; rollback, tamper, approval and concurrent writer. Delta {transferred}/{total} B")
