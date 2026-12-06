"""Private acceptance against an empty official bundle with the reviewed app DDL."""
import argparse
import json
from pathlib import Path
import secrets
from uuid import UUID

from bootstrap import compose_command, ensure, run
from importlib.util import module_from_spec, spec_from_file_location

spec = spec_from_file_location("official_smoke", Path(__file__).with_name("official-smoke.py"))
smoke = module_from_spec(spec)
spec.loader.exec_module(smoke)


def rpc(site, name, payload, bearer=None, api_key=None):
    text = smoke.expect(smoke.call(site, "/rest/v1/rpc/" + name, payload=payload, bearer=bearer,
                                  api_key=api_key), {200, 201, 204}, name)
    return json.loads(text) if text else None


def account(site, email):
    password = "Synthetic-Acceptance-" + secrets.token_hex(18)
    body = smoke.expect(smoke.call(site, "/auth/v1/admin/users", api_key=site["service"],
      bearer=site["service"], payload={"email": email, "password": password, "email_confirm": True}),
      {200, 201}, "new synthetic identity")
    identity = str(UUID(json.loads(body)["id"]))
    token = smoke.expect(smoke.call(site, "/auth/v1/token?grant_type=password",
      payload={"email": email, "password": password}), {200}, "synthetic password login")
    return identity, json.loads(token)["access_token"]


def sql(root, body):
    return run(compose_command(root) + ["exec", "-T", "db", "psql", "-XqAt", "-U", "postgres",
                    "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", body], cwd=root)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("control", type=Path)
    parser.add_argument("tenant", type=Path)
    opt = parser.parse_args()
    control_root, tenant_root = opt.control.resolve(), opt.tenant.resolve()
    control, tenant = smoke.load(control_root), smoke.load(tenant_root)
    ensure(all(control[k] != tenant[k] for k in ("project", "gateway", "anon", "service")),
           "control and tenant credentials overlap")
    for root in (control_root, tenant_root):
        ensure(sql(root, "SELECT count(*) FROM auth.users;").strip() == "0",
               "integration requires a clean disposable database")
    operator, operator_token = account(control, "pf-operator@example.com")
    sql(control_root, f"INSERT INTO pf_platform.operators(user_id) VALUES ('{operator}');")
    owner_email = "pf-coach-owner@example.com"
    requested = {"p_slug": "pure-function", "p_name": "Pure Function", "p_owner_email": owner_email,
                 "p_accent": "#f5b800", "p_plan": "starter", "p_term_end": "2099-01-01T00:00:00Z"}
    tenant_id = str(UUID(rpc(control, "pf_platform_create", requested, operator_token)))
    ensure(rpc(control, "pf_platform_create", requested, operator_token) == tenant_id, "onboarding retry changed ID")
    desired = {"p_tenant": tenant_id, "p_revision": 1, "p_name": "Pure Function", "p_accent": "#f5b800",
               "p_owner_email": owner_email, "p_subscription": "trial", "p_term_end": "2099-01-01T00:00:00Z",
               "p_max_clients": 25, "p_max_coaches": 2}
    for _ in range(2):
        receipt = rpc(tenant, "pf_tenant_apply", desired, tenant["service"], tenant["service"])
        ensure(receipt["id"] == tenant_id and receipt["clients_used"] == 0 and receipt["coaches_used"] == 0,
               "tenant installation or replay invalid")
    rpc(control, "pf_platform_record_applied", {"p_id": tenant_id, "p_revision": 1,
        "p_clients": 0, "p_coaches": 0}, control["service"], control["service"])
    snapshot = rpc(control, "pf_platform_snapshot", {}, operator_token)
    ensure(any(row["id"] == tenant_id and row["provisioning"] == "applied" for row in snapshot["tenants"]),
           "central registry did not accept application receipt")
    brand = rpc(tenant, "pf_tenant_brand", {})
    ensure(brand["id"] == tenant_id and brand["name"] == "Pure Function",
           "tenant brand differs from the central deployment")
    user, owner_token = account(tenant, owner_email)
    ensure(sql(tenant_root, f"SELECT org_role FROM public.org_members WHERE user_id='{user}';").strip() == "owner",
           "approved Auth identity did not receive the owner membership")
    smoke.expect(smoke.call(control, "/auth/v1/user", bearer=owner_token), {401, 403},
                 "tenant user cannot cross into control")
    smoke.expect(smoke.call(tenant, "/auth/v1/user", bearer=operator_token), {401, 403},
                 "operator token cannot cross into the tenant")
    client = "pf-clean-synthetic-client"
    profile = {"id": client, "name": "Synthetic client", "email": "pf-client@example.com", "phaseNumber": 1}
    smoke.expect(smoke.call(tenant, "/rest/v1/clients", bearer=owner_token, payload={
        "id": client, "email": profile["email"], "data": profile,
    }), {200, 201, 204}, "old client creation through verified owner path")
    data = smoke.expect(smoke.call(tenant, "/rest/v1/clients?id=eq." + client, bearer=owner_token),
                        {200}, "verified client read")
    ensure(any(str(row.get("id")) == client for row in json.loads(data)), "owner cannot see its client")
    payload = b"synthetic exercise media"
    key = f"/storage/v1/object/exercise-videos/{user}/pf-clean/sample.webm"
    smoke.expect(smoke.call(tenant, key, bearer=owner_token, payload=payload, mime="video/webm"),
                 {200, 201}, "owner media write")
    read = f"/storage/v1/object/authenticated/exercise-videos/{user}/pf-clean/sample.webm"
    ensure(smoke.expect(smoke.call(tenant, read, bearer=owner_token), {200}, "owner media read") == payload,
           "tenant contents differ after round trip")
    print("PASS official private stacks, reviewed app database, central onboarding, coach role and private file round trip")


if __name__ == "__main__":
    main()
