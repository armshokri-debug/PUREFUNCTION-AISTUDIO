"""Fresh, private Supabase projects from the upstream self-hosted release.

This module never connects to a source database or reads a legacy Compose tree.
It deliberately stops at an official service baseline; application DDL has its
own audited installation boundary.
"""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess as sp
import tempfile
from urllib.parse import urlparse

UPSTREAM = "d65dacdb74d173f73839c98c09d74ddcc88a6502"
TAG = "self-hosted/v0.8.6"
APPLICATION = "d9dae99b83993c220d0f7b40c04d8596136c27c3"
IMAGES = {
    "studio": "supabase/studio:2026.11.30-sha-2135b29",
    "api-gw": "envoyproxy/envoy:v1.39.6",
    "auth": "supabase/gotrue:v2.199.0",
    "rest": "postgrest/postgrest:v14.18",
    "realtime": "supabase/realtime:v2.177.1",
    "storage": "supabase/storage-api:v1.98.7",
    "imgproxy": "ghcr.io/imgproxy/imgproxy:v4.0.25",
    "meta": "supabase/postgres-meta:v0.100.1",
    "functions": "supabase/edge-runtime:v1.79.2",
    "db": "supabase/postgres:17.6.1.136",
    "supavisor": "supabase/supavisor:2.10.2",
}
REQUIRED_KEYS = {
    "POSTGRES_PASSWORD", "DASHBOARD_PASSWORD", "JWT_SECRET", "ANON_KEY", "SERVICE_ROLE_KEY",
    "SECRET_KEY_BASE", "REALTIME_DB_ENC_KEY", "VAULT_ENC_KEY", "PG_META_CRYPTO_KEY",
    "S3_PROTOCOL_ACCESS_KEY_ID", "S3_PROTOCOL_ACCESS_KEY_SECRET",
    "LOGFLARE_PUBLIC_ACCESS_TOKEN", "LOGFLARE_PRIVATE_ACCESS_TOKEN", "MINIO_ROOT_PASSWORD",
}
LEGACY_AUTH_OPTIONS = {
    "SUPABASE_PUBLISHABLE_KEY", "SUPABASE_SECRET_KEY", "JWT_KEYS", "JWT_JWKS",
    "ANON_KEY_ASYMMETRIC", "SERVICE_ROLE_KEY_ASYMMETRIC",
}


class SetupError(Exception):
    pass


def ensure(ok, text):
    if not ok:
        raise SetupError(text)


def run(args, cwd=None, timeout=40):
    try:
        # Never inherit Compose configuration, tokens, service URLs or a Docker host.
        env = {k: os.environ[k] for k in ("PATH", "HOME", "LANG", "TMPDIR") if k in os.environ}
        if args[0] == "docker":
            env["DOCKER_HOST"] = "unix:///var/run/docker.sock"
        result = sp.run(args, cwd=cwd, stdin=sp.DEVNULL, capture_output=True, text=True,
                        timeout=timeout, env=env)
    except (OSError, sp.TimeoutExpired) as exc:
        raise SetupError(f"{args[0]} could not complete its bounded command") from exc
    # Compose errors can contain expanded credentials. Keep command output private.
    if result.returncode:
        raise SetupError(f"{args[0]} failed with status {result.returncode} ({args[1]})")
    return result.stdout


def project_name(name):
    ensure(re.fullmatch(r"pf-clean-[a-z][a-z0-9-]{0,20}", name), "invalid private project label")
    return name


def parsed_env(text):
    return dict(line.split("=", 1) for line in text.splitlines()
                if re.match(r"^[A-Z_][A-Z_0-9]*=", line))


def private_write(path, data):
    with path.open("x", encoding="utf-8") as file:
        file.write(data)
        file.flush()
        os.fsync(file.fileno())


def fs_path(path, root):
    return Path(path).resolve().is_relative_to(root)


def compose_command(root):
    return ["docker", "compose", "--project-directory", str(root), "--env-file", str(root / ".env"),
            "-p", root.name, "-f", str(root / "docker-compose.yml"), "-f", str(root / "compose.private.yml")]


