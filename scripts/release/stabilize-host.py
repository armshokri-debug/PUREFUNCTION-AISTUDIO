"""Contabo side of the pinned, signed coach release."""
import base64
import contextlib
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import time
import types

sys.dont_write_bytecode = True
INSTALL = Path('/opt/purefunction/release-chain-v1')
STORE = Path('/var/www/pf-release-chain')
SYSTEMCTL = '/usr/bin/systemctl'
import zlib


def require(ok, code):
    if not ok:
        raise RuntimeError(code)


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def protected(path, directory=False):
    s = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    require(kind(s.st_mode) and s.st_uid == 0 and not s.st_mode & 0o022, 'UNTRUSTED_HOST_PATH')


def load(name):
    spec = importlib.util.spec_from_file_location(name, INSTALL / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@contextlib.contextmanager
def locked(store):
    # Monitor and activation share these existing locks.
    with contextlib.ExitStack() as stack:
        for attempt in range(16):
            try:
                stack.enter_context(store.locked())
                break
            except BlockingIOError:
                if attempt == 15:
                    raise RuntimeError('HOST_RELEASE_BUSY') from None
                time.sleep(1)
        yield


def journal_state(chain, path, seal):
    # Reuse the installed journal's identity parser. Its driver is not used here.
    return chain.life.Transaction(path / 'activation.json', seal, None).state()


def run_host(mode, manifest, seal, base, commit, expected_key, encoded_policy, encoded_sql, signature):
    require(os.geteuid() == 0 and sys.flags.isolated, 'TRUSTED_ROOT_REQUIRED')
    require(mode in ('sql', 'undo-sql', 'activate', 'rollback'), 'INVALID_OPERATION')
    for value in (manifest, seal, base, expected_key):
        require(re.fullmatch(r'[0-9a-f]{64}', value), 'RELEASE_IDENTITY')
    require(re.fullmatch(r'[0-9a-f]{40}', commit) and re.fullmatch(r'[0-9a-f]{128}', signature), 'APPROVAL_IDENTITY')
    sql = zlib.decompress(base64.b64decode(encoded_sql, validate=True))
    require(mode != 'rollback' or not sql, 'ROLLBACK_RETAINS_DATABASE')
    expected = json.loads(base64.b64decode(encoded_policy, validate=True))
    for path in (INSTALL, STORE, *INSTALL.parents, *STORE.parents, INSTALL / 'verified'):
        protected(path, True)
    for name, digest in expected.items():
        path = INSTALL / name
        protected(path)
        require(sha(path.read_bytes()) == digest, 'INSTALLED_OPERATOR_DRIFT')
    record = INSTALL / 'OPERATOR.json'
    protected(record)
    require(json.loads(record.read_bytes()) == expected, 'INSTALLED_OPERATOR_RECORD')

    chain, operator, cutover = (load(name) for name in ('release-chain', 'contabo-chain-operator', 'contabo-cutover'))
    for name in ('objects', 'releases', 'retained'):
        protected(STORE / name, True)
    store = chain.Store(STORE)
    require(operator.public_fingerprint(chain.bounded(store.key, 4096)) == expected_key, 'OWNER_KEY_CHANGED')
    receipt = STORE / 'adopted.json'
    protected(receipt)
    require(json.loads(receipt.read_bytes())['status'] == 'RELEASE_INFRASTRUCTURE_READY', 'ADOPTION_RECEIPT')
    worker = types.ModuleType('pf_finalize_reference')
    worker.__file__ = str(cutover.REFERENCE)
    exec(cutover.base.worker_reference(cutover.REFERENCE), worker.__dict__)
    worker.path_guard()

    with tempfile.TemporaryDirectory(prefix='pf-finalize-', dir='/run') as private:
        proof = Path(private) / 'approval.sig'
        proof.write_bytes(bytes.fromhex(signature))
        approval = mode.upper() + ' ' + manifest + ' ' + seal
        if mode in ('sql', 'undo-sql'):
            approval += ' ' + sha(sql)
        with locked(store):
            store.no_pending()
            folder, candidate = store.verify_web(manifest)
            require(candidate['commit'] == commit and candidate['parent'] == base, 'CANDIDATE_IDENTITY')
            _, previous = store.verify_web(base)
            require(previous['commit'] == '3e8639d11d3d9a3fcc99efa2c8dab0852fd5db34', 'BASELINE_IDENTITY')
            raw = chain.bounded(folder / 'seal.json', 4096)
            require(sha(raw) == seal, 'VERIFIED_SEAL_CHANGED')
            sealed = json.loads(raw)
            require(sealed.get('parent') == base and sealed.get('release') == manifest
                    and chain.life.digest_string(sealed.get('rehearsal'))
                    and sealed.get('policy') == chain.sha_file(store.policy), 'SEAL_BINDING')
            store.authorize(approval, approval, proof)
            current, state = store.current(), journal_state(chain, folder, seal)
            switch = False
            if mode in ('sql', 'undo-sql'):
                require(current == base and (state is None or
                    (mode == 'undo-sql' and state == 'RECOVERED_BASELINE')), 'SQL_STAGE_ORDER')
                require(store.evidence('backup', manifest, base) == sealed['backup'], 'BACKUP_CHANGED')
                store.evidence('health', base, None)
                subprocess.run([SYSTEMCTL, 'is-active', '--quiet', 'pf-release-health.timer'], check=True, timeout=10)
                worker.check_idle()
                _, psql = worker.live_psql(worker.get_tool())
                worker.pg(psql, sql, 'Atomic reviewed SQL', timeout=150)
                print('PASS SQL COMMITTED ' + sha(sql), flush=True)
                store.evidence('health', base, None)
                return
            if mode == 'activate':
                require((current, state) in ((base, None), (manifest, 'ACTIVATED')), 'ACTIVATION_STATE')
                switch = current == base
                require(not switch or store.evidence('backup', manifest, base) == sealed['backup'],
                        'SEALED_BACKUP_CHANGED')
                store.evidence('health', current, None)
                subprocess.run([SYSTEMCTL, 'is-active', '--quiet', 'pf-release-health.timer'],
                               check=True, timeout=10)
                worker.check_idle()
                _, psql = worker.live_psql(worker.get_tool())
                worker.pg(psql, sql, 'SQL prerequisite')
            else:
                require((current, state) in ((manifest, 'ACTIVATED'), (base, 'RECOVERED_BASELINE')), 'ROLLBACK_STATE')
                switch = current == manifest

        if switch:
            subprocess.run(['/usr/bin/python3', '-I', '-u', str(INSTALL / 'contabo-chain-operator.py'),
                            '--store', str(STORE), mode, manifest, '--approve', approval,
                            '--approval-signature', str(proof)], check=True, timeout=675)

        with locked(store):
            wanted, state = (manifest, 'ACTIVATED') if mode == 'activate' else (base, 'RECOVERED_BASELINE')
            require(store.current() == wanted and journal_state(chain, folder, seal) == state, 'FINAL_RELEASE_STATE')
            _, live = store.verify_web(wanted)
            store.verify_web(base)
            store.evidence('health', wanted, None)
            if mode == 'activate':
                _, psql = worker.live_psql(worker.get_tool())
                worker.pg(psql, sql, 'SQL postflight')
            subprocess.run([SYSTEMCTL, 'is-active', '--quiet', 'pf-release-health.timer'],
                           check=True, timeout=10)
            store.evidence('backup', wanted, live['parent'])
            print('PASS: signed predecessor, fresh backup, monitoring, public and local HTTPS and API health', flush=True)
            print('PF_HOST_VERIFIED ' + live['commit'] + ' ' + wanted, flush=True)


if __name__ == '__main__':
    try:
        run_host(*sys.argv[1:])
    except Exception as exc:
        value = str(exc)
        # Legacy postgres wrapper reports sanitized SQLSTATE; retain it without
        # printing an exception that might include command lines or data.
        code = re.search(r' failed; ([0-9A-Z]{5})$', value)
        if code:
            value = 'SQLSTATE_' + code[1]
        print('HOLD: ' + (value if re.fullmatch(r'[A-Z0-9_]{1,100}', value) else 'HOST_FINALIZATION_FAILED'),
              file=sys.stderr, flush=True)
        sys.exit(1)
