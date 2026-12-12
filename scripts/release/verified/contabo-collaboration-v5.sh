#!/bin/bash
set -euo pipefail
umask 077
unset BASH_ENV ENV
export LC_ALL=C
ip=66.94.122.150
fingerprint='SHA256:YpHXCzGnmLnlKdaVR/X2Qoyz7ddPpPUqtzLWCrIeaAc'
key="$HOME/.ssh/purefunction_contabo_v2"
known="$HOME/.ssh/known_hosts"
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
cat > "$scratch/worker.py" <<'PF_COLLAB_WORKER'
import datetime as dt
import fcntl
import hashlib
import importlib.util
import json
import os
import pwd
import re
import secrets
import shutil
import signal
import socket
import stat
import subprocess as sp
import sys
import tarfile
import tempfile
import time
import uuid
from contextlib import contextmanager
from pathlib import Path, PurePosixPath

SHA='16ebf116a37290a68889267c1a88f8b75de00cb6'
BASE='1caac7bd1c1c729257be0e7d8140bae7856de2fb'
PLAN=Path('/var/lib/purefunction-coach-release-acaa89b')
PRIOR=Path('/var/lib/purefunction-frontend-1caac7b')
STATE=Path('/var/lib/purefunction-collaboration-16ebf11')
STAGE=Path('/home/armin/pf-collaboration-stage-16ebf11')
BACKEND=Path('/home/armin/pf-backend')
BACKUPS=Path('/var/backups/purefunction')
IDENTITY=Path('/home/armin/pf-transfer/key.txt')
OLD=Path('/var/www/pf-frontend-1caac7b')
NEW=Path('/var/www/pf-frontend-16ebf11')
PRIOR_WORKER_SHA='7f87441afac1b1ea79d1e06eac41958ed3244bec9bc7ed6ddc6748b381e8d5d5'
V2_WORKER_SHA='3b216edf1b0e775128ce3a890e35cf148488d683656ddb977f81bad19392970b'
V3_WORKER_SHA='5dad23c2a4ebff9495666c037dc6d874ab4e93a55b9a3b11aae17cd17d116bf6'
V4_WORKER_SHA='0e59cc441e1f357bed9b4b25bf39e3dde32072976606717f831f14798bfbcf19'
TOOL_SHA='74d7adae541937a4384b776b437a15f1bd5c98ae46eda3371833ec5edc32952f'
SQL_HASHES={
    'contabo-collaboration-release.sql':'b54391f6340c4c07a2dd5fd806c053a4f804571425807cc40006f5b671bb0245',
    'coach_collaboration_rollback.sql':'7985560a12e482f2b0f52f7d8a1502a5a5f0a059be17fb090823e21cfd539367',
}
EXCLUDED={
    'backup-tool/index.html':('9e1587c9cfdd63ad90b63d219565011f388c9d56',8967),
    'backup-tool/privacy.html':('506b008a0ed3427f2e056c11a66874d2ce7377e3',12730),
}
PART=1024**2
GIB=1024**3
COPY=re.compile(rb'COPY ([a-z0-9_]+)\.([a-z0-9_]+) \(.*\) FROM stdin;\r?\n')
REQUIRED={('auth','users'),('auth','identities'),('public','profiles'),('public','clients'),
          ('public','workouts'),('storage','buckets'),('storage','objects')}
CORE=('auth.users','auth.identities','public.profiles','public.organizations','public.org_members',
      'public.clients','public.coach_client_assignments','public.workouts','public.program_templates',
      'public.coach_notes_secure','private.client_training_context','private.trainer_program_assignments',
      'storage.buckets','storage.objects')
PHASES={'GATING','MIGRATING','SWITCHING','VERIFYING','ROLLBACK'}

class Stop(Exception): pass

def need(ok,msg):
    if not ok: raise Stop(msg)

def say(msg): print(msg,flush=True)

def sha(b): return hashlib.sha256(b).hexdigest()

def run(*args,**kw):
    opts=dict(stdout=sp.PIPE,stderr=sp.DEVNULL,timeout=60,check=True);opts.update(kw)
    return sp.run(args,**opts).stdout

def regular(p): return p.is_file() and not p.is_symlink()

def sha_file(p):
    h=hashlib.sha256()
    with p.open('rb') as f:
        for b in iter(lambda:f.read(PART),b''): h.update(b)
    return h.hexdigest()

def compose(*args,**kw): return run('docker','compose',*args,cwd=BACKEND,**kw)

def dbid():
    ids=compose('ps','-q','db').decode().split()
    need(len(ids)==1 and re.fullmatch(r'[0-9a-f]{12,64}',ids[0]),'running database not identified')
    return ids[0]

def age_argv(file):
    return ['age','-d','-i',str(IDENTITY),str(file)]

def pipe_checked(commands, timeout=900):
    processes = []
    source = None
    try:
        for args in commands:
            proc = sp.Popen(args, stdin=source, stdout=sp.PIPE, stderr=sp.DEVNULL)
            if source is not None:
                source.close()
            processes.append(proc)
            source = proc.stdout
        # All current users emit at most a few lines from the final stage.
        output = processes[-1].communicate(timeout=timeout)[0]
        need(all(p.wait(timeout=30)==0 for p in reversed(processes)), 'a recovery pipeline failed')
        return output
    finally:
        for process in reversed(processes):
            if process.poll() is None:
                process.kill()
            process.wait()
        if source is not None:
            source.close()

def archive_counts(stream):
    counts = {}
    current = None
    for line in stream:
        if current:
            if line in (b'\\.\n',b'\\.\r\n'):
                current = None
            else:
                counts[current] += 1
        elif line.startswith(b'COPY '):
            m = COPY.fullmatch(line)
            if not m:
                # Accept extension and managed schemas unrelated to the application.
                # An unrecognized application table header makes recovery inconclusive.
                if re.match(rb'COPY "?(public|private|auth|storage)"?\.',line):
                    raise Stop('unsupported application table in backup archive')
                current = ('ignore','ignore')
                counts[current] = 0
                continue
            current = tuple(k.decode('ascii') for k in m.groups())
            need(current not in counts, 'duplicate table in backup archive')
            counts[current] = 0
    need(current is None and REQUIRED <= counts.keys(), 'application tables missing in database archive')
    return {k:v for k,v in counts.items() if k[0] in {'public','private','auth','storage'}}

def scratch_container_ids(name=None):
    rows=run('docker','ps','-a','--no-trunc','--format','{{.ID}}\t{{.Names}}',timeout=15).decode().splitlines()
    matches=[]
    for row in rows:
        cid,sep,actual=row.partition('\t')
        need(sep and re.fullmatch(r'[a-f0-9]{64}',cid),'Container inventory could not be verified')
        if actual==name or (name is None and actual.startswith('pf-collab-16ebf11-')):
            matches.append(cid)
    return matches

@contextmanager
def scratch_db(source,image,aliases=()):
    name='pf-collab-16ebf11-'+secrets.token_hex(8)
    identifier=None
    try:
        started=run('docker','run','--pull=never','--rm','-d','--name',name,
            '--label','purefunction.acceptance='+name,'--network','none',
            *[arg for alias in aliases for arg in ('--add-host',alias+':127.0.0.1')],
            '--user','postgres','--memory','2g','--cpus','1.5','--pids-limit','256',
            '--cap-drop','ALL','--security-opt','no-new-privileges',
            '--entrypoint','/bin/sh',image,'-c','exec sleep 3600',timeout=90)
        candidate_id=started.decode().strip()
        need(re.fullmatch(r'[a-f0-9]{64}',candidate_id),'Scratch container ID missing or invalid')
        identifier=candidate_id
        item=json.loads(run('docker','inspect',identifier))[0]; host=item['HostConfig']
        need(host['NetworkMode']=='none' and not host['Binds'] and not host['PortBindings']
             and not host.get('Privileged') and not host.get('Mounts')
             and item['Id']==identifier and item['Name']=='/'+name
             and item['Config']['Labels'].get('purefunction.acceptance')==name
             and not identifier.startswith(source)
             and item['Config']['Image']==image
             and all(m['Type']=='volume' and re.fullmatch(r'[a-f0-9]{64}',m['Name']) for m in item['Mounts']),
             'scratch database isolation failed')
        live_mounts={m['Source'] for m in json.loads(run('docker','inspect',source))[0]['Mounts']}
        need(all(m['Source'] not in live_mounts for m in item['Mounts']),'scratch mounts overlap live mounts')
        dx=['docker','exec','-i',name]
        dbopt=['-h','/tmp','-U','supabase_admin']
        psql=dx+['psql','-XqAt',*dbopt,'-v','ON_ERROR_STOP=1']
        run(*dx,'sh','-eu','-c',
            'b=$(pg_config --bindir); d=/tmp/pf-recovery-db; '
            '"$b/initdb" -D "$d" -U supabase_admin --auth-local=trust --auth-host=reject; '
            '"$b/pg_ctl" -D "$d" -l /tmp/pf-recovery.log '
            '-o "-c listen_addresses= -c unix_socket_directories=/tmp" -w start',timeout=120)
        run(*psql,'-d','template1','-c','DROP DATABASE postgres')
        run(*dx,'sh','-eu','-c',
            'b=$(pg_config --bindir); d=/tmp/pf-recovery-db; "${b}/pg_ctl" -D "$d" -m fast -w stop; '
            '"${b}/pg_ctl" -D "$d" -l /tmp/pf-recovery.log '
            '-o "-c listen_addresses= -c unix_socket_directories=/tmp '
            '-c shared_preload_libraries=pg_stat_statements,pg_net,pg_cron -c cron.launch_active_jobs=off -c wal_level=logical" -w start',timeout=120)
        need(run(*psql,'-d','template1','-c',"SELECT current_setting('listen_addresses')='' AND current_setting('cron.launch_active_jobs')='off';").strip()==b't','scratch listener or scheduler isolation failed')
        yield dx,dbopt,psql
    finally:
        # Inspect by the exact generated name even if Docker started the
        # container but the launch acknowledgement was interrupted.
        entries=scratch_container_ids(name)
        if entries:
            need(len(entries)==1 and re.fullmatch(r'[a-f0-9]{64}',entries[0]),
                 'Scratch cleanup found an ambiguous container')
            cleanup_id=entries[0]
            item=json.loads(run('docker','inspect',cleanup_id,timeout=15))[0]
            need(item['Id']==cleanup_id and item['Name']=='/'+name and not cleanup_id.startswith(source)
                 and item['Config']['Labels'].get('purefunction.acceptance')==name
                 and (identifier is None or identifier==cleanup_id),'Scratch cleanup identity mismatch')
            run('docker','rm','-f','-v',cleanup_id,timeout=90)
        need(not scratch_container_ids(name),'Scratch container cleanup unconfirmed')

def restore_roles(psql,folder):
    role_filter=('import sys; s=sys.stdin.buffer.readlines(); '
                 'a=[i for i,x in enumerate(s) if x.strip() in '
                 '(b"CREATE ROLE supabase_admin;", b\'CREATE ROLE "supabase_admin";\')]; '
                 'assert len(a)==1 and any(b"PostgreSQL database cluster dump complete" in x for x in s); '
                 'sys.stdout.buffer.writelines(x for i,x in enumerate(s) if i!=a[0])')
    pipe_checked([age_argv(folder/'globals.sql.age'),[sys.executable,'-c',role_filter],psql+['-d','template1']])

