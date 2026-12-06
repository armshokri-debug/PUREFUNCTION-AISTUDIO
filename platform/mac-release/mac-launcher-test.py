"""Pack, verify and stage synthetic payload without transmitting data or using sudo."""
from hashlib import sha256
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import host
import start


class LaunchTest(unittest.TestCase):
    def test_build_and_stage_are_idempotent(self):
        with tempfile.TemporaryDirectory() as name:
            folder = Path(name)
            with patch.object(host, "BASE", folder):
                for member in start.FILES:
                    (folder / member).write_bytes(member.encode())
                first, second = folder / "first.zip", folder / "second.zip"
                digest = start.pack(folder, first)
                self.assertEqual(digest, start.pack(folder, second))
                with patch("host.re.fullmatch", return_value=True):
                    result = host.stage(first, digest)
                    self.assertEqual(result, host.stage(second, digest))
                    with self.assertRaises(RuntimeError):
                        host.stage(first, "f" * 64)
                self.assertEqual((result / "lifecycle.py").read_bytes(), b"lifecycle.py")

    def test_verify_preserved_macos_archive_without_importing(self):
        with tempfile.TemporaryDirectory() as name:
            folder = Path(name)
            rows = []
            for item in start.OLD_FILES:
                content = item.encode()
                (folder / item).write_bytes(content)
                rows.append(f"{sha256(content).hexdigest()}  {item}")
            (folder / "SHA256SUMS").write_text("\n".join(rows))
            start.verified_archive(folder)
            (folder / "storage.tar.age").write_bytes(b"corrupted")
            with self.assertRaises(RuntimeError):
                start.verified_archive(folder)


if __name__ == "__main__":
    unittest.main()
