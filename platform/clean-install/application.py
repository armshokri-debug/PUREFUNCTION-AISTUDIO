"""Install reviewed application definitions into a freshly provisioned project."""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import subprocess as sp
import tempfile

from bootstrap import APPLICATION, assert_ready, compose_command, ensure

NO_DATA = re.compile(r"^\d+;.*\s(?:TABLE DATA|MATERIALIZED VIEW DATA|SEQUENCE SET|BLOB|BLOBS|LARGE OBJECT)(?:\s|$)", re.M)
VENDOR_DEFAULT_ACL = re.compile(
    r"^\d+;\s+\d+\s+\d+\s+DEFAULT ACL\s+(?:public|private)\s+.*\s+supabase_admin\s*$"
)
CREATE_BASE_SCHEMA = re.compile(r"^\d+;\s+\d+\s+\d+\s+SCHEMA\s+-\s+(?:public|private)\s+")
ROOT = Path(__file__).resolve().parents[2]

FRESH = """
DO $guard$
BEGIN
 IF to_regclass('public.clients') IS NOT NULL OR to_regclass('public.organizations') IS NOT NULL
 OR to_regclass('pf_platform.tenants') IS NOT NULL OR to_regclass('private.settings') IS NOT NULL
 OR EXISTS(SELECT FROM auth.users) OR EXISTS(SELECT FROM storage.objects)
 THEN RAISE EXCEPTION 'expected the fresh official project'; END IF;
END $guard$;
"""
BASE_ROLES = """
CREATE SCHEMA IF NOT EXISTS private;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
 REVOKE ALL ON TABLES FROM anon, authenticated;
"""
BUCKETS = """
INSERT INTO storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
VALUES
 ('client-videos','client-videos',false,52428800,ARRAY['video/mp4','video/quicktime','video/webm','video/x-m4v']),
 ('exercise-videos','exercise-videos',false,52428800,ARRAY['video/mp4','video/quicktime','video/webm','video/x-m4v']),
 ('inbody-printouts','inbody-printouts',false,10485760,ARRAY['image/jpeg','image/png','image/webp','application/pdf']),
 ('message-media','message-media',false,52428800,NULL);
"""
ASSERT = """
DO $guard$
BEGIN
 IF EXISTS(SELECT FROM auth.users) OR EXISTS(SELECT FROM storage.objects)
 OR EXISTS(SELECT FROM public.clients) OR EXISTS(SELECT FROM public.workouts)
 OR (SELECT count(*) FROM storage.buckets WHERE NOT public AND id IN
   ('client-videos','exercise-videos','inbody-printouts','message-media'))<>4
 OR (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgenabled IN ('O','A') AND tgname IN
    ('on_auth_user_created','clients_live','workouts_live','coach_messages_live','referrals_live'))<>5
 THEN RAISE EXCEPTION 'fresh application scope did not pass'; END IF;
END $guard$;
"""


def checked(args, input_file=None, output_file=None):
    """Archive SQL and database stderr stay private in the validator."""
    env = {k: os.environ[k] for k in ("PATH", "HOME", "LANG", "TMPDIR") if k in os.environ}
    if args[0] == "docker":
        env["DOCKER_HOST"] = "unix:///var/run/docker.sock"
    result = sp.run(args, stdin=input_file if input_file else sp.DEVNULL,
                    stdout=output_file if output_file else sp.PIPE,
                    stderr=sp.PIPE, check=False, timeout=100, env=env)
    if result.returncode:
        # SQLSTATE makes these failures actionable without printing production DDL.
        stderr = result.stderr.decode(errors="replace")
        codes = re.findall(r"(?:ERROR|FATAL):\s+([0-9A-Z]{5}):", stderr)
        sql_lines = re.findall(r"^psql:<stdin>:(\d+):", stderr, re.M)
        phase = re.findall(rb"^PF_CLEAN_PHASE ([a-z-]+)$", result.stdout or b"", re.M)
        command_failure = re.search(r"invalid command (\\[a-z_]+)", stderr)
        metacommand = re.search(r"^psql:<stdin>:\d+: (.*)$", stderr, re.M)
        safe_messages = ("backslash commands are restricted", "could not connect to server",
                         "syntax error", "does not exist", "already exists", "permission denied",
                         "expected the fresh official project", "Phase 1 baseline drifted",
                         "fresh application scope did not pass", "already in transaction")
        kinds = [hint for hint in safe_messages if hint.lower() in stderr.lower()]
        # No DDL, identifiers from source, credentials, or query fragments in public logs.
        details = [f"phase={phase[-1].decode()}" if phase else "",
                   f"SQLSTATE={codes[-1]}" if codes else "",
                   f"input-line={sql_lines[-1]}" if sql_lines else "",
                   f"command={command_failure[1]}" if command_failure else "",
                   f"class={', '.join(kinds)}" if kinds else "",
                   f"driver-line={'present' if metacommand else 'absent'}"]
        raise RuntimeError(f"{Path(args[0]).name} exited {result.returncode} " +
                           " ".join(item for item in details if item))
    return result.stdout


def transaction_body(content):
    lines = content.splitlines()
    markers = [i for i, line in enumerate(lines) if line.strip() in {"BEGIN;", "COMMIT;"}]
    ensure(len(markers) == 2 and lines[markers[0]].strip() == "BEGIN;" and
           lines[markers[1]].strip() == "COMMIT;", "unexpected transaction boundaries")
    return "\n".join(line for i, line in enumerate(lines) if i not in markers)