def inventory_from_archive(dx,folder):
    processes=[]
    try:
        enc=sp.Popen(age_argv(folder/'database.dump.age'),stdout=sp.PIPE,stderr=sp.DEVNULL)
        processes.append(enc)
        dump=sp.Popen(dx+['pg_restore','--data-only','--file=-'],stdin=enc.stdout,
                      stdout=sp.PIPE,stderr=sp.DEVNULL)
        processes.append(dump)
        enc.stdout.close()
        counts=archive_counts(dump.stdout)
        need(dump.wait(timeout=60)==0 and enc.wait(timeout=60)==0,'Archive row inventory failed')
        return counts
    finally:
        for proc in reversed(processes):
            if proc.poll() is None:proc.kill()
            proc.stdout.close()
            proc.wait(timeout=15)


def resources():
    docker_root=run('docker','info','--format','{{.DockerRootDir}}').decode().strip()
    need(docker_root.startswith('/') and shutil.disk_usage(docker_root).free>=8*GIB and shutil.disk_usage('/tmp').free>=8*GIB,'insufficient isolated restore disk headroom')
    mem=re.search(r'^MemAvailable:\s+(\d+) kB',Path('/proc/meminfo').read_text(),re.M)
    need(mem and int(mem[1])>=3*1024**2,'insufficient free memory for capped isolated restore')
    need(regular(IDENTITY),'existing private age recovery identity unavailable')

def restore_storage(folder,out):
    out.mkdir(mode=0o700);seen=set();count=0;total=0;dirs=[]
    with sp.Popen(age_argv(folder/'storage.tar.age'),stdout=sp.PIPE,stderr=sp.DEVNULL) as proc:
        try:
            with tarfile.open(fileobj=proc.stdout,mode='r|*') as tar:
                for t in tar:
                    p=PurePosixPath(t.name);need(not p.is_absolute() and '..' not in p.parts and '\\' not in t.name,'unsafe storage entry')
                    if not p.parts:
                        need(t.isdir(),'invalid storage root');dirs.append((out,t.uid,t.gid,t.mode));continue
                    name=p.as_posix();need(name not in seen and len(seen)<100000,'duplicate/oversized storage inventory');seen.add(name);target=out.joinpath(*p.parts)
                    if t.isdir():target.mkdir(parents=True,exist_ok=True);dirs.append((target,t.uid,t.gid,t.mode));continue
                    need(t.isreg() and not getattr(t,'sparse',None) and t.size>=0,'unsafe storage archive member');total+=t.size;need(total<=2*GIB,'storage expansion exceeds limit');target.parent.mkdir(parents=True,exist_ok=True)
                    h=hashlib.sha256()
                    with tar.extractfile(t) as src,target.open('xb') as dst:
                        for b in iter(lambda:src.read(PART),b''):h.update(b);dst.write(b)
                    need(target.stat().st_size==t.size and sha_file(target)==h.hexdigest(),'restored storage digest mismatch');os.chown(target,t.uid,t.gid);os.chmod(target,t.mode & 0o777);count+=1
            while proc.stdout.read(PART):pass
            need(proc.wait(timeout=90)==0,'storage authenticated decryption failed')
        finally:
            if proc.poll() is None:proc.kill();proc.wait()
    for target,uid,gid,mode in sorted(dirs,key=lambda x:len(x[0].parts),reverse=True):os.chown(target,uid,gid);os.chmod(target,mode & 0o777)
    return count,total

class Hold(Exception):pass

def h(b):return hashlib.sha256(b).hexdigest()

def path_ok(n):return isinstance(n,str) and bool(re.fullmatch(r'[A-Za-z0-9_./-]+',n)) and not n.startswith('/') and all(x not in ('','.','..') for x in n.split('/')) and (n.startswith(('assets/','icons/')) or n in ('index.html','sw.js','manifest.webmanifest'))

def manifest_ok(j):
    a=j.get('files',{});need(j.get('status')=='FRONTEND_STAGED_ONLY' and j.get('commit')==SHA and j.get('baseline')==BASE and j.get('path')==str(STAGE/'candidate') and isinstance(a,dict) and len(a)==34 and {'index.html','sw.js','manifest.webmanifest'}<=set(a),'Stage receipt does not match verified checkpoint')
    need(set(EXCLUDED)<=set(a),'Expected excluded backup-tool files missing')
    need(all((path_ok(n) or n in EXCLUDED) and isinstance(d,str) and re.fullmatch('[a-f0-9]{64}',d) for n,d in a.items()),'Unsafe manifest: unexpected path or digest')
    return a

def deployable_manifest(source,all_files):
    # Validate the full staged inventory first, including the excluded files.
    tree(source,all_files)
    for n,(blob,size) in EXCLUDED.items():
        data=(source/n).read_bytes()
        git_blob=hashlib.sha1(('blob '+str(len(data))+'\0').encode()+data).hexdigest()
        need(len(data)==size and git_blob==blob,'Excluded file differs from pinned Git source: '+n)
    selected={n:d for n,d in all_files.items() if n not in EXCLUDED}
    need(len(selected)==32 and all(path_ok(n) for n in selected),'Unexpected deployment inventory')
    return selected

def tree(root,expected,protected=False):
    need(root.is_dir() and not root.is_symlink(),'Release directory unavailable')
    paths=list(root.rglob('*'));need(all(not p.is_symlink() and (p.is_file() or p.is_dir()) for p in paths),'Unsafe release tree')
    need({p.relative_to(root).as_posix() for p in paths if p.is_file()}==set(expected),'Release inventory mismatch')
    for p in [root]+paths:
        if protected:need(p.stat().st_uid==0 and stat.S_IMODE(p.stat().st_mode)==(0o755 if p.is_dir() else 0o644),'Release ownership or permissions mismatch')
    for n,d in expected.items():need(h((root/n).read_bytes())==d,'File hash mismatch: '+n)

def config_new(raw):
    pat=rb'(?m)^([ \t]*root[ \t]+)'+re.escape(str(OLD).encode())+rb'([ \t]*;[ \t]*(?:#[^\r\n]*)?)$'
    new,n=re.subn(pat,lambda m:m[1]+str(NEW).encode()+m[2],raw)
    need(n==1,'Expected one exact frontend root directive');return new

def ready(m,root,expected_config,timeout=45):
    end=time.monotonic()+timeout
    while True:
        try:
            need(m.CFG.read_bytes()==expected_config,'Active Nginx config differs')
            html=(root/'index.html').read_bytes();entries=re.findall(rb'<script\b[^>]*\bsrc="(/assets/[A-Za-z0-9_.-]+\.js)"',html)
            need(len(entries)==1,'Entry script ambiguous')
            # Check both local TLS and the public server address, without credentials.
            for peer in ('127.0.0.1',m.IP):
                need(m.curl('/',peer)==html,'Served HTML mismatch')
                for path in (entries[0].decode(),'/sw.js','/manifest.webmanifest'):
                    need(m.curl(path,peer)==(root/path[1:]).read_bytes(),'Served asset mismatch: '+path)
            m.api_smoke();m.boundary();return
        except (Hold,m.Hold) as e:
            if time.monotonic()>=end:raise Hold('Readiness failed: '+str(e))
            time.sleep(1)

def protected(p):
    return regular(p) and p.stat().st_uid==0 and not (p.stat().st_mode & 0o022)

def secure_dir(p):
    return p.is_dir() and not p.is_symlink() and p.stat().st_uid==0 and stat.S_IMODE(p.stat().st_mode)==0o700

def record(path, data):
    temp=path.with_suffix('.tmp')
    with temp.open('w') as f:
        json.dump({'commit':SHA,'utc':dt.datetime.now(dt.timezone.utc).isoformat(),**data},f,sort_keys=True)
        f.write('\n'); f.flush(); os.fsync(f.fileno())
    os.replace(temp,path)
    fd=os.open(path.parent,os.O_DIRECTORY)
    try:os.fsync(fd)
    finally:os.close(fd)

def read_record(path):
    need(protected(path),'Protected receipt unavailable')
    x=json.loads(path.read_bytes());need(x.get('commit')==SHA,'Receipt belongs to a different release')
    return x

def get_tool():
    need(secure_dir(PLAN) and secure_dir(PRIOR),'Existing cutover receipts unavailable')
    path=PLAN/'cutover-v5.py'
    need(protected(path) and sha_file(path)==TOOL_SHA,'Existing cutover helper differs')
    spec=importlib.util.spec_from_file_location('pf_cutover',path)
    m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
    m.validate_plan()
    return m

def artifact_bytes():
    p=STAGE/'stage-receipt.json'
    need(regular(p) and p.stat().st_size<32000,'Staged receipt unavailable')
    receipt=json.loads(p.read_bytes())
    selected=deployable_manifest(STAGE/'candidate',manifest_ok(receipt))
    sql={k:(STAGE/'package'/'sql'/k).read_bytes() for k in SQL_HASHES
         if regular(STAGE/'package'/'sql'/k)}
    need({k:sha(v) for k,v in sql.items()}==SQL_HASHES and receipt.get('sql')=={'sql/'+k:d for k,d in SQL_HASHES.items()},
         'Staged SQL differs from pinned CI package')
    return selected,sql

def live_ready(m):
    paths=[PRIOR/n for n in ('receipt.json','nginx.candidate','manifest.json')]
    need(all(protected(p) for p in paths),'Prior frontend evidence not protected')
    receipt=json.loads(paths[0].read_bytes())
    need(receipt.get('status')=='FRONTEND_LIVE' and receipt.get('commit')==BASE,'Prior frontend receipt differs')
    before=paths[1].read_bytes()
    manifest=json.loads(paths[2].read_bytes())
    tree(OLD,manifest,True)
    ready(m,OLD,before)
    return before,manifest

def catalog_sql(sql):
    text=sql.decode()
    block=text[text.index('DO $inventory$\n'):]
    return block.split('END $inventory$;',1)[0]+'END $inventory$;'

def pg_result(psql, query, timeout=100):
    return sp.run(psql,input=query.encode() if isinstance(query,str) else query,stdout=sp.PIPE,stderr=sp.PIPE,timeout=timeout)
def pg(psql, query, label, timeout=100):
    res=pg_result(psql,query,timeout)
    need(res.returncode==0,label+' failed; '+error_code(res.stderr))
    return res.stdout.strip()
def error_code(stderr):
    m=re.search(rb'(?m)^(?:ERROR|FATAL):\s+([0-9A-Z]{5}):',stderr)
    return m[1].decode() if m else 'database error'
def live_psql(m):
    ident=dbid(); c=json.loads(run('docker','inspect',ident))[0]
    need(c['Id'].startswith(ident) and c['State']['Running'],'Live database identity changed')
    return ident,['docker','exec','-i',ident,'psql','-XqAt','-U','supabase_admin','-d','postgres',
                  '-v','ON_ERROR_STOP=1','-v','VERBOSITY=verbose']
def read_guard(psql, forward):
    pg(psql,"BEGIN READ ONLY; SET LOCAL statement_timeout='20s';\n"+catalog_sql(forward)+
       "\nROLLBACK;",'Read-only release prerequisites')

