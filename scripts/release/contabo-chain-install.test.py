#!/usr/bin/env python3
"""Exercise the renderer and adoption journal with an actual private Nginx."""
import gzip
from contextlib import contextmanager
import hashlib
import http.client
import importlib.util
import os
from pathlib import Path
import runpy
import shutil
import signal
import socket
import subprocess
import tempfile
import time

HERE = Path(__file__).resolve().parent
nginx = os.environ.get("PF_CHAIN_NGINX", "/usr/sbin/nginx")
render = runpy.run_path(str(HERE / "contabo-stable-nginx.py"))["render"]
spec = importlib.util.spec_from_file_location("life", HERE / "frontend-lifecycle.py")
life = importlib.util.module_from_spec(spec)
spec.loader.exec_module(life)

# The installed-host inventory path must never repair state or create a lock file.
installer = runpy.run_path(str(HERE / "contabo-chain-install.py"))
read_only_inventory = installer["read_only_inventory"]
readonly_client = runpy.run_path(str(HERE / "contabo-readonly-inventory.py"))
readonly_client["self_test"]()
class InventoryStore:
    def __init__(self, root): self.root, self.calls = root, []
    @contextmanager
    def locked(self):
        self.calls.append("lock-enter")
        try: yield
        finally: self.calls.append("lock-exit")
    def current(self):
        self.calls.append("current")
        return "a" * 64
    def no_pending(self): self.calls.append("no-pending")
    def verify_web(self, pointer):
        self.calls.append(("verify_web", pointer))
        return Path("/verified/release"), {"commit": "b" * 40, "parent": None}

with tempfile.TemporaryDirectory(prefix="pf-readonly-inventory-") as name:
    root = Path(name)
    (root / "lock").touch(mode=0o600)
    inventory_store = InventoryStore(root)
    pointer, release, manifest = read_only_inventory(inventory_store)
    assert pointer == "a" * 64 and manifest["commit"] == "b" * 40
    assert inventory_store.calls == ["lock-enter", "no-pending", "current",
                                     ("verify_web", "a" * 64), "current", "lock-exit"]

    class PendingInventoryStore(InventoryStore):
        def no_pending(self):
            self.calls.append("no-pending")
            raise RuntimeError("OTHER_RELEASE_RECOVERY_REQUIRED")
    pending_store = PendingInventoryStore(root)
    try:
        read_only_inventory(pending_store)
    except RuntimeError as exc:
        assert str(exc) == "OTHER_RELEASE_RECOVERY_REQUIRED"
    else:
        raise AssertionError("Read-only inventory accepted a pending release")
    assert pending_store.calls == ["lock-enter", "no-pending", "lock-exit"]

with tempfile.TemporaryDirectory(prefix="pf-readonly-inventory-missing-lock-") as name:
    root = Path(name)
    missing_store = InventoryStore(root)
    try:
        read_only_inventory(missing_store, lambda: [])
    except RuntimeError as exc:
        assert str(exc) == "STORE_LOCK_MISSING"
    else:
        raise AssertionError("Read-only inventory created a missing lock file")
    assert not (root / "lock").exists() and missing_store.calls == []

