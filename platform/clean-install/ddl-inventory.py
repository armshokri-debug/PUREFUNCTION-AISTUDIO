"""Summarize the known failing DDL line without exposing source SQL."""
from pathlib import Path
import re
import sys
import tempfile

from application import BASE_ROLES, CREATE_BASE_SCHEMA, FRESH, NO_DATA, checked, ensure

archive = Path(sys.argv[1])
number = int(sys.argv[2])
toc = checked(["pg_restore", "--list", str(archive)]).decode()
ensure(not NO_DATA.search(toc), "unexpected data in app-only definition archive")
with tempfile.TemporaryDirectory(prefix="pf-ddl-inventory-") as private:
    listing = Path(private) / "restore.list"
    listing.write_text("\n".join(line for line in toc.splitlines() if not CREATE_BASE_SCHEMA.match(line)) + "\n")
    ddl = checked(["pg_restore", "--schema-only", "--schema=public", "--schema=private", "--no-owner",
                   "--use-list", str(listing), "--file=-", str(archive)]).decode()
    final = ("\\set VERBOSITY verbose\n\\echo PF_CLEAN_PHASE fresh-guard\n" + FRESH +
             "\n\\echo PF_CLEAN_PHASE restore-app-structure\n" + BASE_ROLES + ddl).splitlines()
    ensure(1 <= number <= len(final), "line was outside the reviewed application export")
    headings = re.compile(r"^-- Name: .*?; Type: ([A-Z ]+); Schema: (public|private|-)\b")
    for pos, line in enumerate(final[max(0, number - 22):number + 2], start=max(1, number - 21)):
        match = headings.match(line)
        if match:
            print(f"DDL catalog block at line {pos}: {match[1]} in {match[2]}")
            continue
        lead = re.match(r"^(ALTER DEFAULT PRIVILEGES|ALTER ROLE|CREATE EVENT TRIGGER|CREATE TRIGGER|"
                        r"GRANT|REVOKE|ALTER TABLE|CREATE TABLE|CREATE POLICY|CREATE INDEX|COMMENT|SET|"
                        r"ALTER FUNCTION|CREATE FUNCTION|CREATE VIEW)\b", line)
        if lead:
            safe_roles = ("postgres", "supabase_admin", "authenticator", "anon", "authenticated",
                          "service_role", "supabase_storage_admin", "supabase_auth_admin")
            roles = sorted({role for role in safe_roles if re.search(r"\b" + role + r"\b", line)})
            print(f"DDL statement at line {pos}: {lead[1]}; reference roles: {', '.join(roles) or 'none'}")
        else:
            print(f"DDL line {pos}: statement continuation or comment")