def data_state(psql, normalized=True):
    expressions=[]
    for table in CORE:
        row='to_jsonb(r)'
        if normalized and table=='public.coach_notes_secure':row+=" - 'revision'"
        expressions.append(f"(SELECT concat(count(*),':',md5(coalesce(string_agg(md5(({row})::text),'' ORDER BY md5(({row})::text)),''))) FROM {table} r)")
    return pg(psql,"SET statement_timeout='40s'; SELECT jsonb_build_array("+','.join(expressions)+');','Database integrity fingerprints')

def backup_pick(m):
    names=sorted((p.name for p in BACKUPS.iterdir() if re.fullmatch(r'db-\d{8}T\d{6}Z-\d+',p.name)),reverse=True)
    need(bool(names),'No encrypted production backup available')
    digest,_=m.backup(BACKUPS,names[0],max_age=24)
    return names[0],digest

def check_sandbox(dx, live_id):
    d=json.loads(run('docker','inspect',dx[3]))[0]
    need(not d['Id'].startswith(live_id) and d['HostConfig']['NetworkMode']=='none'
         and d['Config']['Labels']['purefunction.acceptance']==dx[3]
         and not d['HostConfig'].get('PortBindings') and not d['HostConfig'].get('Binds')
         and d['State']['Running'],'Isolated DB identity guard failed')

def expect_replay_refused(psql, forward):
    result=pg_result(psql,forward)
    need(result.returncode!=0 and error_code(result.stderr)=='55000'
         and b'Coach collaboration is already applied; never replay this release' in result.stderr,
         'Unexpected result from exact migration replay')

def rehearsal(m):
    manifest,sql=artifact_bytes(); forward,rollback=(sql[name] for name in SQL_HASHES)
    before,_=live_ready(m); ident,live=live_psql(m)
    read_guard(live,forward); resources()
    need(shutil.which('age') and shutil.which('docker'),'Existing backup recovery tools unavailable')
    need(IDENTITY.stat().st_mode & 0o077==0,'Recovery identity is not private')
    name,digest=backup_pick(m); folder=BACKUPS/name
    image=json.loads(run('docker','inspect',ident))[0]['Image']
    need(re.fullmatch(r'sha256:[0-9a-f]{64}',image),'Live database cached image unidentified')
    previous=STATE/'rehearsal.json'
    if previous.exists():
        prior=read_record(previous)
        if prior.get('status')=='REHEARSAL_PASS' and prior.get('backup_manifest')==digest and prior.get('frontend')==manifest:
            say('RESULT: existing exact rehearsal receipt verified: '+digest);return
    say('CHECK: authenticate and restore database, Auth roles and Storage into disposable resources')
    with tempfile.TemporaryDirectory(prefix='pf-collab-16ebf11-',dir='/var/tmp') as work:
        storage=restore_storage(folder,Path(work)/'storage')
        with scratch_db(ident,image) as (dx,dbopt,psql0):
            psql=psql0+['-v','VERBOSITY=verbose','-d','postgres']
            check_sandbox(dx,ident)
            restore_roles(psql0,folder)
            pipe_checked([age_argv(folder/'database.dump.age'),dx+['pg_restore',*dbopt,'-d','template1','--create','--exit-on-error']])
            counts=inventory_from_archive(dx,folder)
            checks=[]
            for (schema,table),count in sorted(counts.items()):
                need(re.fullmatch(r'[a-z0-9_]+',schema) and re.fullmatch(r'[a-z0-9_]+',table),'Unexpected archive identifier')
                checks.append(f'(SELECT count(*)={count} FROM ONLY "{schema}"."{table}")')
            need(pg(psql,'SET statement_timeout=\'45s\'; SELECT '+' AND '.join(checks)+';','Restore row counts')==b't',
                 'Restored application/Auth/Storage row counts differ')
            initial=data_state(psql)
            check_sandbox(dx,ident)
            pg(psql,forward,'Exact staged forward SQL')
            need(data_state(psql)==initial,'Application, Auth or Storage data changed during exact migration')
            expect_replay_refused(psql,forward)
            say('PASS: exact migration, existing data fingerprints and duplicate replay guard')
            run_collab_checks(psql)
            say('PASS: coach permission, shared client, goals and limitations, attribution and private Realtime outbox checks')
            migrated=data_state(psql,False)
            pg(psql,rollback,'Exact staged rollback SQL')
            need(data_state(psql,False)==migrated and db_mode(psql)=='retained','Rollback altered restored or newly written rows')
            expect_replay_refused(psql,forward)
            need(data_state(psql,False)==migrated and db_mode(psql)=='retained','Post-rollback replay changed data or schema')
            say('PASS: data-preserving rollback; exact package refusal after retained revision verified')
    need(dbid()==ident,'Live DB container identity changed during rehearsal')
    end,_=live_ready(m)
    need(end==before,'Live frontend changed during rehearsal')
    read_guard(live,forward)
    m.backup(BACKUPS,name,expected=digest,max_age=24)
    record(previous,{'status':'REHEARSAL_PASS','backup':name,'backup_manifest':digest,'frontend':manifest,
                     'config':sha(before),'sql':SQL_HASHES,'restored_tables':len(counts),'storage_files':storage[0],
                     'storage_bytes':storage[1],'private_realtime':'OUTBOX_POLICY_PASS',
                     'websocket_evidence':'GitHub Actions 48955021959','rollback_replay':'REFUSED_55000'})
    say('RESULT: COLLABORATION_REHEARSAL_PASS '+SHA+'; live baseline unchanged')

def run_collab_checks(psql):
    org,head=pg(psql,"""SELECT m.organization_id||' '||m.user_id FROM public.org_members m
      JOIN auth.users u ON u.id=m.user_id
      JOIN private.settings s ON s.key='coach_email' AND lower(s.value)=lower(u.email)
      WHERE m.org_role='owner' AND m.deactivated_at IS NULL AND u.email_confirmed_at IS NOT NULL;""",
      'Restored Head Coach identity').decode().split()
    org=str(uuid.UUID(org));head=str(uuid.UUID(head))
    assigned,primary,athlete,foreign,foreign_org=[str(uuid.uuid4()) for _ in range(5)]
    key='pf-drill-'+secrets.token_hex(10)
    client=key+'-client'
    emails={name:key+'-'+name+'@example.invalid' for name in ('assigned','primary','client','foreign')}
    seeds=f"""BEGIN;
    INSERT INTO public.organizations(id,name) VALUES('{foreign_org}','Synthetic recovery tenant');
    INSERT INTO private.coach_allowlist(email) VALUES ('{emails['assigned']}'),('{emails['primary']}'),('{emails['foreign']}')
      ON CONFLICT(email) DO NOTHING;
    INSERT INTO auth.users(id,aud,role,email,email_confirmed_at,created_at,updated_at) VALUES
      ('{assigned}','authenticated','authenticated','{emails['assigned']}',now(),now(),now()),
      ('{primary}','authenticated','authenticated','{emails['primary']}',now(),now(),now()),
      ('{athlete}','authenticated','authenticated','{emails['client']}',now(),now(),now()),
      ('{foreign}','authenticated','authenticated','{emails['foreign']}',now(),now(),now());
    INSERT INTO public.profiles(id,role,display_name) VALUES
      ('{assigned}','coach','Trainer A'),('{primary}','coach','Trainer B'),('{foreign}','coach','Other trainer')
      ON CONFLICT(id) DO UPDATE SET role=excluded.role,display_name=excluded.display_name;
    INSERT INTO public.org_members(user_id,organization_id,org_role) VALUES
      ('{assigned}','{org}','trainer'),('{primary}','{org}','trainer'),('{foreign}','{foreign_org}','owner')
      ON CONFLICT(user_id) DO NOTHING;
    SELECT set_config('request.jwt.claim.sub','{primary}',true);
    INSERT INTO public.clients(id,email,coach_id,data,organization_id) VALUES
      ('{client}','{emails['client']}','{primary}','{{"name":"Synthetic recovery client"}}','{org}');
    INSERT INTO public.coach_client_assignments(coach_id,client_id,assignment_role)
      VALUES('{primary}','{client}','primary') ON CONFLICT(coach_id,client_id) DO NOTHING;
    SELECT set_config('request.jwt.claim.sub','',true);
    INSERT INTO public.profiles(id,role,display_name,client_id) VALUES
      ('{athlete}','client','Synthetic recovery client','{client}')
      ON CONFLICT(id) DO UPDATE SET role=excluded.role,display_name=excluded.display_name,client_id=excluded.client_id;
    INSERT INTO public.workouts(id,client_id,date,data) VALUES
      ('{key}-workout','{client}',current_date,'{{"status":"planned","blocks":[],"title":"Synthetic restore drill"}}');
    COMMIT;
    """
    pg(psql,seeds,'Synthetic isolated account fixtures')
    replacements={
        '00000000-0000-4000-8000-000000000001':head,
        '00000000-0000-4000-8000-000000000002':assigned,
        '00000000-0000-4000-8000-000000000003':primary,
        '00000000-0000-4000-8000-000000000005':athlete,
        'ba000000-0000-0000-0000-000000000002':foreign,
        "INSERT INTO private.coach_allowlist VALUES ('other-trainer@example.test');":"",
        "'client-b'":repr(client),"'wo-b-1'":repr(key+'-workout'),"'collab-note'":repr(key+'-note'),
        "'after-revoke'":repr(key+'-after-revoke'),"'direct-write'":repr(key+'-direct'),
        # Supabase realtime.send can append an opaque UUID to each payload.
        "(payload - ARRAY['table','operation','client_id'])<>'{}'":
        "((payload - ARRAY['table','operation','client_id','id'])<>'{}' OR "
        "(payload ? 'id' AND payload->>'id' !~ '^[0-9a-f-]{36}$'))",
    }
    need(all(old in QA for old in replacements),'Pinned QA adapter source differs')
    qa=re.sub('|'.join(re.escape(old) for old in replacements),lambda match: replacements[match[0]],QA)
    pg(psql,qa,'Restored access, notes and Realtime authorization fixture')
    topic_test=f"""BEGIN;
    SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claim.sub','{assigned}',true);
    SELECT set_config('realtime.topic','user:{athlete}',true);
    DO $$ BEGIN IF EXISTS(SELECT FROM realtime.messages WHERE topic='user:{athlete}' AND payload->>'client_id'='{client}')
    THEN RAISE EXCEPTION 'Another user topic is readable'; END IF; END $$;
    SELECT set_config('realtime.topic','user:{assigned}',true);
    DO $$ BEGIN IF NOT EXISTS(SELECT FROM realtime.messages WHERE topic='user:{assigned}' AND payload->>'client_id'='{client}')
    THEN RAISE EXCEPTION 'Own private topic is unavailable'; END IF; END $$;
    ROLLBACK;"""
    pg(psql,topic_test,'Private Realtime own/foreign topic RLS')

def db_mode(psql):
    res=pg(psql,"""BEGIN READ ONLY; SET LOCAL statement_timeout='10s';
    WITH c AS (SELECT
      (to_regprocedure('public.pf_list_client_coach_access(text)') IS NOT NULL)::int+
      (to_regprocedure('public.pf_set_client_coach_access(text,uuid,text,text)') IS NOT NULL)::int+
      (to_regprocedure('public.pf_write_coach_note(text,text,bigint,text,boolean,boolean)') IS NOT NULL)::int AS apis,
      EXISTS (SELECT FROM pg_attribute WHERE attrelid='public.coach_notes_secure'::regclass AND attname='revision' AND NOT attisdropped) AS rev,
      has_table_privilege('authenticated','public.coach_notes_secure','INSERT') AS legacy,
      (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgenabled='O' AND tgname IN
        ('collaboration_assignments_live','collaboration_context_live','collaboration_notes_live','collaboration_note_revision')) AS live)
    SELECT CASE WHEN apis=3 AND rev AND NOT legacy AND live=4 THEN 'applied'
      WHEN apis=0 AND legacy AND live=0 THEN CASE WHEN rev THEN 'retained' ELSE 'baseline' END ELSE 'unknown' END FROM c;
    ROLLBACK;""",'Database release-state guard')
    return res.decode()

