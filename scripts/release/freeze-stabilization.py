"""Create one self-contained Mac executable from two clean builds and a verified predecessor."""
import argparse
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
import tempfile
import zipfile

HERE = Path(__file__).resolve().parent
PARENT = '80a73d216588519865cf9ef541df6925465f693ba8e2caf022eec1e5e69f8330'
PREVIOUS = '3e8639d11d3d9a3fcc99efa2c8dab0852fd5db34'
FILES = ('contabo-baseline.py contabo-chain-install.py contabo-chain-operator.py contabo-chain-policy.py '
         'contabo-cutover.py contabo-prepare.py contabo-stable-nginx.py frontend-lifecycle.py '
         'nginx-frontend-policy.conf nginx-frontend-rehearsal.py release-chain.py verified/contabo-collaboration-v5.sh').split()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def encode(obj):
    return json.dumps(obj, sort_keys=True, separators=(',', ':')).encode()


def build(root, commit, key):
    root.mkdir()
    with zipfile.ZipFile(io.BytesIO(subprocess.check_output(['git', 'archive', '--format=zip', commit]))) as archive:
        archive.extractall(root)
    env = {k: v for k, v in os.environ.items() if not k.startswith(('VITE_', 'GITHUB_', 'NODE_OPTIONS', 'NODE_TLS_'))}
    env.update(GITHUB_SHA=commit, VITE_SUPABASE_URL='https://app.pure-function.com',
               VITE_SUPABASE_ANON_KEY=key, TZ='UTC', npm_config_strict_ssl='true')
    for args in (['npm', 'ci', '--legacy-peer-deps', '--include=optional', '--no-audit', '--no-fund'],
                 ['node', 'node_modules/vite/bin/vite.js', 'build', '--base=/']):
        subprocess.run(args, check=True, env=env, cwd=root)
    return root / 'dist'


def freeze(work, commit, parent, output):
    packet = runpy.run_path(str(HERE / 'contabo-mac-release.py'))['packet']
    previous = {}
    if parent:
        with zipfile.ZipFile(parent) as archive:
            path, = [p for p in archive.namelist() if p.endswith('/manifest.json')]
            raw = archive.read(path)
            if digest(raw) != PARENT or json.loads(raw)['commit'] != PREVIOUS:
                raise ValueError('Wrong predecessor')
            previous = json.loads(raw)['files']
            entry, = [p for p in previous if re.fullmatch(r'assets/index-[\w-]+\.js', p)]
            js = archive.read(path[:-13] + 'dist/' + entry)
            if digest(js) != previous[entry]['sha256']:
                raise ValueError('Predecessor entry mismatch')
            key, = set(re.findall(rb'eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+', js))
            if json.loads(base64.urlsafe_b64decode(key.split(b'.')[1] + b'==='))['role'] != 'anon':
                raise ValueError('Wrong backend')
    targets = []
    for label in ('first', 'second'):
        stage = work / label
        stage.mkdir()
        if parent:
            dist = build(stage / 'source', commit, key.decode())
        else:
            dist = stage / 'fake'
            dist.mkdir()
            for f in ['index.html', 'sw.js', 'manifest.webmanifest']:
                (dist / f).write_text('test ' + commit)
        targets.append(packet(stage, dist, commit, PARENT)[0])
    if targets[0] != targets[1]:
        raise ValueError('Build drift')
    data = {'__main__.py': (HERE / 'stabilize-mac.py').read_bytes(),
            'host.py': (HERE / 'stabilize-host.py').read_bytes(),
            'mac.py': (HERE / 'contabo-mac-release.py').read_bytes(),
            'operator.json': encode({p: digest((HERE / p).read_bytes()) for p in FILES})}
    for path, contents in data.items():
        if path.endswith('.py'):
            compile(contents, path, 'exec')
    for mode, sql in runpy.run_path(str(HERE / 'stabilize-sql.py'))['transactions']().items():
        data[mode + '.sql'] = sql.encode()
    data['release.json'] = encode(dict(commit=commit, manifest=targets[0], previous=previous,
                                       checks={k: digest(v) for k, v in data.items()}))
    for path in json.loads((stage / 'manifest.json').read_bytes())['files']:
        data['dist/' + path] = (dist / path).read_bytes()
    with output.open('xb') as stream:
        stream.write(b'#!/bin/bash\nexec python3 -I "$0" "$@"\nexit 1\n')
        with zipfile.ZipFile(stream, 'w') as archive:
            for path, contents in sorted(data.items()):
                archive.writestr(zipfile.ZipInfo(path), contents, compress_type=zipfile.ZIP_DEFLATED)
    output.chmod(0o700)
    subprocess.run(['/bin/bash', str(output), '--verify'], check=True)
    print('SHA256', digest(output.read_bytes()))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--self-test', action='store_true')
    parser.add_argument('--freeze', nargs=3, metavar=('FULL_SHA', 'PREVIOUS_ZIP', 'OUTPUT'))
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as name:
        work = Path(name)
        if args.self_test:
            freeze(work, 'a' * 40, None, work / 'test.command')
            return
        if not args.freeze:
            parser.error('Use the frozen command for prepare. Source requires --freeze.')
        commit, previous, dest = args.freeze
        if not re.fullmatch('[a-f0-9]{40}', commit) or subprocess.check_output(['git', 'rev-parse', 'HEAD']).decode().strip() != commit:
            sys.exit('Full checked-out candidate required')
        if subprocess.check_output(['git', 'status', '--porcelain']) or subprocess.check_output(['node', '-v']).strip() != b'v22.14.0':
            sys.exit('Clean checkout and Node 22.14.0 required')
        freeze(work, commit, Path(previous), Path(dest))


if __name__ == '__main__':
    main()