with tempfile.TemporaryDirectory(prefix="pf-chain-adoption-test-") as name:
    root = Path(name)
    old, new, retained = (root / name for name in ("old", "new", "retained"))
    fixture = b"let workspace = true;\n" * 512
    for path in (old, new, retained):
        (path / "assets").mkdir(parents=True)
        for filename in ("index.html", "sw.js", "manifest.webmanifest", "assets/index-Abcdef12.js"):
            (path / filename).write_bytes(fixture)
    (retained / "assets/lazy-OldA1234.js").write_bytes(fixture)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    site = f"""server {{
      listen 127.0.0.1:{port};
      server_name localhost;
      root {old}; # preserve this comment
      add_header X-Content-Type-Options nosniff always;
      location / {{ try_files $uri $uri/ /index.html; }}
      location /auth/v1/ {{ default_type application/json; return 200 '{{"test":"api"}}'; }}
      location /assets/ {{ expires -1; try_files $uri =404; }}
    }}
    """.encode()
    gzip_conf = (HERE / "nginx-frontend-policy.conf").read_bytes()
    stable = render(site, os.fsencode(old), os.fsencode(new), os.fsencode(retained), gzip_conf)
    # URL and response/security directives remain byte-identical.
    for line in site.splitlines():
        if b"return 200" in line or b"add_header" in line:
            assert line in stable
    for invalid in (site + site, site.replace(b"location /assets/", b"location ~ .*")):
        try:
            render(invalid, os.fsencode(old), os.fsencode(new), os.fsencode(retained), gzip_conf)
        except RuntimeError as e:
            assert str(e) == "UNREVIEWED_NGINX_LAYOUT"
        else:
            raise AssertionError("Ambiguous production config was accepted")

    paths = {part: root / part for part in ("body", "proxy", "fastcgi", "uwsgi", "scgi")}
    for path in paths.values():
        path.mkdir()
    config = root / "nginx.conf"
    def full(site_data):
        temp = [f"{'client_body' if typ == 'body' else typ}_temp_path {p};" for typ, p in paths.items()]
        return (f"pid {root}/nginx.pid;\nerror_log {root}/nginx.log;\nevents {{}}\n"
                "http { access_log off; types { application/javascript js; text/html html; "
                "application/manifest+json webmanifest; }\n" + "\n".join(temp)).encode() + b"\n" + site_data + b"}\n"
    config.write_bytes(full(site))
    argv = [nginx, "-p", str(root), "-c", str(config)]
    child = subprocess.Popen([*argv, "-g", "daemon off;"], stderr=subprocess.DEVNULL)

    def request(path):
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
        try:
            conn.request("GET", path, headers={"Accept-Encoding": "gzip"})
            response = conn.getresponse()
            return response.status, dict((k.lower(), v) for k, v in response.getheaders()), response.read()
        finally:
            conn.close()

    class Driver:
        def current(self):
            raw = config.read_bytes()
            return next((side for side, content in (("baseline", site), ("candidate", stable))
                         if raw == full(content)), "unknown")
        def apply(self, side):
            life.atomic(config, full(site if side == "baseline" else stable))
            subprocess.run([*argv, "-t"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            os.kill(child.pid, signal.SIGHUP)
            life.poll(lambda: (request("/assets/lazy-OldA1234.js")[0] == 200) == (side == "candidate"),
                      "OLD_WORKER_DRAIN", timeout=8)
        def verify(self, side):
            assert self.current() == side
            status, hdrs, content = request("/assets/index-Abcdef12.js")
            assert status == 200 and hdrs["x-content-type-options"] == "nosniff"
            assert request("/auth/v1/settings")[2] == b'{"test":"api"}'
            if side == "candidate":
                assert gzip.decompress(content) == fixture and hdrs["vary"] == "Accept-Encoding"
                assert hdrs["cache-control"] == "max-age=31536000"
                assert request("/sw.js")[1]["cache-control"] == "no-cache"
                assert request("/manifest.webmanifest")[1]["cache-control"] == "no-cache"
                assert request("/assets/lazy-OldA1234.js")[0] == 200
            else:
                assert content == fixture and request("/assets/lazy-OldA1234.js")[0] == 404

    receipt = hashlib.sha256(stable).hexdigest()
    try:
        life.poll(lambda: request("/")[0] == 200, "NGINX_FIXTURE", timeout=8)
        txn = life.Transaction(root / "automatic.json", receipt, Driver())
        def error(boundary):
            if boundary == "after-switch":
                raise RuntimeError("injected")
        try:
            txn.activate(error)
        except RuntimeError as exc:
            assert str(exc) == "injected"
        assert txn.state() == "RECOVERED_BASELINE"
        second = life.Transaction(root / "interrupted.json", receipt, Driver())
        pid = os.fork()
        if pid == 0:
            second.activate(lambda checkpoint: os.kill(os.getpid(), signal.SIGKILL)
                            if checkpoint == "after-switch" else None)
            os._exit(99)
        _, state = os.waitpid(pid, 0)
        assert os.WIFSIGNALED(state) and os.WTERMSIG(state) == signal.SIGKILL
        assert second.state() == "SWITCHING"
        second.recover()
        assert second.state() == "RECOVERED_BASELINE"
        third = life.Transaction(root / "success.json", receipt, Driver())
        third.activate()
        assert third.state() == "ACTIVATED"
        third.rollback()
        assert third.state() == "RECOVERED_BASELINE"
        print("PASS: stable Nginx adoption, security/cache boundaries, forced interruption and rollback")
    finally:
        child.terminate()
        child.wait(timeout=10)
