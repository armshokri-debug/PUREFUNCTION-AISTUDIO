"""New orchestrator validation with real Docker on an isolated runner."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from unittest.mock import patch

from lifecycle import APP, APP_TREE, REPO, UPSTREAM, Release, private_run, require

os.umask(0o077)
repo = Path(sys.argv[1]).resolve()
payload = repo / "platform" / "mac-release"
sys.path.insert(0, str(repo / "platform" / "clean-install"))
import bootstrap

with tempfile.TemporaryDirectory(prefix="pf-release-ci-") as directory:
    state = Path(directory)
    release = Release(state, payload)
    app = release.checkout("app-source", REPO, APP, APP, APP_TREE)
    vendor = release.checkout("upstream", "https://github.com/supabase/supabase.git",
                             "refs/tags/self-hosted/v0.8.6", UPSTREAM)
    # The simulated loss happens after Docker accepts stack startup and before journal commit.
    def interrupted(args, timeout=60, data=None):
        output = private_run(args, timeout, data)
        if "up" in args and "pf-clean-control" in args:
            raise TimeoutError("simulated loss after first start")
        return output

    try:
        with patch("lifecycle.private_run", side_effect=interrupted):
            try:
                release.prepare(bootstrap, vendor, app)
            except TimeoutError:
                pass
            else:
                raise RuntimeError("interruption hook did not fire")
        release = Release(state, payload)
        require(release.state.get("control-images") and "projects" not in release.state,
                "interrupted run did not preserve its precise checkpoint")
        release.prepare(bootstrap, vendor, app)
        ids = {}
        for _, target, _ in release.projects():
            ids[target] = bootstrap.run(bootstrap.compose_command(target) + ["ps", "-aq"])
            require(ids[target].strip(), "isolated project has no containers")
        control = state / "pf-clean-control"
        command = bootstrap.compose_command(control)
        before = release.sql(bootstrap, control, "SELECT system_identifier FROM pg_control_system();")
        release.rollback(bootstrap)
        for target, original in ids.items():
            current = bootstrap.compose_command(target)
            require(not bootstrap.run(current + ["ps", "-q"]).strip(), "rollback did not stop its project")
            require(bootstrap.run(current + ["ps", "-aq"]) == original, "rollback removed containers")
        release.prepare(bootstrap, vendor, app)
        require(release.sql(bootstrap, control, "SELECT system_identifier FROM pg_control_system();") == before,
                "rollback changed the actual initialized database")
        print("PASS real scoped Docker interruption, replay and rollback with preserved database", flush=True)

        dump = state / "schema.dump"
        dump.write_bytes(subprocess.check_output(command + ["exec", "-T", "db",
                                                         "pg_dump", "-U", "postgres", "-Fc",
                                                         "--schema-only", "--schema=public", "postgres"]))
        subprocess.run(["python3", str(payload / "pg-restore"), "--list", str(dump)], check=True,
                       stdout=subprocess.DEVNULL, timeout=95)
        print("PASS version-matched isolated PostgreSQL CLI dependency", flush=True)
    finally:
        release.rollback(bootstrap)
