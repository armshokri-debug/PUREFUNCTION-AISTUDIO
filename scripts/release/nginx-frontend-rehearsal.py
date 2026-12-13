#!/usr/bin/env python3
"""Validate scoped compression, cache and header inheritance on private Nginx."""
import gzip
import http.client
import os
from pathlib import Path
import pwd
import shutil
import socket
import subprocess
import tempfile
import time

BODY = b"const frontendOnly = true;\n" * 256


def rehearsal_config(work, port):
    snippet = work / "frontend.conf"
    return f"""
pid {work}/nginx.pid;
error_log {work}/error.log;
events {{}}
http {{
  access_log off;
  client_body_temp_path {work}/body;
  proxy_temp_path {work}/proxy;
  fastcgi_temp_path {work}/fastcgi;
  uwsgi_temp_path {work}/uwsgi;
  scgi_temp_path {work}/scgi;
  types {{ application/javascript js; application/manifest+json webmanifest; text/html html; }}
  server {{
    listen 127.0.0.1:{port};
    root {work}/web;
    add_header X-Content-Type-Options nosniff always;
    location = /index.html {{ expires -1; include {snippet}; }}
    location = /sw.js {{ expires -1; include {snippet}; }}
    location = /manifest.webmanifest {{ expires -1; include {snippet}; }}
    location ~ "^/assets/[A-Za-z0-9_-]+-[A-Za-z0-9_-]{{8}}\\.(js|css)$" {{
      expires 365d;
      include {snippet};
    }}
    location /assets/ {{ expires -1; }}
    location /auth/ {{ default_type application/json; return 200 '{{"status":"ok"}}'; }}
    location / {{ try_files $uri /index.html; }}
  }}
}}
"""


def rehearse(snippet, nginx=None):
    nginx = nginx or shutil.which("nginx") or "/usr/sbin/nginx"
    with tempfile.TemporaryDirectory(prefix="pf-front-policy-", dir="/var/tmp") as tmp:
        outer = Path(tmp)
        outer.chmod(0o711)
        work = outer / "work"
        work.mkdir()
        (work / "web" / "assets").mkdir(parents=True)
        for folder in ("body", "proxy", "fastcgi", "uwsgi", "scgi"):
            (work / folder).mkdir()
        for path in ("index.html", "sw.js", "manifest.webmanifest", "assets/index-Abcd1234.js", "assets/legacy.js"):
            (work / "web" / path).write_bytes(BODY)
        (work / "frontend.conf").write_bytes(snippet.read_bytes())
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        config = work / "nginx.conf"
        config.write_text(rehearsal_config(work, port))
        identity = {}
        if os.geteuid() == 0:
            user = pwd.getpwnam("nobody")
            for path in (work, *work.rglob("*")):
                os.chown(path, user.pw_uid, user.pw_gid)
            identity = {"user": user.pw_uid, "group": user.pw_gid, "extra_groups": []}
        proc = subprocess.Popen([nginx, "-p", str(work), "-c", str(config), "-g", "daemon off;"],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **identity)
        try:
            for _ in range(100):
                if proc.poll() is not None:
                    raise RuntimeError("NGINX_POLICY_DAEMON")
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=0.1):
                        break
                except OSError:
                    time.sleep(0.02)
            def get(path):
                connection = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
                try:
                    connection.request("GET", path, headers={"Accept-Encoding": "gzip"})
                    response = connection.getresponse()
                    result = response.read()
                    headers = dict((k.lower(), v) for k, v in response.getheaders())
                    if response.status != 200 or headers.get("x-content-type-options") != "nosniff":
                        raise RuntimeError("NGINX_POLICY_STATUS_OR_SECURITY_HEADER")
                    return result, headers
                finally:
                    connection.close()
            asset, headers = get("/assets/index-Abcd1234.js")
            if (headers.get("content-encoding") != "gzip" or "Accept-Encoding" not in headers.get("vary", "")
                    or headers.get("cache-control") != "max-age=31536000" or gzip.decompress(asset) != BODY):
                raise RuntimeError("NGINX_POLICY_HASHED_ASSET")
            for path in ("/", "/sw.js", "/manifest.webmanifest", "/assets/legacy.js"):
                _, headers = get(path)
                if headers.get("cache-control") != "no-cache":
                    raise RuntimeError("NGINX_POLICY_ENTRYPOINT_CACHE")
            if headers.get("content-encoding"):
                raise RuntimeError("NGINX_POLICY_UNHASHED_ASSET")
            _, headers = get("/manifest.webmanifest")
            if headers.get("content-type") != "application/manifest+json":
                raise RuntimeError("NGINX_POLICY_MANIFEST_MIME")
            _, headers = get("/auth/v1/check")
            if "cache-control" in headers or "content-encoding" in headers:
                raise RuntimeError("NGINX_POLICY_API_SCOPE")
            print("PASS: private Nginx static gzip and cache policy, security header inheritance, API exclusion")
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=10)


if __name__ == "__main__":
    rehearse(Path(__file__).with_name("nginx-frontend-policy.conf"), os.environ.get("PF_CHAIN_NGINX"))