def put_frontend(m, selected, old_manifest):
    combined=dict(selected)
    for n,d in old_manifest.items():
        if n.startswith('assets/'):
            need(n not in combined or combined[n]==d,'Prior hashed asset collision')
            combined.setdefault(n,d)
    if not NEW.exists():
        with tempfile.TemporaryDirectory(prefix='.pf-collaboration-16ebf11-',dir='/var/www') as tmp:
            src=Path(tmp)/'artifact';src.mkdir(mode=0o755)
            for n,d in combined.items():
                data=((STAGE/'candidate' if n in selected else OLD)/n).read_bytes()
                need(sha(data)==d,'Frontend artifact changed during copy')
                f=src/n;f.parent.mkdir(parents=True,exist_ok=True);f.write_bytes(data);f.chmod(0o644)
            for p in [src,*[p for p in src.rglob('*') if p.is_dir()]]:p.chmod(0o755)
            tree(src,combined,True)
            need(not NEW.exists(),'Candidate destination changed')
            src.rename(NEW)
    tree(NEW,combined,True)

V2_JOURNAL='activation.json'
V3_JOURNAL='activation-v3.json'
V4_JOURNAL='activation-v4.json'
V5_JOURNAL='activation-v5.json'
V2_FILE='worker-v2.py'
V5_PROOF='preflight-v5.json'
SERVER_NAME='app.pure-function.com'
NGINX='/usr/sbin/nginx'
ORIGIN_PATHS=('/','/auth/v1/settings','/rest/v1/','/storage/v1/','/functions/v1/','/realtime/v1/websocket')

def recovered_receipt():
    old=STATE/V2_JOURNAL
    receipt=read_record(old)
    need(receipt.get('status')=='RECOVERED_BASELINE' and receipt.get('database')=='baseline',
         'V4_BASELINE_RECOVERY_RECEIPT')
    need(not os.path.lexists(STATE/V3_JOURNAL),'V5_UNEXPECTED_V3_ACTIVATION_JOURNAL')
    need(not os.path.lexists(STATE/V4_JOURNAL),'V5_UNEXPECTED_V4_ACTIVATION_JOURNAL')
    return receipt,sha_file(old)

# The pinned helper renders two token-gated virtual hosts. Nginx syntax is
# compared structurally, and only the two verified variable tokens are changed.
TOKEN_PATTERN=re.compile(rb'''[ \t\r\n]+|\#[^\r\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[{};()]|(?:\\.|\$\{[A-Za-z0-9_]+\}|[^\s{};()#"'])+''')

def nginx_tokens(source):
    need(isinstance(source,bytes) and b'\x00' not in source,'V5_NGINX_INPUT')
    tokens=[];end=0
    for item in TOKEN_PATTERN.finditer(source):
        need(item.start()==end,'V5_NGINX_LEXER')
        end=item.end()
        if not item[0].isspace():tokens.append((item[0],item.start(),end))
    need(end==len(source),'V5_NGINX_LEXER_EOF')
    return tokens

def gate_token(m):
    token=m.GATE_TOKEN
    need(isinstance(token,str) and bool(re.fullmatch('[a-f0-9]{64}',token)),'V5_PROTECTED_GATE_TOKEN')
    return token.encode()

def structural_gate(m,raw,normalize=False):
    token=gate_token(m)
    body=m.GATE_BODY
    need(isinstance(body,bytes) and bool(re.fullmatch(rb'[A-Za-z0-9 -]{1,80}',body)),
         'V5_PROTECTED_GATE_BODY')
    baseline=[part[0] for part in nginx_tokens(raw)]
    var=b'$pf_cutover_gate'
    need(not any(var in x or b'$http_x_pf_cutover' in x for x in baseline),'V5_ALREADY_GATED')
    rendered=m.gated(raw)
    parts=nginx_tokens(rendered)
    values=[part[0] for part in parts]
    expected=[b'set',var,b'"$remote_addr:$http_x_pf_cutover"',b';',
              b'if',b'(',var,b'!=',b'"127.0.0.1:'+token+b'"',b')',b'{',
              b'return',b'503',b'"'+body+b'"',b';',b'}']
    original=[];changes=[];parents=[];declaration=[]
    i=0;count=0
    while i<len(values):
        value=values[i]
        if value.startswith(b'#'):
            original.append(value);i+=1;continue
        if value==b'set' and i+1<len(values) and values[i+1]==var:
            prev=[part for part in original if not part.startswith(b'#')]
            need(parents and parents[-1]==b'server'
                 and prev[-3:]==[b'server_name',SERVER_NAME.encode(),b';']
                 and values[i:i+len(expected)]==expected,'V5_RENDERER_GATE_STRUCTURE')
            _,start,end=parts[i+2]
            changes.append((start,end,b'"$realip_remote_addr:$http_x_pf_cutover"'))
            if normalize:
                _,start,end=parts[i+8]
                changes.append((start,end,b'"127.0.0.1:'+b'0'*64+b'"'))
            i+=len(expected);count+=1;continue
        original.append(value)
        if value==b'{':
            parents.append(declaration[0] if declaration else b'')
            declaration=[]
        elif value==b'}':
            need(bool(parents),'V5_NGINX_UNBALANCED')
            parents.pop();declaration=[]
        elif value==b';':declaration=[]
        else:declaration.append(value)
        i+=1
    need(count==2 and not parents and original==baseline,'V5_RENDERER_UNRELATED_CHANGE_OR_GATE_COUNT')
    for start,end,replacement in reversed(changes):
        rendered=rendered[:start]+replacement+rendered[end:]
    return rendered

def gate_config(m,raw):
    return structural_gate(m,raw)

def gate_fingerprint(m,raw):
    # Binding the preflight to the config and exact helper does not require
    # keeping the helper's process-specific credential in a public receipt.
    return sha(structural_gate(m,raw,normalize=True))

def release_gate_probe(m, root, *, wait=False):
    deadline=time.monotonic()+18
    while True:
        try:
            m.blocked_probe('/','127.0.0.1')
            m.blocked_probe('/',m.IP)
            break
        except m.Hold:
            if not wait or time.monotonic()>=deadline:raise
            time.sleep(1)
    for path in ORIGIN_PATHS[1:]:m.blocked_probe(path,m.IP)
    for path in ('/','/sw.js','/manifest.webmanifest'):
        need(m.curl(path,private=True)==(root/path.lstrip('/') if path!='/' else root/'index.html').read_bytes(),
             'V5_PRIVATE_ASSET '+path)
    m.api_smoke(private=True)
    m.boundary()

def reload_drained(m, raw, root):
    master=m.master_identity()
    previous=set(m.worker_generation(master))
    need(previous,'V5_NO_INITIAL_NGINX_WORKERS')
    original=m.gate_probe;retire=m.retire_old_workers
    try:
        # The stock helper hard-codes the acaa89b rollback webroot. Keep its
        # reload implementation but bind checks to the actual release webroot.
        m.gate_probe=lambda wait=False:release_gate_probe(m,root,wait=wait)
        def refuse_retirement(*_):
            raise Stop('V5_OLD_WORKERS_DID_NOT_DRAIN')
        m.retire_old_workers=refuse_retirement
        m.change_config(raw,drain=True)
    finally:
        m.gate_probe=original;m.retire_old_workers=retire
    current=m.worker_generation(master)
    need(any(k not in previous and not v for k,v in current.items())
         and not (set(current)&previous),'V5_PREVIOUS_GENERATION_STILL_SERVING')

def verify_gate(m, expected_config, root):
    need(m.CFG.read_bytes()==expected_config,'V5_EFFECTIVE_GATE_FILE')
    checkpoint('GATE_HTTP_AND_PRIVATE_AUTH_REST',lambda:release_gate_probe(m,root))

def checkpoint(name, callback):
    say('CHECK: '+name)
    try:value=callback()
    except Exception as error:
        detail=str(error)
        safe=(isinstance(error,Stop) and bool(re.fullmatch(r'V[45]_[A-Z0-9_]+(?: [A-Za-z0-9/_.= -]{1,140})?',detail)))
        raise Stop(name+' / '+(detail if safe else type(error).__name__)) from error
    say('PASS: '+name)
    return value

def tls_status(path,source,port=443,certificate=None,spoof=False,credential=None):
    need(path in ORIGIN_PATHS and source in ('127.0.0.1','127.0.0.2'),'V4_INVALID_PROBE')
    args=['/usr/bin/curl','-q','--ipv4','--noproxy','*','--http1.1',
          '--silent','--show-error','--connect-timeout','3','--max-time','8',
          '--interface',source,'--resolve',f'{SERVER_NAME}:{port}:127.0.0.1',
          '--output','/dev/null','--write-out','%{http_code}']
    if certificate:args+=['--cacert',str(certificate)]
    if spoof:args+=['-H','X-Real-IP: 127.0.0.1','-H','X-Forwarded-For: 127.0.0.1']
    data=None
    if credential is not None:
        need(bool(re.fullmatch(rb'[a-f0-9]{64}',credential)),'V5_INVALID_PROBE_CREDENTIAL')
        args+=['--config','-'];data=b'header = "X-PF-Cutover: '+credential+b'"\n'
    try:return run(*args,f'https://{SERVER_NAME}:{port}{path}',input=data,timeout=10).decode()
    except sp.CalledProcessError as error:
        raise Stop(f'V4_HTTPS_TRANSPORT {path} curl_exit={error.returncode}') from None
    except sp.TimeoutExpired:
        raise Stop(f'V4_HTTPS_TIMEOUT {path}') from None