def private_override(port, app=False):
    lines = ["services:"]
    for service in IMAGES:
        lines.extend([f"  {service}:", "    container_name: !reset null"])
        if service == "realtime":
            lines += ["    hostname: realtime-dev.supabase-realtime", "    networks:",
                      "      default:", "        aliases: [realtime-dev.supabase-realtime]"]
        if service == "api-gw":
            lines += [f'    ports: !override ["127.0.0.1:{port}:8000/tcp"]']
        if service == "supavisor":
            lines += ["    ports: !reset []"]
        if service == "functions" and app:
            lines += ["    environment:", f'      APP_URL: "http://127.0.0.1:{port}/"']
    return "\n".join(lines) + "\n"


def audit_compose(resolved, root, port):
    name = project_name(root.name)
    ensure(resolved.get("name") == name, "Compose resolved a different installation")
    services = resolved.get("services", {})
    ensure(set(services) == set(IMAGES), "upstream service topology differs from the release pin")
    for service, cfg in services.items():
        ensure(cfg.get("image") == IMAGES[service], f"upstream image pin changed for {service}")
        ensure(not any(cfg.get(k) for k in ("privileged", "network_mode", "pid", "ipc", "devices",
                                           "cap_add", "volumes_from", "external_links", "container_name")),
               f"unexpected container privilege in {service}")
        endpoints = cfg.get("ports") or []
        if service == "api-gw":
            ensure(len(endpoints) == 1 and endpoints[0]["target"] == 8000 and
                   endpoints[0]["host_ip"] == "127.0.0.1" and int(endpoints[0]["published"]) == port and
                   endpoints[0]["protocol"] == "tcp", "gateway port is not restricted to loopback")
        else:
            ensure(not endpoints, f"unexpected published port in {service}")
        if service == "realtime":
            ensure("realtime-dev.supabase-realtime" in cfg["networks"]["default"]["aliases"],
                   "Realtime requires its tenant host alias")
        for mount in cfg.get("volumes", []):
            if mount["type"] == "bind":
                ensure(fs_path(mount["source"], root) and Path(mount["source"]).resolve() != root,
                       f"bind mount escapes the new project in {service}")
            else:
                ensure(mount["type"] == "volume" and mount["source"] in resolved.get("volumes", {}),
                       f"unexpected mount in {service}")
    for kind in ("volumes", "networks"):
        for key, entry in resolved.get(kind, {}).items():
            ensure(not entry.get("external") and not entry.get("driver_opts") and
                   entry.get("name", f"{name}_{key}") == f"{name}_{key}", "external volume/network is forbidden")


def copy_functions(application, target):
    need = run(["git", "rev-parse", "HEAD"], cwd=application).strip()
    ensure(need == APPLICATION, "application checkout is not the verified release")
    work = application / "supabase" / "functions"
    ensure(not run(["git", "status", "--porcelain", "--untracked-files=all", "--", "supabase/functions"],
                   cwd=application).strip(), "Edge Function sources differ from the verified release")
    for item in work.iterdir():
        ensure(item.is_dir() and not item.is_symlink() and item.name != "main", "unknown functions directory")
        ensure(not any(child.is_symlink() for child in item.rglob("*")), "untrusted Edge Function symlink")
        shutil.copytree(item, target / item.name)


