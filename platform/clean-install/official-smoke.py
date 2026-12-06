"""Integration probe for two disposable projects on a CI runner, with synthetic fixtures only."""
import argparse
import json
from pathlib import Path
import time
from urllib.error import HTTPError, URLError
from urllib.request import build_opener, HTTPRedirectHandler, ProxyHandler, Request

from bootstrap import assert_ready, compose_command, ensure, parsed_env, run


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


HTTP = build_opener(ProxyHandler({}), NoRedirect())


def call(site, path, *, bearer=None, api_key=None, payload=None, mime=None):
    if payload is not None and not isinstance(payload, bytes):
        payload = json.dumps(payload).encode()
        mime = "application/json"
    req = Request(site["gateway"] + path, data=payload, headers={
        "apikey": api_key or site["anon"], "Authorization": "Bearer " + (bearer or site["anon"]),
        "Content-Type": mime or "application/json",
    })
    try:
        with HTTP.open(req, timeout=7) as reply:
            return reply.status, reply.read()
    except HTTPError as exc:
        return exc.code, exc.read(1024)
    except URLError:
        return 0, b""


def expect(response, allowed, label):
    ensure(response[0] in allowed, f"{label} returned HTTP {response[0]}")
    return response[1]


def ready(site):
    end = time.monotonic() + 40
    while time.monotonic() < end:
        if call(site, "/auth/v1/health")[0] == 200 and call(site, "/storage/v1/status")[0] == 200:
            return
        time.sleep(2)
    raise RuntimeError("fresh gateway did not expose healthy Auth and Storage services")


def load(root):
    receipt = assert_ready(root)
    env = parsed_env((root / ".env").read_text())
    return {**receipt, "anon": env["ANON_KEY"], "service": env["SERVICE_ROLE_KEY"]}


def credentials(site):
    email = "qa-" + site["project"] + "@example.com"
    password = "Synthetic-validation-only-42!"
    service = site["service"]
    expect(call(site, "/auth/v1/admin/users", api_key=service, bearer=service, payload={
        "email": email, "password": password, "email_confirm": True
    }), {200, 201}, "discardable Auth fixture")
    data = expect(call(site, "/auth/v1/token?grant_type=password", payload={
        "email": email, "password": password
    }), {200}, "private Auth password login")
    return json.loads(data)["access_token"]


def storage(site, data):
    service = site["service"]
    expect(call(site, "/storage/v1/bucket", api_key=service, bearer=service, payload={
        "id": "pf-smoke-private", "name": "pf-smoke-private", "public": False
    }), {200, 201}, "fresh private bucket")
    path = "/storage/v1/object/pf-smoke-private/synthetic.txt"
    expect(call(site, path, api_key=service, bearer=service, payload=data,
                mime="text/plain"), {200, 201}, "fresh private object upload")
    result = expect(call(site, "/storage/v1/object/authenticated/pf-smoke-private/synthetic.txt",
                         api_key=service, bearer=service), {200}, "fresh private object download")
    ensure(result == data, "fresh Storage bytes changed")
    ensure(call(site, path)[0] in {400, 401, 403, 404}, "unprivileged client read private Storage")


def no_legacy(root):
    statement = """SELECT (SELECT count(*) FROM auth.users)::text || '|' ||
      (SELECT count(*) FROM storage.objects)::text || '|' ||
      (SELECT to_regclass('public.clients') IS NULL)::text;"""
    result = run(compose_command(root) + ["exec", "-T", "db", "psql", "-XqAt", "-U",
                 "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", statement], cwd=root)
    ensure(result.strip() == "0|0|true", "fresh stack retained an account, object or application table")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("first", type=Path)
    parser.add_argument("second", type=Path)
    options = parser.parse_args()
    roots = [options.first.resolve(), options.second.resolve()]
    a, b = [load(root) for root in roots]
    ensure(all(a[key] != b[key] for key in ("project", "gateway", "anon", "service")), "private project identities overlap")
    for root, site in zip(roots, (a, b)):
        ready(site)
        no_legacy(root)
    print("PASS both official fresh stacks healthy and empty", flush=True)
    for site, other in ((a, b), (b, a)):
        token = credentials(site)
        expect(call(site, "/auth/v1/user", bearer=token), {200}, "same-project Auth token")
        expect(call(other, "/auth/v1/user", bearer=token), {401, 403}, "cross-project Auth isolation")
        storage(site, site["project"].encode())
    data = expect(call(a, "/storage/v1/object/authenticated/pf-smoke-private/synthetic.txt",
                       api_key=a["service"], bearer=a["service"]), {200}, "first project independent file")
    ensure(data == a["project"].encode(), "second project modified first project's file")
    print("PASS two independent official projects, Auth signing boundaries and private Storage byte round trip")


if __name__ == "__main__":
    main()