def sandbox_nginx(m, nginx=NGINX, lifecycle=None):
    # The real binary is exercised on a private high port under an exclusive
    # prefix. No production config, PID, cert, database or upstream is used.
    with tempfile.TemporaryDirectory(prefix='pf-v4-nginx-') as tmp:
        root=Path(tmp)
        for directory in ('body','proxy','fastcgi','uwsgi','scgi'): (root/directory).mkdir()
        cert=root/'cert.pem';key=root/'key.pem'
        run('/usr/bin/openssl','req','-x509','-newkey','rsa:2048','-nodes','-days','1',
            '-keyout',str(key),'-out',str(cert),'-subj','/CN='+SERVER_NAME,
            '-addext','subjectAltName=DNS:'+SERVER_NAME,timeout=20)
        with socket.socket() as tls_listener, socket.socket() as http_listener:
            tls_listener.bind(('127.0.0.1',0));port=tls_listener.getsockname()[1]
            http_listener.bind(('127.0.0.1',0));http_port=http_listener.getsockname()[1]
        config=root/'nginx.conf';pid=root/'nginx.pid';error=root/'error.log'
        prefix=f"""pid {pid};
error_log {error} notice;
worker_processes 1;
worker_shutdown_timeout 5s;
events {{ worker_connections 32; }}
http {{
  access_log off;
  client_body_temp_path {root}/body;
  proxy_temp_path {root}/proxy;
  fastcgi_temp_path {root}/fastcgi;
  uwsgi_temp_path {root}/uwsgi;
  scgi_temp_path {root}/scgi;
  server {{
    listen 127.0.0.1:{http_port};
    server_name {SERVER_NAME};
    location / {{ return 200 'http'; }}
  }}
  server {{
    listen 127.0.0.1:{port} ssl;
    server_name {SERVER_NAME};
    ssl_certificate {cert};
    ssl_certificate_key {key};
    set_real_ip_from 127.0.0.2;
    real_ip_header X-Real-IP;
    location / {{ return 200 'baseline'; }}
    location /auth/v1/settings {{ return 200 '{{"disable_signup":true}}'; }}
    location /rest/v1/clients {{ return 200 '[]'; }}
    location /rest/v1/ {{ return 200 'rest'; }}
    location /realtime/v1/websocket {{ return 200 'realtime'; }}
  }}
}}
""".encode()
        gated=gate_config(m,prefix)
        cmd=[nginx,'-p',str(root)+'/', '-c',str(config)]
        config.write_bytes(prefix)
        run(*cmd,'-t',timeout=10)
        proc=sp.Popen(cmd+['-g','daemon off;'],stdout=sp.DEVNULL,stderr=sp.DEVNULL)
        try:
            def wait_probe():
                for _ in range(30):
                    need(proc.poll() is None,'V4_SANDBOX_NGINX_EXITED')
                    try:
                        if tls_status('/','127.0.0.1',port,cert)=='200':return
                    except (Stop,OSError,sp.SubprocessError):pass
                    time.sleep(.15)
                raise Stop('V4_SANDBOX_HTTPS_START')
            def worker_pids():
                children=sp.run(['/usr/bin/ps','--ppid',str(proc.pid),'-o','pid='],
                                stdout=sp.PIPE,stderr=sp.DEVNULL,timeout=5)
                need(children.returncode in (0,1),'V4_SANDBOX_WORKER_INVENTORY')
                return set(children.stdout.split())
            def switch(raw):
                old=worker_pids();need(bool(old),'V4_SANDBOX_OLD_WORKER')
                config.write_bytes(raw);run(*cmd,'-t',timeout=10)
                proc.send_signal(signal.SIGHUP)
                for _ in range(60):
                    new=worker_pids()
                    if new-old and not (new&old):return
                    time.sleep(.1)
                raise Stop('V4_SANDBOX_WORKER_DRAIN')
            wait_probe()
            credential=gate_token(m)
            switch(m.gated(prefix))
            need(tls_status('/','127.0.0.2',port,cert,spoof=True,credential=credential)=='200','V5_SANDBOX_REAL_IP_CONTROL')
            switch(gated)
            for path in ORIGIN_PATHS:
                need(tls_status(path,'127.0.0.2',port,cert)=='503','V5_SANDBOX_RESTRICTED '+path)
                need(tls_status(path,'127.0.0.2',port,cert,spoof=True,credential=credential)=='503','V5_SANDBOX_SPOOF '+path)
                need(tls_status(path,'127.0.0.1',port,cert)=='503','V5_SANDBOX_UNAUTH_LOOPBACK '+path)
                need(tls_status(path,'127.0.0.1',port,cert,credential=credential)=='200','V5_SANDBOX_AUTH_LOOPBACK '+path)
            status=run('/usr/bin/curl','-q','--noproxy','*','--silent','--output','/dev/null',
                      '--write-out','%{http_code}',f'http://127.0.0.1:{http_port}/',
                      '-H','Host: '+SERVER_NAME,timeout=10).strip()
            need(status==b'503','V5_SANDBOX_HTTP_GATE')
            switch(prefix)
            for path in ORIGIN_PATHS:
                need(tls_status(path,'127.0.0.2',port,cert)=='200','V4_SANDBOX_ROLLBACK '+path)
            if lifecycle is not None:lifecycle(config,prefix,port,cert,switch,worker_pids)
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:proc.wait(timeout=8)
                except sp.TimeoutExpired:proc.kill();proc.wait(timeout=8)
    say('PASS: real Nginx syntax, worker transitions, TLS, spoof rejection, local routes and rollback')

def current_baseline(m):
    selected,sql=artifact_bytes()
    before,old_manifest=live_ready(m)
    receipt=read_record(STATE/'rehearsal.json')
    age=dt.datetime.now(dt.timezone.utc)-dt.datetime.fromisoformat(receipt['utc'])
    need(receipt.get('status')=='REHEARSAL_PASS' and receipt.get('sql')==SQL_HASHES
         and receipt.get('config')==sha(before) and receipt.get('frontend')==selected
         and dt.timedelta(0)<=age<=dt.timedelta(hours=24),'V4_REHEARSAL_BASELINE_OR_AGE')
    _,psql=live_psql(m)
    read_guard(psql,sql['contabo-collaboration-release.sql'])
    need(db_mode(psql)=='baseline','V4_DATABASE_BASELINE')
    m.backup(BACKUPS,receipt['backup'],expected=receipt['backup_manifest'],max_age=24)
    return before,old_manifest,selected,sql,receipt

def preflight():
    path_guard()
    fd=lock()
    try:
        check_idle()
        check_scratch_absent()
        _,prior=recovered_receipt()
        need(not os.path.lexists(STATE/V5_JOURNAL),'V4_ATTEMPT_ALREADY_RECORDED')
        m=get_tool()
        before,_,selected,_,proof=checkpoint('LIVE_BASELINE_READ_ONLY',lambda:current_baseline(m))
        rerender=gate_fingerprint(m,before)
        candidate=gate_fingerprint(m,config_new(before))
        checkpoint('ISOLATED_NGINX_AND_HTTPS',lambda:sandbox_nginx(m))
        record(STATE/V5_PROOF,{'status':'V5_PREFLIGHT_PASS','recovered_sha256':prior,
            'baseline_sha256':sha(before),'gate_sha256':rerender,'candidate_gate_sha256':candidate,
            'backup_manifest':proof['backup_manifest'],'frontend':selected,'sql':SQL_HASHES,
            'nginx_sha256':sha_file(Path(NGINX))})
        say('RESULT: V5_PREFLIGHT_PASS')
    finally:os.close(fd)

def retry_authorization():
    _,prior=recovered_receipt()
    need(not os.path.lexists(STATE/V5_JOURNAL),'V4_ATTEMPT_ALREADY_RECORDED')
    proof=read_record(STATE/V5_PROOF)
    age=dt.datetime.now(dt.timezone.utc)-dt.datetime.fromisoformat(proof['utc'])
    need(proof.get('status')=='V5_PREFLIGHT_PASS' and proof.get('recovered_sha256')==prior
         and proof.get('sql')==SQL_HASHES and proof.get('nginx_sha256')==sha_file(Path(NGINX))
         and dt.timedelta(0)<=age<=dt.timedelta(minutes=30),'V4_PREFLIGHT_BINDING_OR_AGE')
    return prior,proof

def set_activation(status, **kwargs):
    record(STATE/V5_JOURNAL,{'status':status,**kwargs});say('STATE: '+status)

def restore_after_failure(m):
    receipt=read_record(STATE/V5_JOURNAL)
    if receipt['status'] not in PHASES:
        return
    old=STATE/'nginx.before.v5';new=STATE/'nginx.candidate.v5'
    need(protected(old) and protected(new) and sha_file(old)==receipt['before'] and sha_file(new)==receipt['after'],
         'Recovery config hash mismatch')
    credential=STATE/'gate-token.v5'
    need(protected(credential) and sha_file(credential)==receipt['gate_token_sha256'],'V5_RECOVERY_GATE_TOKEN')
    m.GATE_TOKEN=credential.read_text()
    gate_token(m)
    before=old.read_bytes();after=new.read_bytes()
    current=m.CFG.read_bytes()
    if current not in (before,after):
        need(current in (gate_config(m,before),gate_config(m,after)),'Unexpected Nginx config; recovery held')
    _,psql=live_psql(m);state=db_mode(psql)
    need(state in ('baseline','retained','applied'),'Database state ambiguous; leave release on hold')
    if state=='applied':
        need(receipt['status']!='GATING','Database changed before this release started its migration')
        # Keep the prior frontend selected behind the gate while restoring legacy API grants.
        reload_drained(m,gate_config(m,before),OLD)
        stable=STATE/'rollback.v5.sql'
        need(protected(stable) and sha_file(stable)==SQL_HASHES['coach_collaboration_rollback.sql'],'Recovery SQL hash mismatch')
        pg(psql,stable.read_bytes(),'Data-preserving recovery SQL')
        need(db_mode(psql)=='retained','Recovery did not restore legacy contract')
    if m.CFG.read_bytes()!=before:
        m.change_config(before)
    ready(m,OLD,before)
    set_activation('RECOVERED_BASELINE',database=db_mode(psql),prior_sha256=receipt.get('prior_sha256'))
    say('RESULT: previous frontend restored; preserved rows remain on the live database')

def activate(m, authorization):
    prior,proof=authorization
    before,old_manifest,selected,sql,rehearsal_proof=current_baseline(m)
    after=config_new(before)
    forward,rollback=(sql[name] for name in SQL_HASHES)
    _,psql=live_psql(m)
    need(proof['baseline_sha256']==sha(before) and proof['frontend']==selected
         and proof['backup_manifest']==rehearsal_proof['backup_manifest']
         and proof['gate_sha256']==gate_fingerprint(m,before)
         and proof['candidate_gate_sha256']==gate_fingerprint(m,after)
         and sha_file(STATE/V2_JOURNAL)==prior,'V4_PREFLIGHT_ARTIFACT_DRIFT')
    put_frontend(m,selected,old_manifest)
    for name,raw in [('nginx.before.v5',before),('nginx.candidate.v5',after),('rollback.v5.sql',rollback)]:
        m.write_atomic(STATE/name,raw)
    secret=gate_token(m)
    m.write_atomic(STATE/'gate-token.v5',secret)
    ident={'before':sha(before),'after':sha(after),'prior_sha256':prior,'gate_token_sha256':sha(secret)}
    try:
        set_activation('GATING',**ident)
        gated_before=checkpoint('GATE_RENDER_BASELINE',lambda:gate_config(m,before))
        checkpoint('GATE_NGINX_RELOAD_AND_DRAIN',lambda:reload_drained(m,gated_before,OLD))
        verify_gate(m,gated_before,OLD)
        set_activation('MIGRATING',**ident)
        checkpoint('PINNED_SQL_CONTRACT',lambda:pg(psql,forward,'Exact staged production SQL'))
        need(db_mode(psql)=='applied','V4_CANDIDATE_DATABASE_CONTRACT')
        set_activation('SWITCHING',**ident)
        gated_candidate=gate_config(m,after)
        checkpoint('CANDIDATE_GATED_RELOAD',lambda:reload_drained(m,gated_candidate,NEW))
        verify_gate(m,gated_candidate,NEW)
        set_activation('VERIFYING',**ident)
        m.change_config(after)
        checkpoint('CANDIDATE_PUBLIC_HTTPS_AND_API',lambda:ready(m,NEW,after))
        set_activation('ACTIVATED',backup_manifest=rehearsal_proof['backup_manifest'],prior_sha256=prior)
        say('RESULT: COLLABORATION_ACTIVATED '+SHA)
    except BaseException:
        restore_after_failure(m)
        raise

