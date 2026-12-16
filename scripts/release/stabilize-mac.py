"""Entry point inside the frozen, offline-build macOS command."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import zipfile
import zlib

import mac

BASE = '80a73d216588519865cf9ef541df6925465f693ba8e2caf022eec1e5e69f8330'
OWNER = '480029a168a919cc8714dd4fff2e5a3c1a742495e98064c1abdcd6aa23fb95ba'


def public_checks(files):
    # Use macOS system trust. Do not depend on a Python.org CA installation.
    for path in ('index.html', 'sw.js', 'manifest.webmanifest'):
        url = 'https://app.pure-function.com/' + ('' if path == 'index.html' else path)
        data = subprocess.check_output(['/usr/bin/curl', '-q', '-fsS', '--compressed', '--retry', '2',
                                        '--max-time', '35', '-H', 'Cache-Control: no-cache', url])
        mac.need(hashlib.sha256(data).hexdigest() == files[path]['sha256'], 'PUBLIC_HEALTH')


def main():
    parser = argparse.ArgumentParser()
    modes = parser.add_mutually_exclusive_group()
    for name in ['verify', 'prepare-only', 'sql', 'activate', 'rollback', 'undo-sql']:
        modes.add_argument('--' + name, dest='mode', action='store_const', const=name)
    mode = parser.parse_args().mode or 'prepare-only'
    os.umask(0o077)
    with zipfile.ZipFile(sys.argv[0]) as bundle, tempfile.TemporaryDirectory() as name:
        work = Path(name)
        meta = json.loads(bundle.read('release.json'))
        commit, target = meta['commit'], meta['manifest']
        for path in bundle.namelist():
            if path.startswith('dist/'):
                bundle.extract(path, work)
        preview = work / 'review'
        preview.mkdir()
        dist = work / 'dist'
        mac.need(mac.packet(preview, dist, commit, BASE)[0] == target, 'INVENTORY')
        files = json.loads((preview / 'manifest.json').read_bytes())['files']
        for path, digest in meta['checks'].items():
            mac.need(hashlib.sha256(bundle.read(path)).hexdigest() == digest, 'PACKAGE_DRIFT')
        print('Verified', commit, target, flush=True)
        if mode == 'verify':
            return
        mac.need(sys.platform == 'darwin' and sys.stdin.isatty(), 'MAC_TERMINAL_REQUIRED')
        mac.configure_ssh(work)
        receipt = mac.KEY_HOME / (target + '.seal')
        if mode == 'prepare-only':
            public_checks(meta['previous'])
            seal = mac.release(work, argparse.Namespace(mode='prepare', dist=dist, commit=commit), expected_parent=BASE)
            with tempfile.NamedTemporaryFile(dir=mac.KEY_HOME, delete=False) as out:
                out.write(seal.encode())
            os.replace(out.name, receipt)
            print('Prepared only. No SQL or activation.')
            return
        seal = receipt.read_text()
        mac.need(mac.HEX64.fullmatch(seal), 'MISSING_PREPARED_SEAL')
        sql = bundle.read(mode + '.sql')
        message = mode.upper() + ' ' + target + ' ' + seal
        if mode in ('sql', 'undo-sql'):
            message += ' ' + hashlib.sha256(sql).hexdigest()
        print(message)
        phrase = mode.upper() + ' ' + commit[:12]
        mac.need(input('Only with separate owner approval, type ' + phrase + ': ') == phrase, 'CANCELLED')
        binary = mac.openssl()
        secret = mac.open_key(binary, create=False)
        mac.approve(binary, secret, work, message)
        signature = (work / 'approval.sig').read_bytes().hex()
        args = ['sudo', '/usr/bin/python3', '-I', '-u', '-c', bundle.read('host.py').decode(), mode,
                target, seal, BASE, commit, OWNER, mac.base64.b64encode(bundle.read('operator.json')).decode(),
                mac.base64.b64encode(zlib.compress(sql)).decode(), signature]
        mac.remote(args, interactive=True)
        public_checks(files if mode == 'activate' else meta['previous'])
        print('PASS', mode, commit)


try:
    main()
except (Exception, KeyboardInterrupt) as exc:
    code = str(exc) if isinstance(exc, RuntimeError) and mac.re.fullmatch('[A-Z0-9_]+', str(exc)) else 'CHECK_STAGE_RECEIPTS'
    sys.exit('HOLD ' + code)
