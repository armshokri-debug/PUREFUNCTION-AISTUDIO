"""Apply the existing organization contract with the real confirmed operator."""
from datetime import datetime, timezone
from uuid import UUID


FIELDS = ("revision", "name", "accent", "owner_email", "subscription",
          "term_end", "max_clients", "max_coaches")


def commission(work, smoke, sites, config, confirmed_operator):
    from lifecycle import require

    control, tenant = sites["control"], sites["tenant"]
    def rpc(site, name, args, token=None, key=None):
        body = smoke.expect(smoke.call(site, "/rest/v1/rpc/" + name, payload=args,
                                       bearer=token, api_key=key), {200, 201, 204}, name)
        return smoke.json.loads(body) if body else None

    token = confirmed_operator
    status, private_user = smoke.call(control, "/auth/v1/user", bearer=token)
    user = smoke.json.loads(private_user) if status == 200 else {}
    require(user.get("email_confirmed_at") and user.get("email") == config["operatorEmail"],
            "a confirmed email session for the authorized platform operator is required")
    snapshot = rpc(control, "pf_platform_snapshot", {}, token)
    slug = config["slug"]
    rows = snapshot["tenants"]
    require(all(row["slug"] == slug for row in rows), "control plane already has a different organization")
    registered = next((row for row in rows if row["slug"] == slug), None)
    brand = rpc(tenant, "pf_tenant_brand", {})
    require(brand is None or registered and brand["id"] == registered["id"], "target has a different binding")
    if registered is None:
        term = datetime.fromisoformat(config["termEnd"])
        require(term.tzinfo and term > datetime.now(timezone.utc), "operator must supply a future trial end")
        identity = rpc(control, "pf_platform_create",
                       {"p_slug": slug, "p_name": config["name"], "p_owner_email": config["ownerEmail"],
                        "p_accent": config["accent"], "p_plan": config["plan"], "p_term_end": term.isoformat()},
                       token)
    else:
        identity = registered["id"]
    identity = str(UUID(identity))
    control_worker, tenant_worker = control["service"], tenant["service"]
    desired = rpc(control, "pf_platform_desired", {"p_slug": slug}, control_worker, control_worker)
    require(desired["id"] == identity and
            (desired["name"], desired["accent"], desired["owner_email"], desired["plan"]) ==
            (config["name"], config["accent"], config["ownerEmail"], config["plan"]),
            "registered organization differs from operator intent")
    receipt = rpc(tenant, "pf_tenant_apply", {"p_tenant": identity, **{"p_" + f: desired[f] for f in FIELDS}},
                  tenant_worker, tenant_worker)
    require(receipt["id"] == identity and receipt["revision"] == desired["revision"],
            "applied revision does not match desired state")
    rpc(control, "pf_platform_record_applied", {"p_id": identity, "p_revision": receipt["revision"],
        "p_clients": receipt["clients_used"], "p_coaches": receipt["coaches_used"]},
        control_worker, control_worker)
    brand = rpc(tenant, "pf_tenant_brand", {})
    require(brand["id"] == identity and brand["name"] == desired["name"] and brand["accent"] == desired["accent"],
            "private tenant brand does not match the central registry")
    work.complete("organization", id=identity, revision=receipt["revision"])
    return identity
