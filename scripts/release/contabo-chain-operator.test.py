#!/usr/bin/env python3
"""Disposable systemd crash recovery and operator guard coverage."""
import importlib.util
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import types

HERE = Path(__file__).resolve().parent


def module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


adapter = module("test_policy", HERE / "contabo-chain-policy.py")
driver = types.SimpleNamespace(worker=types.SimpleNamespace(check_scratch_absent=lambda: None),
                               current_variant=lambda: "candidate", verify=lambda side: None)
tx = types.SimpleNamespace(driver=driver, state=lambda: "ACTIVATED")
assert adapter.exact_checkpoint(tx) is driver
for state, variant in (("PREPARED", "candidate"), ("ACTIVATED", "original")):
    tx.state = lambda: state
    driver.current_variant = lambda: variant
    try:
        adapter.exact_checkpoint(tx)
    except RuntimeError as exc:
        assert str(exc) == "LEGACY_CHECKPOINT_NOT_ACTIVE"
    else:
        raise AssertionError("Invalid predecessor accepted")

operator = module("test_operator", HERE / "contabo-chain-operator.py")
chain = operator.load_chain()
# Fallback fixture for an unprivileged validation runner. The subsequent
# subprocess-based systemd test uses the actual root-owned operator guard.
if os.geteuid() != 0:
    def own_fixture(path, directory=False):
        assert path.lstat().st_uid == os.geteuid() and not path.is_symlink()
    operator.protected = own_fixture
with tempfile.TemporaryDirectory(prefix="pf-owner-sign-") as tmp:
    root = Path(tmp)
    one, two, prv = (root / name for name in ("public-one", "public-two", "private"))
    for public in (one, two):
        subprocess.run(["openssl", "genpkey", "-algorithm", "Ed25519", "-out", prv], check=True)
        subprocess.run(["openssl", "pkey", "-in", prv, "-pubout", "-out", public], check=True)
    fingerprint = operator.public_fingerprint(one.read_bytes())
    for source, approval, error in ((one, "wrong", "ENROLLMENT_APPROVAL"),
                                    (prv, "ENROLL " + fingerprint, "PUBLIC_KEY_PEM_REQUIRED")):
        try:
            operator.enroll(chain, root, source, approval)
        except RuntimeError as exc:
            assert str(exc) == error
        else:
            raise AssertionError("Invalid enrollment accepted")
    operator.enroll(chain, root, one, "ENROLL " + fingerprint)
    operator.enroll(chain, root, one, "ENROLL " + fingerprint)
    try:
        operator.enroll(chain, root, two, "ENROLL " + operator.public_fingerprint(two.read_bytes()))
    except RuntimeError as exc:
        assert str(exc) == "KEY_ROTATION_REFUSED"
    else:
        raise AssertionError("Silent rotation accepted")

if os.environ.get("PF_CHAIN_SYSTEMD") != "1":
    print("PASS: predecessor guard, exact key enrollment, idempotency and rotation refusal")
    raise SystemExit(0)

assert os.geteuid() == 0
# /run can be noexec and the runner can delegate /opt to its agent.
# Use the same protected, executable filesystem as the Contabo store.
with tempfile.TemporaryDirectory(prefix="pf-chain-systemd-", dir="/var/lib") as tmp:
    root = Path(tmp)
    install = root / "operator"
    install.mkdir()
    for name in ("contabo-chain-operator.py", "release-chain.py", "frontend-lifecycle.py"):
        shutil.copyfile(HERE / name, install / name)
    store_root = root / "store"
    store_root.mkdir()
    private, public = root / "private.pem", root / "public.pem"
    subprocess.run(["openssl", "genpkey", "-algorithm", "Ed25519", "-out", private], check=True)
    subprocess.run(["openssl", "pkey", "-in", private, "-pubout", "-out", public], check=True)
    subprocess.run(["/usr/bin/python3", "-I", install / "contabo-chain-operator.py",
                    "--store", store_root, "enroll", public, "--approve",
                    "ENROLL " + operator.public_fingerprint(public.read_bytes())], check=True)
    policy = store_root / "policy"
    policy.write_text("""#!/bin/sh
set -eu
if test "$1" = health && test -f "crash-$2"; then
  kill -KILL "$PPID"
fi
printf '%064d\n' 1
""")
    policy.chmod(0o700)
    store = chain.Store(store_root)
    source = root / "web"
    source.mkdir()
    for file in ("index.html", "manifest.webmanifest", "sw.js"):
        (source / file).write_text("at genesis")

    def sign(message):
        text, signature = root / "approval.txt", root / "approval.sig"
        text.write_text("pure-function-release-approval-v1\n" + message + "\n")
        subprocess.run(["openssl", "pkeyutl", "-rawin", "-sign", "-inkey", private,
                        "-in", text, "-out", signature], check=True)
        return message, signature

    base, next_packet = root / "base", root / "next"
    first = chain.pack(source, base, "1" * 40, None, private)
    with store.locked():
        store.prepare(base, *sign("BOOTSTRAP " + first))
    (source / "index.html").write_text("candidate")
    second = chain.pack(source, next_packet, "2" * 40, first, private)
    with store.locked():
        seal = store.prepare(next_packet)
    (store_root / ("crash-" + second)).touch()
    approval, signature = sign("ACTIVATE " + second + " " + seal)
    invocation = subprocess.run(["/usr/bin/python3", "-I", install / "contabo-chain-operator.py",
                                 "--store", store_root, "activate", second, "--approve", approval,
                                 "--approval-signature", signature], timeout=45)
    assert invocation.returncode != 0
    journal = store.releases / second / "activation.json"
    for _ in range(100):
        if journal.exists() and b"RECOVERED_BASELINE" in journal.read_bytes():
            break
        time.sleep(0.1)
    if not journal.exists() or b"RECOVERED_BASELINE" not in journal.read_bytes() or store.current() != first:
        unit = operator.unit_command(store_root, second, "activate", approval, signature)[1].split("=", 1)[1]
        subprocess.run(["/usr/bin/journalctl", "--no-pager", "--unit", unit, "--lines", "40"], check=False)
        raise AssertionError("Systemd did not recover the pending activation")
    print("PASS: killed activation worker triggered real systemd ExecStopPost recovery")