def acquire_lock(path):
    fd=os.open(path,os.O_NOFOLLOW|os.O_CREAT|os.O_WRONLY,0o600)
    try:
        info=os.fstat(fd)
        need(info.st_uid==os.geteuid() and stat.S_ISREG(info.st_mode) and not info.st_mode&0o022,
             'Release lock is not protected')
        fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        return fd
    except BaseException:
        os.close(fd)
        raise

def lock():
    need(secure_dir(PLAN),'Existing protected cutover directory unavailable')
    return acquire_lock(PLAN/'cutover.lock')

def activation_absent():
    need(not os.path.lexists(STATE/'activation.json'),'Existing activation journal found; use status only')

def check_idle():
    active=run('/usr/bin/systemctl','list-units','--state=active,activating,deactivating,reloading',
               '--plain','--no-legend','pf-collab-16ebf11-*.service',timeout=10)
    jobs=run('/usr/bin/systemctl','list-jobs','--plain','--no-legend',timeout=10)
    need(not active.strip() and not re.search(rb'\bpf-collab-16ebf11-[a-z0-9-]+\.service\b',jobs),
         'Existing release task still running or queued')

def check_scratch_absent():
    need(not scratch_container_ids(),'Existing isolated recovery container found; inspect before retry')

def install_worker(data):
    for old,digest in ((STATE/'worker.py',PRIOR_WORKER_SHA),(STATE/V2_FILE,V2_WORKER_SHA),(STATE/'worker-v3.py',V3_WORKER_SHA),(STATE/'worker-v4.py',V4_WORKER_SHA)):
        if os.path.lexists(old):
            need(protected(old) and sha_file(old)==digest,'Existing worker differs from its pinned version')
    target=STATE/'worker-v5.py'
    if os.path.lexists(target):
        need(protected(target) and target.read_bytes()==data,'Protected v5 worker differs')
    else:
        # Publish only a fully written file. Keep the original worker intact.
        with tempfile.NamedTemporaryFile(prefix='.worker-v5-',dir=STATE) as tmp:
            tmp.write(data);tmp.flush();os.fsync(tmp.fileno())
            os.link(tmp.name,target,follow_symlinks=False)
        fd=os.open(STATE,os.O_DIRECTORY)
        try:os.fsync(fd)
        finally:os.close(fd)
    return target

def path_guard():
    need(os.geteuid()==0 and socket.gethostname().split('.')[0]=='vmi3804544' and secure_dir(STATE),
         'Unexpected operator host or private state')

def plan_run(mode):
    path_guard()
    fd=lock()
    try:
        if mode=='recover':
            receipt=STATE/V5_JOURNAL
            if not receipt.exists() or read_record(receipt)['status'] not in PHASES:
                return
            restore_after_failure(get_tool())
        elif mode=='retry':
            check_scratch_absent()
            authorization=retry_authorization()
            activate(get_tool(),authorization)
        else:raise Stop('Unknown worker mode')
    finally:os.close(fd)

def launch(mode):
    need(os.geteuid()==0 and os.environ.get('SUDO_USER')=='armin' and socket.gethostname().split('.')[0]=='vmi3804544',
         'Unexpected privileged operator or host')
    path_guard()
    if mode=='preflight':
        preflight();return
    if mode=='status':
        for name in ('rehearsal.json',V2_JOURNAL,V3_JOURNAL,V4_JOURNAL,V5_JOURNAL):
            p=STATE/name
            if p.exists():
                r=read_record(p)
                say(name+': '+r['status']+(' / '+r['database'] if 'database' in r else ''))
        return
    need(mode=='retry','Unknown operation')
    dispatch=acquire_lock(STATE/'launcher.lock')
    try:launch_idle(mode)
    finally:os.close(dispatch)

def launch_idle(mode):
    data=globals().get('WORKER_BYTES') or Path(__file__).read_bytes()
    fd=lock()
    try:
        check_idle()
        check_scratch_absent()
        retry_authorization()
        target=install_worker(data)
        unit='pf-collab-16ebf11-retry-'+secrets.token_hex(4)+'.service'
    finally:os.close(fd)
    cmd=['/usr/bin/systemd-run','--unit='+unit,'--wait','--property=Type=exec',
         '--property=RuntimeMaxSec='+'480',
         '--property=TimeoutStopSec=130','--property=UMask=0077','--property=Nice=10']
    if mode=='retry':
        cmd+=['--property=ExecStopPost=/usr/bin/python3 -I -u '+str(target)+' worker recover']
    cmd+=['/usr/bin/python3','-I','-u',str(target),'worker',mode]
    with sp.Popen(cmd,stdout=sp.DEVNULL,stderr=sp.DEVNULL,start_new_session=True) as unit_process:
        # Only the bounded worker logs are printed. Waiting SSH is disposable.
        time.sleep(1)
        seen=0
        while True:
            logs=run('/usr/bin/journalctl','-u',unit,'-o','cat','--no-pager','--quiet',timeout=15).decode(errors='replace').splitlines()
            if len(logs)>seen:
                for line in logs[seen:]:
                    if line.startswith(('PASS:','CHECK:','STATE:','HOLD:','RESULT:')):say(line)
                seen=len(logs)
            result=unit_process.poll()
            if result is not None:
                need(result==0,'Worker held; check its server-side state before another attempt')
                break
            time.sleep(3)

def recovery_regression_tests():
    from unittest.mock import patch
    # Use the shipped context manager and intercept Docker only. Assert Docker
    # never receives a removal command for the live ID or a mismatched label.
    scratch='b'*64
    live='a'*64
    image='sha256:'+'c'*64
    cases=('success','body_error','init_error','launch_ack_lost','wrong_label','already_gone')
    for case in cases:
        state={'name':None,'exists':False,'removed':0,'entered':False}
        failure=RuntimeError('Synthetic restore failure')
        def docker(*args,**opts):
            assert args[0]=='docker'
            if args[1]=='run':
                state['name']=args[args.index('--name')+1]
                assert args[args.index('--network')+1]=='none'
                assert '--pull=never' in args and '--rm' in args
                state['exists']=True
                if case=='launch_ack_lost':raise failure
                return scratch.encode()+b'\n'
            if args[1]=='ps':
                rows=[live+'\tlive-production']
                if state['exists']:rows.append(scratch+'\t'+state['name'])
                return ('\n'.join(rows)+'\n').encode()
            if args[1]=='inspect':
                if args[2]==live:return b'[{"Mounts":[]}]'
                assert args[2]==scratch
                label='unrelated' if case=='wrong_label' else state['name']
                return json.dumps([{'Id':scratch,'Name':'/'+state['name'],'Mounts':[],
                   'Config':{'Image':image,'Labels':{'purefunction.acceptance':label}},
                   'HostConfig':{'NetworkMode':'none','Binds':None,'PortBindings':None}}]).encode()
            if args[1]=='rm':
                assert args[2:]==('-f','-v',scratch)
                state['exists']=False
                state['removed']+=1
                return b''
            if args[1]=='exec':
                assert args[3]==state['name']
                if case=='init_error':raise failure
                return b't\n'
            raise AssertionError(args)
        try:
            with patch.dict(globals(),run=docker):
                with scratch_db(live,image) as (dx,options,psql):
                    state['entered']=True
                    assert dx==['docker','exec','-i',state['name']]
                    assert options==['-h','/tmp','-U','supabase_admin'] and psql[:4]==dx
                    if case=='body_error':raise failure
                    if case=='already_gone':state['exists']=False
            assert case in ('success','already_gone')
        except RuntimeError as err:
            assert err is failure and case in ('body_error','init_error','launch_ack_lost')
        except Stop as err:
            assert case=='wrong_label' and 'cleanup identity mismatch' in str(err)
        assert state['entered']==(case in ('success','body_error','already_gone'))
        assert state['removed']==(0 if case in ('wrong_label','already_gone') else 1)
        assert state['exists']==(case=='wrong_label')

    # Verify the archive producer is reaped if the downstream spawn fails.
    from unittest.mock import Mock
    from io import BytesIO
    fake_enc=Mock(stdout=BytesIO(b'private archive fixture'))
    fake_enc.poll.return_value=None
    with patch.object(sp,'Popen',side_effect=[fake_enc,FileNotFoundError('synthetic missing restore')]):
        try:
            inventory_from_archive(['synthetic'],Path('/unused'))
        except FileNotFoundError:
            pass
        else:raise AssertionError('Restore spawn failure was hidden')
    fake_enc.kill.assert_called_once()
    fake_enc.wait.assert_called_once_with(timeout=15)
    assert fake_enc.stdout.closed

    with tempfile.TemporaryDirectory() as tmp:
        state_dir=Path(tmp)
        old=state_dir/'worker.py';old.write_bytes(b'known shipped worker')
        def check_file(p):return regular(p) and p.stat().st_uid==os.geteuid()
        with patch.dict(globals(),STATE=state_dir,protected=check_file,PRIOR_WORKER_SHA=sha(old.read_bytes())):
            target=install_worker(b'corrected worker')
            assert target.name=='worker-v5.py' and target.read_bytes()==b'corrected worker'
            assert old.read_bytes()==b'known shipped worker'
            assert install_worker(b'corrected worker')==target
            def refuses(fn,reason):
                try:fn()
                except Stop as err:
                    assert reason in str(err),err
                else:raise AssertionError('Unsafe release state accepted')
            refuses(lambda:install_worker(b'unexpected bytes'),'v5 worker differs')
            old.write_bytes(b'unknown version')
            refuses(lambda:install_worker(b'corrected worker'),'pinned version')
            activation_absent()
            (state_dir/'activation.json').symlink_to(state_dir/'missing')
            refuses(activation_absent,'activation journal')
            for units,jobs in [(b'',b''),(b'unit running',b''),
                               (b'',b'18 pf-collab-16ebf11-rehearse-df.service start waiting\n')]:
                with patch.dict(globals(),run=lambda *a,**k:units if a[1]=='list-units' else jobs):
                    if units or jobs:refuses(check_idle,'running or queued')
                    else:check_idle()
            lock_path=state_dir/'launcher.lock'
            first=acquire_lock(lock_path)
            try:
                try:acquire_lock(lock_path)
                except BlockingIOError:pass
                else:raise AssertionError('Overlapping launch accepted')
            finally:os.close(first)
    say('PASS: scratch context entry, cleanup on success and failures, pipeline termination and protected-worker upgrade gates')


