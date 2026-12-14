#!/usr/bin/env python3
"""Write the standalone Mac runner reproducibly from reviewed operator sources."""
import argparse
import base64
import hashlib
import io
from pathlib import Path
import zipfile

HERE = Path(__file__).resolve().parent
NAMES = ("contabo-baseline.py", "contabo-chain-install.py", "contabo-chain-operator.py",
         "contabo-chain-policy.py", "contabo-cutover.py", "contabo-prepare.py",
         "contabo-stable-nginx.py", "frontend-lifecycle.py", "nginx-frontend-policy.conf",
         "nginx-frontend-rehearsal.py", "release-chain.py", "verified/contabo-collaboration-v5.sh")

parser = argparse.ArgumentParser()
parser.add_argument("destination", type=Path)
args = parser.parse_args()
bundle = io.BytesIO()
sums = []
with zipfile.ZipFile(bundle, "w") as archive:
    for name in sorted(NAMES):
        raw = (HERE / name).read_bytes()
        archive.writestr(zipfile.ZipInfo(name), raw, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
        sums.append(hashlib.sha256(raw).hexdigest() + "  " + name + "\n")
    archive.writestr(zipfile.ZipInfo("SHA256SUMS"), "".join(sums))
raw = bundle.getvalue()
footer = """if __name__ == "__main__":
    try:
        main(BUNDLE, BUNDLE_SHA)
    except (RuntimeError, OSError, subprocess.SubprocessError, ValueError, KeyboardInterrupt) as exc:
        msg = str(exc)
        print("HOLD: " + (msg if re.fullmatch(r"[A-Z0-9_]{1,100}", msg) else "RELEASE_OPERATION_FAILED"),
              file=sys.stderr)
        raise SystemExit(1)
"""
# The Python body starts after the shell launcher. exec keeps the real terminal
# on stdin for the encrypted local key and the remote sudo session.
launcher = """#!/bin/bash
set -eu
exec python3 -I -c 'import sys; p=sys.argv.pop(1); del sys.argv[0]; data=open(p,"rb").read().split(b"\\n# PYTHON_PAYLOAD\\n",1)[1]; exec(compile(data,p,"exec"))' "$0" "$@"
# PYTHON_PAYLOAD
"""
# argparse expects argv[0] as the program name, so replace -c with the file.
launcher = launcher.replace("del sys.argv[0]", "sys.argv[0]=p")
args.destination.write_text(launcher + (HERE / "contabo-mac-release.py").read_text() +
                            "\nBUNDLE = " + repr(base64.b64encode(raw).decode()) +
                            "\nBUNDLE_SHA = " + repr(hashlib.sha256(raw).hexdigest()) + "\n\n" + footer)
args.destination.chmod(0o755)
