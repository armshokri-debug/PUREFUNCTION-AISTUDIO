"""Disposable, loopback-only TLS reverse-proxy integration; no production access."""
import http.client
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import ssl
import subprocess
import tempfile
import time

HERE = Path(__file__).resolve().parent
ORIGIN = "https://app.pure-function.com"

def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]

def request(port, method, path, body=None, headers=None, ctx=None):
    connection = (http.client.HTTPSConnection("127.0.0.1", port, context=ctx, timeout=5)
                  if ctx else http.client.HTTPConnection("127.0.0.1", port, timeout=5))
    try:
        connection.request(method, path, body, headers or {})
        r = connection.getresponse()
        return r.status, dict(r.getheaders()), r.read()
    finally:
        connection.close()

def require(ok, message):
    if not ok:
        raise RuntimeError(message)

def stop(process):
    if process and process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=8)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)

def main():
    nginx = shutil.which("nginx")
    require(nginx and shutil.which("node") and shutil.which("openssl"), "missing rehearsal prerequisites")
    with tempfile.TemporaryDirectory(prefix="pf-monitor-") as directory:
        root = Path(directory)
        cert, key = root / "cert.pem", root / "key.pem"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                        "-days", "1", "-subj", "/CN=127.0.0.1",
                        "-addext", "subjectAltName=IP:127.0.0.1",
                        "-keyout", str(key), "-out", str(cert)],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        tls_port, upstream = free_port(), free_port()
        require(tls_port != upstream, "port collision")
        fragment = (HERE / "nginx-monitor.conf.in").read_text()
        for name, value in {"LISTEN": f"127.0.0.1:{tls_port}", "HOST": "localhost",
                            "CERT": str(cert), "KEY": str(key), "UPSTREAM": str(upstream)}.items():
            fragment = fragment.replace("@" + name + "@", value)
        require("@" not in fragment, "unrendered placeholder")
        conf = root / "nginx.conf"
        conf.write_text("worker_processes 1;\npid " + str(root / "nginx.pid") +
                        ";\nerror_log " + str(root / "error.log") +
                        ";\nevents { worker_connections 128; }\nhttp {\n" +
                        "client_body_temp_path " + str(root / "body") + ";\n" +
                        "proxy_temp_path " + str(root / "proxy") + ";\n" +
                        fragment + "\n}\n")
        (root / "body").mkdir()
        (root / "proxy").mkdir()
        admin = secrets.token_hex(32)
        env = dict(os.environ, MONITOR_HOST="127.0.0.1", MONITOR_PORT=str(upstream),
                   MONITOR_ADMIN_TOKEN=admin, MONITOR_INGEST_TOKEN="", MONITOR_ALLOWED_ORIGINS=ORIGIN)
        receiver = proxy = None
        try:
            receiver = subprocess.Popen(["node", str(HERE.parent / "serve.mjs")], env=env,
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            for _ in range(80):
                try:
                    if request(upstream, "GET", "/healthz")[0] == 200:
                        break
                except OSError:
                    time.sleep(.1)
            else:
                raise RuntimeError("receiver readiness")
            command = [nginx, "-p", str(root) + "/", "-c", str(conf)]
            subprocess.run(command + ["-t"], check=True)
            proxy = subprocess.Popen(command + ["-g", "daemon off;"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            ctx = ssl.create_default_context(cafile=str(cert))
            for _ in range(80):
                try:
                    if request(tls_port, "GET", "/healthz", ctx=ctx)[0] == 404:
                        break
                except OSError:
                    time.sleep(.1)
            else:
                raise RuntimeError("proxy readiness")
            def public(method, path, body=None, headers=None):
                return request(tls_port, method, path, body, headers, ctx)
            def status(code, result, label):
                require(result[0] == code, label + " status " + str(result[0]))
            status(404, public("GET", "/admin/events", headers={"Authorization": "Bearer " + admin}), "public admin")
            for path in ("/admin/summary", "/admin/report"):
                status(404, public("GET", path, headers={"Authorization": "Bearer " + admin}), "public report")
            status(404, public("GET", "/healthz"), "public health")
            status(405, public("GET", "/events"), "public method")
            status(404, public("POST", "/events?x=1", "{}"), "query refused")
            hdr = {"Origin": ORIGIN, "Content-Type": "application/json"}
            pre = public("OPTIONS", "/events", headers={"Origin": ORIGIN, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type"})
            status(204, pre, "preflight")
            require({k.lower(): v for k, v in pre[1].items()}.get("access-control-allow-origin") == ORIGIN, "CORS exact origin")
            event = dict(release="abcdef1", build="cloud", role="coach", category="sync", code="42501",
                         kind="Error", count=1, total=1, firstSeen=1000, lastSeen=1001, online=True)
            payload = json.dumps({"version": 3, "events": [event]})
            status(403, public("POST", "/events", payload, dict(hdr, Origin="https://invalid.example")), "foreign origin")
            status(400, public("POST", "/events", json.dumps({"version": 3, "events": [dict(event, email="synthetic@example.invalid")]}), hdr), "extra field")
            status(413, public("POST", "/events", "x" * 70000, hdr), "body cap")
            status(204, public("POST", "/events", payload, hdr), "event receipt")
            status(401, request(upstream, "GET", "/admin/events"), "private admin authentication")
            snapshot = request(upstream, "GET", "/admin/events", headers={"Authorization": "Bearer " + admin})
            status(200, snapshot, "private admin receipt")
            data = json.loads(snapshot[2])
            require(data["events"] == [event] and data["counters"]["accepted"] == 1, "exact allowlisted event")
            require(b"synthetic@example.invalid" not in snapshot[2], "private field retained")
            for path in ("/admin/summary", "/admin/report"):
                status(401, request(upstream, "GET", path), "private report authentication")
            summary = request(upstream, "GET", "/admin/summary", headers={"Authorization": "Bearer " + admin})
            status(200, summary, "private summary")
            require(json.loads(summary[2])["retained"] == {"records": 1, "occurrences": 1}, "aggregate receipt")
            report = request(upstream, "GET", "/admin/report", headers={"Authorization": "Bearer " + admin})
            status(200, report, "private report")
            require(b"Monitoring report" in report[2] and b"synthetic@example.invalid" not in report[2], "safe static report")
            codes = [public("POST", "/events", payload, hdr)[0] for _ in range(30)]
            require(429 in codes and all(code in (204, 429) for code in codes), "proxy flood bound")
            print("PASS: isolated TLS proxy, exact CORS, closed admin/health, body cap, privacy, accepted event and rate limit")
        finally:
            stop(proxy)
            stop(receiver)

if __name__ == "__main__":
    main()