def self_test():
    recovery_regression_tests()
    helper=Path(os.environ['PF_EXACT_CUTOVER_HELPER'])
    need(sha_file(helper)==TOOL_SHA,'V5_TEST_EXACT_HELPER_DIGEST')
    spec=importlib.util.spec_from_file_location('v5_test_original',helper)
    m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
    # The original protected production implementation is used for the
    # successful path; adapters below only perturb outputs to test rejection.
    baseline=(b'server {\n  server_name app.pure-function.com;\n  listen 80;\n}\n'
              b'server {\n  server_name app.pure-function.com; # TLS\n  listen 443 ssl;\n}\n')
    first=gate_fingerprint(m,baseline)
    original=m.GATE_TOKEN
    m.GATE_TOKEN=secrets.token_hex(32)
    need(gate_fingerprint(m,baseline)==first,'V5_PROOF_DEPENDS_ON_PROCESS_TOKEN')
    m.GATE_TOKEN=original
    rendered=gate_config(m,baseline)
    need(rendered.count(b'$realip_remote_addr')==2 and rendered.count(gate_token(m))==2,'V5_TEST_AUTHORIZATION_GUARD')
    for transform in (lambda result:result.replace(b'return 503',b'return 200',1),
                      lambda result:result.replace(b'listen 80;',b'listen 81;',1),
                      lambda result:result.replace(b'$remote_addr:',b'$host:',1)):
        adapter=type('NegativeRenderer',(),{'GATE_TOKEN':original,'GATE_BODY':m.GATE_BODY,
                     'gated':staticmethod(lambda data:transform(m.gated(data)))})()
        try:gate_config(adapter,baseline)
        except Stop:pass
        else:raise Stop('V5_INVALID_RENDERER_CHANGE_ACCEPTED')
    say('PASS: exact renderer SHA, stable cross-process proof and structural rejection tests')
    sandbox_nginx(m,os.environ.get('PF_V4_TEST_NGINX',NGINX))

def interrupted(sig, frame):
    raise Stop('Worker interrupted')

QA='-- Synthetic users from the populated trainer-library fixture.\nBEGIN;\nINSERT INTO private.coach_allowlist VALUES (\'other-trainer@example.test\');\nSET LOCAL ROLE authenticated;\nDO $checks$\nDECLARE\n  head uuid := \'00000000-0000-4000-8000-000000000001\';\n  assigned uuid := \'00000000-0000-4000-8000-000000000002\';\n  primary_coach uuid := \'00000000-0000-4000-8000-000000000003\';\n  athlete uuid := \'00000000-0000-4000-8000-000000000005\';\n  foreign_coach uuid := \'ba000000-0000-0000-0000-000000000002\';\n  context jsonb := \'{"goals":[{"label":"Balance","patterns":["single-leg"],"term":"short"},{"label":"Return to training","patterns":[],"term":"long"}],"limitations":[{"kind":"exercise","value":"Jumping"}]}\';\nBEGIN\n  PERFORM set_config(\'request.jwt.claim.sub\',assigned::text,true);\n  IF EXISTS (SELECT FROM public.clients WHERE id=\'client-b\') THEN RAISE EXCEPTION \'Unassigned profile visible\'; END IF;\n  BEGIN\n    PERFORM public.pf_set_client_coach_access(\'client-b\',assigned,\'contributing\',NULL);\n    RAISE EXCEPTION \'Coach granted their own access\';\n  EXCEPTION WHEN insufficient_privilege THEN NULL; END;\n\n  PERFORM set_config(\'request.jwt.claim.sub\',head::text,true);\n  IF NOT EXISTS (SELECT FROM jsonb_array_elements(public.pf_list_client_coach_access(\'client-b\')) AS coach\n    WHERE coach->>\'id\'=primary_coach::text AND coach->>\'role\'=\'primary\') THEN RAISE EXCEPTION \'Primary missing\'; END IF;\n  IF EXISTS (SELECT FROM jsonb_array_elements(public.pf_list_client_coach_access(\'client-b\')) AS coach\n    WHERE coach->>\'id\'=foreign_coach::text) THEN RAISE EXCEPTION \'Foreign coach disclosed\'; END IF;\n  BEGIN\n    PERFORM public.pf_set_client_coach_access(\'client-b\',foreign_coach,\'contributing\',NULL);\n    RAISE EXCEPTION \'Foreign assignment allowed\';\n  EXCEPTION WHEN insufficient_privilege THEN NULL; END;\n  BEGIN\n    PERFORM public.pf_set_client_coach_access(\'client-b\',primary_coach,NULL,\'primary\');\n    RAISE EXCEPTION \'Primary revoked\';\n  EXCEPTION WHEN insufficient_privilege THEN NULL; END;\n  PERFORM public.pf_set_client_coach_access(\'client-b\',assigned,\'contributing\',NULL);\n  PERFORM public.pf_set_client_coach_access(\'client-b\',assigned,\'contributing\',NULL);\n  BEGIN\n    PERFORM public.pf_set_client_coach_access(\'client-b\',assigned,\'delivering\',NULL);\n    RAISE EXCEPTION \'Stale grant accepted\';\n  EXCEPTION WHEN serialization_failure THEN NULL; END;\n\n  PERFORM set_config(\'request.jwt.claim.sub\',assigned::text,true);\n  IF (SELECT count(*) FROM public.clients WHERE id=\'client-b\')<>1\n    OR (SELECT count(*) FROM public.workouts WHERE client_id=\'client-b\' AND id=\'wo-b-1\')<>1 THEN RAISE EXCEPTION \'Shared profile or workout missing\'; END IF;\n  IF public.pf_get_training_context(\'client-b\') IS DISTINCT FROM \'{"data":null,"version":0,"canEdit":true}\'::jsonb\n    THEN RAISE EXCEPTION \'Empty profile is not editable\'; END IF;\n  IF public.pf_save_training_context(\'client-b\',0,context)<>1 THEN RAISE EXCEPTION \'Context was not created\'; END IF;\n  IF public.pf_get_training_context(\'client-b\')->\'data\' IS DISTINCT FROM context THEN RAISE EXCEPTION \'Context did not persist\'; END IF;\n  PERFORM public.pf_write_coach_note(\'client-b\',\'collab-note\',0,\'Private synthetic note\',false,false);\n  PERFORM public.pf_write_coach_note(\'client-b\',\'collab-note\',0,\'Private synthetic note\',false,false);\n  BEGIN\n    INSERT INTO public.coach_notes_secure(id,client_id,date,text) VALUES (\'direct-write\',\'client-b\',current_date,\'Bypass attempt\');\n    RAISE EXCEPTION \'Direct note write bypassed the versioned RPC\';\n  EXCEPTION WHEN insufficient_privilege THEN NULL; END;\n  IF NOT EXISTS (SELECT FROM public.coach_notes_secure WHERE id=\'collab-note\' AND revision=1\n      AND author_id=assigned AND author_label=\'Trainer A\' AND authored_at IS NOT NULL)\n    THEN RAISE EXCEPTION \'Note attribution or retry failed\'; END IF;\n\n  PERFORM set_config(\'request.jwt.claim.sub\',primary_coach::text,true);\n  PERFORM public.pf_write_coach_note(\'client-b\',\'collab-note\',1,\'Private synthetic note\',true,false);\n  IF NOT EXISTS (SELECT FROM public.coach_notes_secure WHERE id=\'collab-note\' AND author_id=assigned AND revision=2)\n    THEN RAISE EXCEPTION \'Edit altered author or revision\'; END IF;\n  BEGIN\n    PERFORM public.pf_write_coach_note(\'client-b\',\'collab-note\',1,NULL,false,false);\n    RAISE EXCEPTION \'Stale delete accepted\';\n  EXCEPTION WHEN serialization_failure THEN NULL; END;\n  PERFORM set_config(\'request.jwt.claim.sub\',athlete::text,true);\n  IF NOT EXISTS (SELECT FROM public.coach_notes_secure WHERE id=\'collab-note\')\n    OR (public.pf_get_training_context(\'client-b\')->>\'canEdit\') <> \'false\'\n    THEN RAISE EXCEPTION \'Own shared note or context invisible\'; END IF;\n  BEGIN\n    PERFORM public.pf_write_coach_note(\'client-b\',\'collab-note\',2,NULL,false,false);\n    RAISE EXCEPTION \'Client deleted coach note\';\n  EXCEPTION WHEN insufficient_privilege THEN NULL; END;\n\n  PERFORM set_config(\'request.jwt.claim.sub\',head::text,true);\n  PERFORM public.pf_set_client_coach_access(\'client-b\',assigned,\'delivering\',\'contributing\');\n  PERFORM public.pf_write_coach_note(\'client-b\',\'collab-note\',2,\'Private synthetic note\',false,false);\n  PERFORM set_config(\'request.jwt.claim.sub\',assigned::text,true);\n  IF (public.pf_get_training_context(\'client-b\')->>\'canEdit\') <> \'false\'\n    OR NOT EXISTS (SELECT FROM public.coach_notes_secure WHERE id=\'collab-note\')\n    THEN RAISE EXCEPTION \'Session coach read permissions incorrect\'; END IF;\n  BEGIN\n    PERFORM public.pf_save_training_context(\'client-b\',1,context);\n    RAISE EXCEPTION \'Session coach edited goals\';\n  EXCEPTION WHEN insufficient_privilege THEN NULL; END;\n\n  PERFORM set_config(\'request.jwt.claim.sub\',head::text,true);\n  PERFORM public.pf_set_client_coach_access(\'client-b\',assigned,NULL,\'delivering\');\n  PERFORM public.pf_write_coach_note(\'client-b\',\'after-revoke\',0,\'Scoped to active coaches\',false,false);\n  PERFORM set_config(\'request.jwt.claim.sub\',assigned::text,true);\n  IF EXISTS (SELECT FROM public.clients WHERE id=\'client-b\') OR\n     EXISTS (SELECT FROM public.workouts WHERE client_id=\'client-b\') OR\n     EXISTS (SELECT FROM public.coach_notes_secure WHERE client_id=\'client-b\')\n     THEN RAISE EXCEPTION \'Revoked coach still has data access\'; END IF;\n  BEGIN\n    PERFORM public.pf_get_training_context(\'client-b\');\n    RAISE EXCEPTION \'Revoked coach still has context access\';\n  EXCEPTION WHEN insufficient_privilege THEN NULL; END;\nEND $checks$;\nRESET ROLE;\nDO $signals$\nBEGIN\n  IF (SELECT count(*) FROM realtime.messages WHERE topic=\'user:00000000-0000-4000-8000-000000000002\'\n    AND payload->>\'client_id\'=\'client-b\' AND payload->>\'table\'=\'coach_client_assignments\')<>3\n   OR (SELECT count(*) FROM realtime.messages WHERE topic=\'user:00000000-0000-4000-8000-000000000005\'\n    AND payload->>\'client_id\'=\'client-b\' AND payload->>\'table\'=\'coach_notes_secure\')<>2\n   OR (SELECT count(*) FROM realtime.messages WHERE topic=\'user:00000000-0000-4000-8000-000000000002\'\n    AND payload->>\'client_id\'=\'client-b\' AND payload->>\'table\'=\'coach_notes_secure\')<>3\n   THEN RAISE EXCEPTION \'Grant, revoke or private visibility signal was misrouted\'; END IF;\n  IF EXISTS (SELECT FROM realtime.messages WHERE payload->>\'client_id\'=\'client-b\'\n     AND payload->>\'table\' IN (\'coach_notes_secure\',\'coach_client_assignments\',\'client_training_context\')\n     AND (payload - ARRAY[\'table\',\'operation\',\'client_id\'])<>\'{}\') THEN RAISE EXCEPTION \'Realtime payload includes row data\'; END IF;\nEND $signals$;\nCOMMIT;\n'
TEST_ROLLBACK=b'\\set ON_ERROR_STOP on\n-- Roll back the frontend first. Retain every assignment, note and context row.\nBEGIN;\nSET LOCAL lock_timeout=\'5s\';\nDROP TRIGGER collaboration_assignments_live ON public.coach_client_assignments;\nDROP TRIGGER collaboration_context_live ON private.client_training_context;\nDROP TRIGGER collaboration_notes_live ON public.coach_notes_secure;\nDROP TRIGGER collaboration_note_revision ON public.coach_notes_secure;\nDROP FUNCTION public.pf_list_client_coach_access(text), public.pf_set_client_coach_access(text,uuid,text,text),\n  public.pf_write_coach_note(text,text,bigint,text,boolean,boolean);\nDROP FUNCTION private.pf_collaboration_assignment_signal(), private.pf_collaboration_note_revision();\nALTER POLICY "notes scoped read" ON public.coach_notes_secure\n  USING (private.can_manage_client(client_id) OR (shared AND client_id=private.my_client_id()));\n-- Restore the legacy frontend\'s direct note writes, which the upgrade revoked\n-- in favour of the versioned RPC.\nGRANT INSERT, UPDATE, DELETE ON public.coach_notes_secure TO authenticated, anon;\nCREATE OR REPLACE FUNCTION public.pf_get_training_context(p_client text) RETURNS jsonb\nLANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=\'\' AS $$\nBEGIN\n  IF p_client IS NULL OR (NOT coalesce(private.can_manage_client(p_client),false) AND private.my_client_id() IS DISTINCT FROM p_client)\n  THEN RAISE EXCEPTION \'Client unavailable\' USING ERRCODE=\'42501\'; END IF;\n  RETURN (SELECT jsonb_build_object(\'data\',data,\'version\',version) FROM private.client_training_context WHERE client_id=p_client);\nEND $$;\nCREATE OR REPLACE FUNCTION public.pf_save_training_context(p_client text,p_version bigint,p_data jsonb) RETURNS bigint\nLANGUAGE plpgsql SECURITY DEFINER SET search_path=\'\' AS $$\nDECLARE rev bigint;\nBEGIN\n  IF NOT coalesce(private.can_manage_client(p_client),false) THEN RAISE EXCEPTION \'Client unavailable\' USING ERRCODE=\'42501\'; END IF;\n  IF jsonb_typeof(p_data->\'goals\') IS DISTINCT FROM \'array\' OR jsonb_typeof(p_data->\'limitations\') IS DISTINCT FROM \'array\'\n    OR octet_length(p_data::text)>40000 THEN RAISE EXCEPTION \'Invalid goals or limitations\' USING ERRCODE=\'22023\'; END IF;\n  IF EXISTS (SELECT FROM jsonb_array_elements(p_data->\'goals\') g\n      WHERE coalesce(length(btrim(g->>\'label\')),0) NOT BETWEEN 1 AND 200 OR jsonb_typeof(g->\'patterns\') IS DISTINCT FROM \'array\')\n    OR EXISTS (SELECT FROM jsonb_array_elements(p_data->\'limitations\') l\n      WHERE coalesce(l->>\'kind\',\'\') NOT IN (\'movement\',\'exercise\',\'equipment\')\n        OR coalesce(length(btrim(l->>\'value\')),0) NOT BETWEEN 1 AND 200) THEN\n    RAISE EXCEPTION \'Invalid goal or limitation entry\' USING ERRCODE=\'22023\';\n  END IF;\n  IF EXISTS (SELECT FROM jsonb_array_elements(p_data->\'goals\') g CROSS JOIN LATERAL jsonb_array_elements(g->\'patterns\') p\n    WHERE jsonb_typeof(p)<>\'string\') THEN RAISE EXCEPTION \'Invalid movement tag\' USING ERRCODE=\'22023\'; END IF;\n  PERFORM pg_advisory_xact_lock(hashtextextended(\'trainer-context:\' || p_client,0));\n  INSERT INTO private.client_training_context AS c(client_id,data)\n    SELECT p_client,p_data WHERE p_version=0 OR EXISTS (SELECT FROM private.client_training_context WHERE client_id=p_client)\n    ON CONFLICT (client_id) DO UPDATE SET data=excluded.data,version=c.version+1 WHERE c.version=p_version\n    RETURNING version INTO rev;\n  IF rev IS NULL THEN RAISE EXCEPTION \'Client context changed. Reload to retry.\' USING ERRCODE=\'40001\'; END IF;\n  RETURN rev;\nEND $$;\n\nCREATE OR REPLACE FUNCTION private.pf_broadcast_client_change() RETURNS trigger\nLANGUAGE plpgsql SECURITY DEFINER SET search_path TO \'\' AS $f$\nDECLARE row jsonb; client text; org uuid; owner uuid; member uuid;\nBEGIN\n  IF TG_OP = \'DELETE\' THEN row := to_jsonb(OLD); ELSE row := to_jsonb(NEW); END IF;\n  IF TG_TABLE_NAME = \'clients\' THEN\n    client := row ->> \'id\';\n    org := nullif(row ->> \'organization_id\', \'\')::uuid;\n    owner := nullif(row ->> \'coach_id\', \'\')::uuid;\n  ELSE\n    client := row ->> CASE WHEN TG_TABLE_NAME=\'referrals\' THEN \'referrer_client_id\' ELSE \'client_id\' END;\n    SELECT c.organization_id,c.coach_id INTO org,owner FROM public.clients c WHERE c.id = client;\n  END IF;\n  IF client IS NULL OR org IS NULL THEN RETURN NULL; END IF;\n  -- The audience holds the active coaches who may read this client and the\n  -- client themselves: the one whose row changed is told, nobody else.\n  FOR member IN\n    SELECT audience.user_id FROM (\n      SELECT m.user_id FROM public.org_members m\n      JOIN public.profiles p ON p.id=m.user_id AND p.role=\'coach\'\n      JOIN auth.users u ON u.id=p.id AND u.email_confirmed_at IS NOT NULL\n      JOIN private.coach_allowlist l ON l.email=lower(u.email)\n       WHERE m.organization_id = org AND m.deactivated_at IS NULL\n         AND (m.org_role = \'owner\' OR m.user_id=owner OR EXISTS (\n           SELECT 1 FROM public.coach_client_assignments a\n            WHERE a.client_id = client AND a.coach_id = m.user_id\n              AND a.revoked_at IS NULL\n              AND a.assignment_role IN (\'primary\', \'contributing\', \'delivering\')))\n      UNION\n      SELECT p.id FROM public.profiles p JOIN auth.users u ON u.id=p.id\n       WHERE p.role = \'client\' AND p.client_id = client AND u.email_confirmed_at IS NOT NULL\n    ) audience\n  LOOP\n    PERFORM realtime.send(\n      jsonb_build_object(\'table\', TG_TABLE_NAME, \'operation\', TG_OP, \'client_id\', client),\n      \'change\', \'user:\' || member, true);\n  END LOOP;\n  RETURN NULL;\nEND;\n$f$;\nNOTIFY pgrst, \'reload schema\';\nCOMMIT;\n'

