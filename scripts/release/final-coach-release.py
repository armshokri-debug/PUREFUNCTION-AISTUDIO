"""Offline final release freezer. CI packages sources only; the owner's predecessor supplies the public backend configuration."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import tempfile
import zipfile

HERE = Path(__file__).resolve().parent
PREVIOUS = 'af40e824b7fa10f24448ddecd54c493cb4b92bf9'
PARENT = 'abeab8d6a10829a1b1bce6e084bcd14fcd3f07f614820d448c64acb185c9cc2a'
OLD_PARENT = '80a73d216588519865cf9ef541df6925465f693ba8e2caf022eec1e5e69f8330'
PREVIOUS_FILE = '3bfcb692c4f19a4c8fdbe2fbb54fb1c153baf1dd5bccb1771ae28b81221e4b7a'
LEGACY = runpy.run_path(str(HERE / 'freeze-stabilization.py'))
packet = runpy.run_path(str(HERE / 'contabo-mac-release.py'))['packet']
digest, encode = LEGACY['digest'], LEGACY['encode']


def need(ok, reason):
    if not ok:
        raise ValueError(reason)


def operator_record():
    return encode({p: digest((HERE / p).read_bytes()) for p in LEGACY['FILES']})


def extract_dist(bundle, dest):
    names = [p for p in bundle.namelist() if p.startswith('dist/')]
    need(len(names) == len(set(names)), 'Duplicate predecessor path')
    for path in names:
        need(re.fullmatch(r'dist/[a-zA-Z0-9_./-]+', path) and
             all(part not in ('', '.', '..') for part in path.split('/')), 'Unsafe predecessor path')
        need(bundle.getinfo(path).file_size <= 64*1024*1024, 'Oversize predecessor file')
        target = dest / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(bundle.read(path))


def previous_config(previous, work, expected_file=PREVIOUS_FILE, expected_manifest=PARENT):
    need(digest(previous.read_bytes()) == expected_file, 'Wrong predecessor command checksum')
    with zipfile.ZipFile(previous) as bundle:
        meta = json.loads(bundle.read('release.json'))
        need(meta['commit'] == PREVIOUS and meta['manifest'] == expected_manifest, 'Wrong predecessor identity')
        for path, expected in meta['checks'].items():
            need(digest(bundle.read(path)) == expected, 'Predecessor embedded checksum mismatch')
        need(bundle.read('operator.json') == operator_record(), 'Installed operator version differs; review required')
        extract_dist(bundle, work)
    inspect = work / 'inventory'
    inspect.mkdir()
    actual, _ = packet(inspect, work / 'dist', PREVIOUS, OLD_PARENT)
    need(actual == expected_manifest, 'Predecessor manifest mismatch')
    files = json.loads((inspect / 'manifest.json').read_bytes())['files']
    entry, = [p for p in files if re.fullmatch(r'assets/index-[\w-]+\.js', p)]
    js = (work / 'dist' / entry).read_bytes()
    key, = set(re.findall(rb'eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+', js))
    need(json.loads(base64.urlsafe_b64decode(key.split(b'.')[1]+b'==='))['role'] == 'anon',
         'Only predecessor public anon token accepted')
    return files, key.decode()


def replace_exact(raw, old, new):
    need(raw.count(old) == 1, 'Release template drift')
    return raw.replace(old, new)


def templates():
    mac = (HERE / 'stabilize-mac.py').read_text()
    mac = replace_exact(mac, "BASE = '" + OLD_PARENT + "'", "BASE = '" + PARENT + "'")
    # No host interaction by default, even after the local freeze.
    mac = replace_exact(mac, "parser.parse_args().mode or 'prepare-only'", "parser.parse_args().mode or 'verify'")
    host = (HERE / 'stabilize-host.py').read_text()
    host = replace_exact(host, "previous['commit'] == '" + LEGACY['PREVIOUS'] + "'",
                         "previous['commit'] == '" + PREVIOUS + "'")
    data = {'__main__.py':mac.encode(), 'host.py':host.encode(),
            'mac.py':(HERE / 'contabo-mac-release.py').read_bytes(), 'operator.json':operator_record()}
    for path, raw in data.items():
        if path.endswith('.py'):
            compile(raw, path, 'exec')
    for mode, sql in runpy.run_path(str(HERE / 'final-coach-sql.py'))['transactions']().items():
        data[mode+'.sql'] = sql.encode()
    return data


def build(source, root, commit, key):
    root.mkdir()
    with zipfile.ZipFile(source) as archive:
        archive.extractall(root)
    env = {k:v for k,v in os.environ.items() if not k.startswith(('VITE_', 'GITHUB_', 'NODE_OPTIONS', 'NODE_TLS_'))}
    env.update(GITHUB_SHA=commit,VITE_SUPABASE_URL='https://app.pure-function.com',
               VITE_SUPABASE_ANON_KEY=key,TZ='UTC',npm_config_strict_ssl='true')
    for args in (['npm','ci','--legacy-peer-deps','--include=optional','--no-audit','--no-fund'],
                 ['node','node_modules/vite/bin/vite.js','build','--base=/']):
        subprocess.run(args,check=True,env=env,cwd=root)
    return root / 'dist'


def freeze(work, commit, source, output, previous_files, key, synthetic=False):
    data = templates()
    targets = []
    for label in ('first','second'):
        stage = work / label
        stage.mkdir()
        if synthetic:
            dist = stage / 'fake'
            dist.mkdir()
            for p in ('index.html','sw.js','manifest.webmanifest'):
                (dist/p).write_text('synthetic '+commit)
        else:
            dist = build(source,stage/'source',commit,key)
        targets.append(packet(stage,dist,commit,PARENT)[0])
    need(targets[0] == targets[1], 'Non-reproducible candidate build')
    data['release.json'] = encode(dict(commit=commit,manifest=targets[0],previous=previous_files,
                                       checks={k:digest(v) for k,v in data.items()}))
    for path in json.loads((stage/'manifest.json').read_bytes())['files']:
        data['dist/'+path] = (dist/path).read_bytes()
    with output.open('xb') as stream:
        stream.write(b'#!/bin/bash\nexec python3 -I "$0" "$@"\nexit 1\n')
        with zipfile.ZipFile(stream,'w') as archive:
            for path,raw in sorted(data.items()):
                archive.writestr(zipfile.ZipInfo(path),raw,compress_type=zipfile.ZIP_DEFLATED)
    output.chmod(0o700)
    subprocess.run(['/bin/bash',str(output),'--verify'],check=True)
    print('SHA256',digest(output.read_bytes()),flush=True)


def package(commit, out):
    need(re.fullmatch('[a-f0-9]{40}',commit), 'Full candidate SHA required')
    tree = subprocess.check_output(['git','rev-parse',commit+'^{tree}']).decode().strip()
    need(subprocess.check_output(['git','rev-parse','HEAD^{tree}']).decode().strip()==tree,
         'Tested tree differs from candidate')
    out.mkdir()
    source = out/'source.zip'
    source.write_bytes(subprocess.check_output(['git','archive','--format=zip',commit]))
    meta = dict(commit=commit,tree=tree,source_sha256=digest(source.read_bytes()),
                predecessor_commit=PREVIOUS,predecessor_manifest=PARENT,
                predecessor_command_sha256=PREVIOUS_FILE,status='REVIEW_ONLY_LOCAL_FREEZE_REQUIRED')
    (out/'review.json').write_bytes(encode(meta))
    for path,raw in templates().items():
        if path.endswith('.sql'):
            (out/path).write_bytes(raw)
    shutil.copyfile(HERE/'final-coach-freeze.command',out/'PF-Final-Freeze.command')
    (out/'PF-Final-Freeze.command').chmod(0o755)
    shutil.copyfile(HERE.parents[1]/'docs/FINAL_COACH_RELEASE.md',out/'READ-ME.md')
    (out/'SHA256SUMS').write_text(''.join(digest(p.read_bytes())+'  '+p.name+'\n' for p in sorted(out.iterdir())))
    print('REVIEW_ONLY',commit,tree,flush=True)


def self_test(work):
    # Synthetic predecessor bytes: verify archive/inventory checks and rejection,
    # then exercise the actual frozen entrypoint without SSH or live credentials.
    prior = work/'prior'
    prior.mkdir()
    dist = prior/'dist'
    (dist/'assets').mkdir(parents=True)
    for p in ('index.html','sw.js','manifest.webmanifest'):
        (dist/p).write_text('old '+p)
    token = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9.synthetic'
    (dist/'assets/index-fixture.js').write_text(token)
    manifest,_ = packet(prior,dist,PREVIOUS,OLD_PARENT)
    archive = work/'prior.command'
    policy = operator_record()
    with zipfile.ZipFile(archive,'w') as bundle:
        bundle.writestr('release.json',encode(dict(commit=PREVIOUS,manifest=manifest,
                        checks={'operator.json':digest(policy)})))
        bundle.writestr('operator.json',policy)
        for path in dist.rglob('*'):
            if path.is_file():
                bundle.write(path,path.relative_to(prior))
    old = work/'verified'
    old.mkdir()
    previous, key = previous_config(archive,old,digest(archive.read_bytes()),manifest)
    need(key==token,'Predecessor token roundtrip')
    try:
        previous_config(archive,old,'0'*64,manifest)
    except ValueError:
        pass
    else:
        raise AssertionError('Wrong predecessor accepted')
    target = work/'candidate'
    target.mkdir()
    freeze(target,'a'*40,None,work/'fixture.command',previous,key,synthetic=True)
    subprocess.run(['/bin/bash',str(work/'fixture.command')],check=True)
    print('PASS offline predecessor verification and frozen command (synthetic only)')


def main():
    parser=argparse.ArgumentParser()
    modes=parser.add_mutually_exclusive_group(required=True)
    modes.add_argument('--package',nargs=2,metavar=('COMMIT','OUT'))
    modes.add_argument('--freeze',nargs=3,metavar=('PACKAGE','PREVIOUS_COMMAND','OUTPUT'))
    modes.add_argument('--self-test',action='store_true')
    args=parser.parse_args()
    os.umask(0o077)
    if args.package:
        package(args.package[0],Path(args.package[1]).resolve())
        return
    with tempfile.TemporaryDirectory(prefix='pf-final-offline-') as name:
        work=Path(name)
        if args.self_test:
            self_test(work)
            return
        directory,previous,output=map(lambda p:Path(p).resolve(),args.freeze)
        review=json.loads((directory/'review.json').read_bytes())
        source=directory/'source.zip'
        need(review['predecessor_commit']==PREVIOUS and review['predecessor_manifest']==PARENT and
             review['predecessor_command_sha256']==PREVIOUS_FILE and
             digest(source.read_bytes())==review['source_sha256'] and
             re.fullmatch('[a-f0-9]{40}',review['commit']), 'Review package mismatch')
        need(subprocess.check_output(['node','-v']).strip()==b'v22.14.0','Node 22.14.0 required')
        old=work/'verified'
        old.mkdir()
        files,key=previous_config(previous,old)
        freeze(work,review['commit'],source,output,files,key)


if __name__=='__main__':
    try:
        main()
    except Exception as exc:
        # Do not log embedded connection credentials or subprocess environments.
        raise SystemExit('HOLD: '+(str(exc) if isinstance(exc,ValueError) else 'LOCAL_FREEZE_FAILED'))