def filtered_toc(toc):
    ensure(not NO_DATA.search(toc), "schema archive contains data")
    # Vendor-role defaults belong to the initialized destination, while all
    # app object grants (and app-owner defaults) are retained from this archive.
    return "\n".join(line for line in toc.splitlines()
                     if not (CREATE_BASE_SCHEMA.match(line) or VENDOR_DEFAULT_ACL.match(line))) + "\n"


def approved_baseline(manifest):
    receipt = json.loads(manifest.read_text())
    ensure(receipt["candidate"] == APPLICATION and receipt["scope"] == ["public", "private"] and
           receipt["containsData"] is False, "application schema receipt is not approved for this candidate")
    filename = receipt["file"]
    ensure(re.fullmatch(r"[a-z0-9_-]+\.dump", filename), "unsafe application schema file name")
    path = manifest.parent / filename
    ensure(path.is_file() and not path.is_symlink() and path.stat().st_size <= 100 * 1024**2,
           "application schema archive is unavailable")
    digest = sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(chunk)
    ensure(digest.hexdigest() == receipt["sha256"], "schema archive digest differs from approved receipt")
    return path


def application_sql(path):
    return (ROOT / path).read_text()


def reviewed_storage_policies():
    source = application_sql("supabase/qa/migrations/20261122_storage_object_rls.sql")
    details = application_sql("supabase/migrations/20261123120000_exercise_video_owner_isolation.sql")
    base = [line for line in source.splitlines() if line.startswith("CREATE POLICY ") and " ON storage.objects " in line]
    ensure(len(base) == 14, "Storage application policy inventory differs")
    final_storage = details.split('-- New uploads must use', 1)[1]
    final_storage = final_storage[final_storage.index("DROP POLICY"):]
    ensure(final_storage.count("CREATE POLICY") == 3, "Storage ownership policy inventory differs")
    return "\n".join(base) + "\n" + final_storage


def install(target, plane, baseline, pg_restore):
    assert_ready(target)
    apply_command = compose_command(target) + [
        "exec", "-T", "db", "psql", "-Xq", "-U", "supabase_admin" if plane == "tenant" else "postgres",
        "-d", "postgres",
        "-1", "-v", "ON_ERROR_STOP=1", "-f", "-",
    ]
    with tempfile.TemporaryDirectory(prefix="pf-app-ddl-") as private:
        work = Path(private)
        sqlfile = work / "transaction.sql"
        with sqlfile.open("wb") as out:
            out.write(("\\set VERBOSITY verbose\n\\echo PF_CLEAN_PHASE fresh-guard\n" + FRESH).encode())
            if plane == "control":
                out.write(transaction_body(application_sql("platform/sql/control-plane.sql")).encode())
            else:
                ensure(baseline, "reviewed app-only schema receipt required")
                archive = approved_baseline(baseline)
                toc = checked([pg_restore, "--list", str(archive)]).decode()
                listing = work / "restore.list"
                listing.write_text(filtered_toc(toc))
                out.write(("\n\\echo PF_CLEAN_PHASE restore-app-structure\nSET LOCAL ROLE postgres;\n" + BASE_ROLES).encode())
                # Render in a separate file. A child process writing to the buffered
                # transaction descriptor can overtake the guard and schema creation.
                render = work / "reviewed-app.sql"
                with render.open("wb") as target_sql:
                    checked([pg_restore, "--schema-only", "--schema=public", "--schema=private", "--no-owner",
                             "--use-list", str(listing), "--file=-", str(archive)], output_file=target_sql)
                with render.open("rb") as rendered:
                    shutil.copyfileobj(rendered, out)
                out.write(b"\n\\echo PF_CLEAN_PHASE app-authorization\n")
                clean = transaction_body(application_sql("platform/sql/clean-target.sql"))
                auth_hook = ("CREATE TRIGGER on_auth_user_created AFTER INSERT ON auth.users"
                             "\n  FOR EACH ROW EXECUTE FUNCTION private.on_auth_user_created();")
                ensure(clean.count(auth_hook) == 1, "reviewed app Auth hook changed")
                out.write(clean.replace(auth_hook, "RESET ROLE;\n" + auth_hook +
                                     "\nSET LOCAL ROLE postgres;", 1).encode() + b"\n")
                out.write(transaction_body(application_sql(
                    "supabase/proposals/coaching_intelligence_phase1.sql")).encode() + b"\n")
                realtime = transaction_body(application_sql(
                    "supabase/proposals/coaching_intelligence_phase1_realtime.sql"))
                start, stop = "GRANT USAGE ON SCHEMA realtime", "-- Signal each change"
                ensure(realtime.count(start) == 1 and realtime.count(stop) == 1,
                       "reviewed managed Realtime policy boundary changed")
                realtime = realtime.replace(start, "RESET ROLE;\n" + start, 1)
                realtime = realtime.replace(stop, "SET LOCAL ROLE postgres;\n" + stop, 1)
                out.write(realtime.encode() + b"\n")
                out.write(transaction_body(application_sql("platform/sql/tenant-plane.sql")).encode() + b"\n")
                out.write(("\n\\echo PF_CLEAN_PHASE storage-and-clean-assertions\nRESET ROLE;\n" +
                           BUCKETS + reviewed_storage_policies() + ASSERT).encode())
            out.write(b"\nNOTIFY pgrst, 'reload schema';\n")
        with sqlfile.open("rb") as source:
            checked(apply_command, input_file=source)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("project", type=Path)
    parser.add_argument("plane", choices=("control", "tenant"))
    parser.add_argument("--approved-schema", type=Path)
    parser.add_argument("--pg-restore", default="pg_restore")
    opt = parser.parse_args()
    install(opt.project.resolve(), opt.plane, opt.approved_schema, opt.pg_restore)
    print(f"PASS reviewed clean {opt.plane} definitions")


if __name__ == "__main__":
    main()