if __name__=='__main__':
    os.umask(0o077)
    try:
        if sys.argv[1:]==['self-test']:
            self_test()
        elif len(sys.argv)==3 and sys.argv[1]=='worker':
            signal.signal(signal.SIGTERM,interrupted)
            signal.signal(signal.SIGINT,interrupted)
            plan_run(sys.argv[2])
        elif len(sys.argv)==3 and sys.argv[1]=='launch':
            if sys.argv[2]=='preflight':
                for sig in (signal.SIGHUP,signal.SIGTERM,signal.SIGINT):signal.signal(sig,interrupted)
            launch(sys.argv[2])
        else:raise Stop('Unknown invocation')
    except (Hold,Stop) as e:say('HOLD: '+str(e));sys.exit(1)
    except OSError as e:say('HOLD: '+type(e).__name__+' ('+str(e.errno)+'); check existing receipt');sys.exit(1)
    except Exception as e:
        import traceback
        where=traceback.extract_tb(e.__traceback__)[-1]
        say('HOLD: '+type(e).__name__+' at '+where.name+':'+str(where.lineno)+'; private details withheld')
        sys.exit(1)
PF_COLLAB_WORKER
python3 -m py_compile "$scratch/worker.py"
case "${1:-}" in
  --self-test) python3 -I "$scratch/worker.py" self-test; exit ;;
  '') mode=preflight ;;
  --status) mode=status ;;
  --retry)
    mode=retry
    printf '%s
' 'This action requires explicit approval and a passing V5 preflight.'
    read -r -p 'Type RETRY 16ebf11 after the fix is reviewed: ' approval
    [[ $approval == 'RETRY 16ebf11' ]] || { echo 'HOLD: production activation not authorized'; exit 1; }
    ;;
  *) echo 'HOLD: unsupported option'; exit 1 ;;
esac
[[ $(uname -s) == Darwin && $# -le 1 ]] || { echo 'HOLD: run on the trusted Mac'; exit 1; }
[[ -f "$key" && -r "$known" ]] || { echo 'HOLD: existing SSH identity unavailable'; exit 1; }
pinned="$scratch/known_hosts"
while IFS= read -r line; do
    [[ "$line" != \#* ]] || continue
    seen=$(printf '%s\n' "$line" | /usr/bin/ssh-keygen -lf - 2>/dev/null | awk '/ED25519/ {print $2}') || continue
    if [[ "$seen" == "$fingerprint" ]]; then printf '%s\n' "$line" >> "$pinned"; fi
done < <(/usr/bin/ssh-keygen -F "$ip" -f "$known" 2>/dev/null || true)
[[ -s "$pinned" ]] || { echo 'HOLD: trusted host key not found'; exit 1; }
ssh_opts=(-F /dev/null -4 -i "$key" -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes
          -o "UserKnownHostsFile=$pinned" -o GlobalKnownHostsFile=/dev/null -o HostKeyAlgorithms=ssh-ed25519
          -o UseKeychain=yes -o BatchMode=yes -o ControlPath=none -o ControlMaster=no
          -o ProxyCommand=none -o UpdateHostKeys=no -o PreferredAuthentications=publickey
          -o ConnectTimeout=12 -o ConnectionAttempts=1 -o ServerAliveInterval=15 -o ServerAliveCountMax=4
          -o ClearAllForwardings=yes)
run_phase() {
local phase="$1" remote
remote=$(python3 - "$scratch/worker.py" "$phase" <<'PF_ENCODE'
import base64,shlex,sys,zlib
from pathlib import Path
b=base64.b64encode(zlib.compress(Path(sys.argv[1]).read_bytes(),9)).decode()
code="import base64,zlib;WORKER_BYTES=zlib.decompress(base64.b64decode("+repr(b)+"));exec(compile(WORKER_BYTES,'<collaboration-operator>','exec'),globals())"
print('sudo -v && sudo -n /usr/bin/python3 -I -u -c '+shlex.quote(code)+' launch '+shlex.quote(sys.argv[2]))
PF_ENCODE
)
if ! /usr/bin/ssh "${ssh_opts[@]}" -tt "armin@$ip" "$remote" | tee -a "$report"; then
  echo 'HOLD: check the saved receipt. Do not replay a completed or uncertain activation.'
  exit 1
fi
}
report=$(mktemp "$HOME/Downloads/PF-Contabo-Collaboration-16ebf11-v5.XXXXXX")
run_phase "$mode"
if [[ $mode == preflight && -t 0 ]] && grep -q '^RESULT: V5_PREFLIGHT_PASS' "$report"; then
  read -r -p 'Press Enter to finish, or type RETRY 16ebf11 to explicitly approve production activation: ' approval || approval=''
  if [[ $approval == 'RETRY 16ebf11' ]]; then run_phase retry; fi
fi
