"""New execution safeguards, independent of the prior Supabase acceptance."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import lifecycle

class Bootstrap:
    def __init__(self):
        self.renders = []
        self.ready = []
    def build(self, root, vendor, port, app):
        self.renders.append(root)
        root.mkdir()
        (root / "installation.json").touch()
    def assert_ready(self, root):
        self.ready.append(root)
    def compose_command(self, root):
        return ["docker", str(root)]

class LifecycleTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.base = Path(self.directory.name)
        roles = self.base / "docker/volumes/db/roles.sql"
        roles.parent.mkdir(parents=True)
        roles.write_text("test only")
        roles.chmod(0o644)
        self.boot = Bootstrap()
        self.calls = []
    def tearDown(self):
        self.directory.cleanup()
    def command(self, args, timeout=60, data=None, cwd=None, diagnostic=None):
        self.calls.append(args)
        return ""
    def test_interruption_after_pull_preserves_first_project_and_resumes(self):
        def interrupted(args, timeout=60, cwd=None, diagnostic=None):
            self.command(args)
            if "up" in args and cwd.name.endswith("tenant"):
                raise lifecycle.Blocked("test interruption")
            return ""
        first = lifecycle.Release(self.base, self.base)
        with patch.object(lifecycle, "private_run", side_effect=interrupted), patch.object(first,"ownership",return_value=False):
            with self.assertRaises(lifecycle.Blocked):
                first.prepare(self.boot, self.base, self.base)
        second = lifecycle.Release(self.base, self.base)
        self.calls.clear()
        with patch.object(lifecycle, "private_run", side_effect=self.command), patch.object(second,"ownership",return_value=True):
            second.prepare(self.boot, self.base, self.base)
        self.assertEqual(len(self.boot.renders), 2)
        self.assertEqual([cmd[8] for cmd in self.calls], ["up", "up"])
        self.assertIn("projects", json.loads(second.record.read_text()))
    def test_rollback_stops_only_owned_projects_and_preserves_receipts(self):
        release = lifecycle.Release(self.base, self.base)
        release.complete("projects")
        with patch.object(lifecycle, "private_run", side_effect=self.command), patch.object(release,"ownership",side_effect=[False, True]):
            release.rollback(self.boot)
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0][1:5], [str(self.base / "pf-clean-tenant"), "stop","--timeout","25"])
        self.assertIn("projects", json.loads(release.record.read_text()))
    def test_unrelated_project_name_is_rejected(self):
        release = lifecycle.Release(self.base, self.base)
        with patch.object(lifecycle,"private_run",side_effect=["abcdef\n","/other/project\n"]):
            with self.assertRaises(lifecycle.Blocked):
                release.ownership(self.base / "pf-clean-tenant")
    def test_modified_schema_stops_before_age(self):
        (self.base / "schema.tar.age").write_bytes(b"modified")
        release = lifecycle.Release(self.base, self.base)
        with patch.object(lifecycle,"private_run") as call:
            with self.assertRaises(lifecycle.Blocked):
                release.decrypt(self.base)
        call.assert_not_called()

if __name__ == "__main__":
    unittest.main()
