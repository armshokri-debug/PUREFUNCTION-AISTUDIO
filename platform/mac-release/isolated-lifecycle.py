"""New orchestrator validation with real Docker on an isolated runner."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from contextlib import nullcontext
from unittest.mock import patch

from lifecycle import APP, APP_TREE, REPO, UPSTREAM, Release, private_run, require

os.umask(0o077)
repo = Path(sys.argv[1]).resolve()
payload = repo / "platform" / "mac-release"
sys.path.insert(0, str(repo / "platform" / "clean-install"))
import bootstrap

# The hosted runner is disposable. Docker owns these private test files and
# the unprivileged test process has no reason to remove them or change ownership.
with nullcontext(tempfile.mkdtemp(prefix="pf-release-ci-", dir=os.environ.get("RUNNER_TEMP"))) as directory:
    state = Path(directory)
    release = Release(state, payload)
    app = release.checkout("app-source", REPO, APP, APP, APP_TREE)
    vendor = release.checkout("upstream", "https://github.com/supabase/supabase.git",
                             "refs/tags/self-hosted/v0.8.6", UPSTREAM)
    # The simulated loss happens after Docker accepts stack startup and before journal commit.
    def interrupted(args, timeout=60, data=None, cwd=None, diagnostic=None, umask=-1):
        output = private_run(args, timeout, data, cwd, diagnostic, umask)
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
    except Exception:
        for report in sorted(state.glob("*-compose.log")):
            print(report.name, flush=True)
            print(report.read_text(errors="replace")[-12000:], flush=True)
        for _, target, _ in release.projects():
            if release.ownership(target):
                proc = subprocess.run(bootstrap.compose_command(target) + ["logs", "--no-color", "--tail", "12"],
                                      stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=35)
                report = proc.stdout.decode(errors="replace")
                for line in (target / ".env").read_text().splitlines():
                    key, _, value = line.partition("=")
                    if len(value) >= 8 and any(s in key for s in ("PASSWORD", "KEY", "SECRET", "TOKEN")):
                        report = report.replace(value, "<disposable-credential>")
                print(report[-12000:], flush=True)
        raise
    finally:
        release.rollback(bootstrap)