def build(root, vendor, port, app=None):
    project_name(root.name)
    ensure(1024 <= port <= 65535, "invalid private gateway port")
    ensure(not root.exists() and not root.is_symlink(), "private project directory already exists")
    source = vendor / "docker"
    ensure(run(["git", "rev-parse", "HEAD"], cwd=vendor).strip() == UPSTREAM,
           "upstream checkout is not the pinned commit")
    ensure(not run(["git", "status", "--porcelain", "--untracked-files=all", "--", "docker"],
                   cwd=vendor).strip(), "upstream Docker files are modified")
    root.mkdir(mode=0o700)
    try:
        # No files from the vendor's persisted database or Storage paths are copied,
        # including tracked placeholder files and any ignored data in the checkout.
        persisted = {source / "volumes/db/data", source / "volumes/storage"}

        def omit_data(folder, members):
            return {name for name in members if Path(folder) / name in persisted}

        shutil.copytree(source, root, dirs_exist_ok=True, ignore=omit_data)
        for data in (root / "volumes/db/data", root / "volumes/storage"):
            data.mkdir(mode=0o700, parents=True, exist_ok=False)
        private = f"http://127.0.0.1:{port}"
        values = parsed_env(run(["sh", "utils/generate-keys.sh"], cwd=root))
        ensure(REQUIRED_KEYS <= values.keys() and all(values[k] for k in REQUIRED_KEYS),
               "upstream secret generation did not return every required key")
        settings = parsed_env((root / ".env.example").read_text())
        settings.update(values)
        settings.update({key: "" for key in LEGACY_AUTH_OPTIONS})
        settings.update({
            "COMPOSE_FILE": "docker-compose.yml",
            "SUPABASE_PUBLIC_URL": private, "API_EXTERNAL_URL": private + "/auth/v1",
            "SITE_URL": private, "ADDITIONAL_REDIRECT_URLS": "",
            "DISABLE_SIGNUP": "true", "ENABLE_EMAIL_AUTOCONFIRM": "false",
            "ENABLE_ANONYMOUS_USERS": "false", "ENABLE_PHONE_SIGNUP": "false",
            "SMTP_HOST": "127.0.0.1", "SMTP_PORT": "2525", "SMTP_USER": "", "SMTP_PASS": "",
            "SMTP_ADMIN_EMAIL": "test@example.invalid", "SMTP_SENDER_NAME": "Pure Function",
            "STORAGE_TENANT_ID": root.name, "POOLER_TENANT_ID": root.name,
            "FUNCTIONS_VERIFY_JWT": "true",
        })
        private_write(root / ".env", "".join(f"{key}={value}\n" for key, value in settings.items()))
        if app:
            copy_functions(app, root / "volumes/functions")
        private_write(root / "compose.private.yml", private_override(port, bool(app)))
        audit_compose(json.loads(run(compose_command(root) + ["config", "--format", "json"], cwd=root)), root, port)
        private_write(root / "installation.json", json.dumps({
            "project": root.name, "upstream": UPSTREAM, "tag": TAG,
            "images": IMAGES, "gateway": private, "state": "prepared", "applicationEdgeSource": APPLICATION if app else None
        }, indent=2) + "\n")
        run(compose_command(root) + ["config", "--quiet"], cwd=root)
    except BaseException:
        # Preserve failed private preparation and never remove a pre-existing directory.
        private_write(root / "PREPARATION_INCOMPLETE", "No Docker services were started.\n")
        raise


def assert_ready(root):
    for name in (".env", "compose.private.yml", "installation.json"):
        path = root / name
        ensure(not path.is_symlink() and stat.S_ISREG(path.stat().st_mode) and not path.stat().st_mode & 0o077,
               "private installation file permissions changed")
    receipt = json.loads((root / "installation.json").read_text())
    ensure(receipt["project"] == root.name and receipt["upstream"] == UPSTREAM and
           not (root / "PREPARATION_INCOMPLETE").exists(), "private preparation receipt invalid")
    endpoint = urlparse(receipt["gateway"])
    ensure(endpoint.scheme == "http" and endpoint.hostname == "127.0.0.1", "gateway is not private")
    audit_compose(json.loads(run(compose_command(root) + ["config", "--format", "json"], cwd=root)),
                  root, endpoint.port)
    return receipt


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("project", type=Path)
    parser.add_argument("vendor", type=Path)
    parser.add_argument("port", type=int)
    parser.add_argument("--application", type=Path)
    args = parser.parse_args()
    build(args.project.resolve(), args.vendor.resolve(), args.port,
          args.application.resolve() if args.application else None)
    assert_ready(args.project.resolve())
    print(f"PASS pinned private definition for {args.project.name}")


if __name__ == "__main__":
    try:
        main()
    except (SetupError, ValueError, OSError, KeyError) as error:
        raise SystemExit(f"BLOCKED: {error}")
