"""Check signing interoperability with a throwaway encrypted owner key."""
import importlib.util
from pathlib import Path
import subprocess
import tempfile
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("mac_release", HERE / "contabo-mac-release.py")
mac = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mac)

with tempfile.TemporaryDirectory(prefix="pf-mac-signer-") as directory:
    root = Path(directory)
    mac.KEY_HOME = root / "key-home"
    mac.KEY = mac.KEY_HOME / "owner-ed25519.pem"
    binary = mac.openssl()
    dist, packet = root / "dist", root / "packet"
    dist.mkdir()
    packet.mkdir()
    (dist / "assets").mkdir()
    for name in ("index.html", "sw.js", "manifest.webmanifest", "assets/old-Ret12345.js"):
        (dist / name).write_bytes(b"fixture")
    with patch.object(mac.getpass, "getpass", return_value="temporary CI fixture only"):
        secret = mac.open_key(binary, create=True)
        assert mac.open_key(binary, create=False) == secret
    assert mac.KEY.read_bytes().startswith(b"-----BEGIN ENCRYPTED PRIVATE KEY-----\n")
    public = root / "signing.pub"
    mac.openssl_private(binary, secret, ["pkey", "-in", str(mac.KEY), "-pubout", "-out",
                                       str(public), "-passin"])
    release, sizes = mac.packet(packet, dist, "1" * 40, "2" * 64)
    assert len(sizes) == 1 and sum(sizes.values()) == 7
    mac.sign(binary, secret, packet / "manifest.json", packet / "manifest.sig")
    mac.approve(binary, secret, packet, "ACTIVATE " + release + " " + ("3" * 64))
    for message, signature in (("manifest.json", "manifest.sig"), ("approval.txt", "approval.sig")):
        subprocess.run([binary, "pkeyutl", "-rawin", "-verify", "-pubin", "-inkey", public, "-in",
                        packet / message, "-sigfile", packet / signature], check=True)
    wrong = subprocess.run([binary, "pkey", "-in", mac.KEY, "-passin", "pass:wrong"],
                           capture_output=True)
    assert wrong.returncode
    print("PASS: encrypted Ed25519 key, exact detached signatures and object deduplication")
