// Local clean-schema rehearsal only. Never invoke against a hosted backend.
// Input DDL must originate from a trusted, explicitly reviewed source.
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {createClient} from '@supabase/supabase-js';

export function verifySchemaToc(toc) {
  const entries=toc.split('\n').filter(l=>/^\d+;/.test(l));
  assert(entries.length>0,'Schema archive is empty');
  assert(!entries.some(l=>/;\s+\d+\s+\d+\s+(TABLE DATA|MATERIALIZED VIEW DATA|SEQUENCE SET|BLOB|LARGE OBJECT)(?:\s|$)/i.test(l)),'Data-bearing archive rejected');
  return entries.filter(l=>!/;\s+\d+\s+\d+\s+SCHEMA - (public|private)\s/.test(l)).join('\n')+'\n';
}
export function verifyNeutralSql(sql) {
  // Conservative known-identity/credential check. Not a substitute for human DDL review.
  assert(!/rugwzvztweiffprkxfdc|nsshdxxdvzzxlmdomixf|arm\.shokri@gmail\.com|purefunctionfitness@gmail\.com|armshokri-debug\.github\.io|sb_secret_[a-z0-9_-]+|postgres(?:ql)?:\/\/[^ \s'"]+|re_[a-zA-Z0-9]{20,}/i.test(sql),'Known legacy identity, database address or credential found in DDL');
}
// Keep diagnostics useful without ever printing SQL, connection strings or archive rows.
export function classifyFailure(stderr) {
  const raw=String(stderr||'');
  for(const [pattern,label] of [
    [/must be member of role|permission denied to change default privileges/i,'default privilege role mismatch'],
    [/must be owner|permission denied|not allowed to/i,'object ownership or permission'],
    [/role "[^"]+" does not exist/i,'missing role'],
    [/already exists|duplicate key/i,'existing object or duplicate'],
    [/does not exist|undefined function|undefined table/i,'missing dependency'],
    [/syntax error/i,'SQL syntax'],
    [/connection refused|could not connect|connection to server.*failed/i,'local connection'],
    [/violates.*constraint/i,'constraint violation']
  ]) if(pattern.test(raw)) return label;
  return 'unclassified SQL or subprocess failure';
}
export function splitSchemaToc(toc) {
  const entries=verifySchemaToc(toc).trim().split('\n');
  const defaultAcl=entries.filter(l=>/^\d+;\s+\d+\s+\d+\s+DEFAULT ACL\s/.test(l));
  const acl=entries.filter(l=>/^\d+;\s+\d+\s+\d+\s+ACL\s/.test(l));
  const ddl=entries.filter(l=>!/^\d+;\s+\d+\s+\d+\s+(?:DEFAULT )?ACL\s/.test(l));
  assert(ddl.length&&acl.length&&defaultAcl.length,'Application schema or privilege entries incomplete');
  return {ddl:ddl.join('\n')+'\n',acl:acl.join('\n')+'\n',defaultAcl:defaultAcl.join('\n')+'\n'};
}
export function validateLocalStatus(status) {
  const get=(...keys)=>keys.map(k=>status[k]).find(x=>typeof x==='string'&&x.length);
  const api=get('API_URL','api_url'),db=get('DB_URL','db_url');
  for(const [v,schemes] of [[api,['http:','https:']],[db,['postgres:','postgresql:']]]){
    const u=new URL(v||'invalid');
    assert(schemes.includes(u.protocol)&&['localhost','127.0.0.1'].includes(u.hostname)&&u.port,'Only explicit local Docker endpoints allowed');
  }
  const anon=get('PUBLISHABLE_KEY','publishable_key','ANON_KEY','anon_key'),secret=get('SECRET_KEY','secret_key','SERVICE_ROLE_KEY','service_role_key');
  assert(anon&&secret,'Missing local keys');
  return {api,db,anon,secret};
}

async function main(){
  assert.equal(process.argv.length,5,'Usage: schema-rehearsal.mjs schema.dump auth-storage.sql local-status.json');
  const [dump,extras,statusFile]=process.argv.slice(2);
  const {api,db,anon,secret}=validateLocalStatus(JSON.parse(readFileSync(statusFile,'utf8')));
  const tmp=mkdtempSync(join(tmpdir(),'tenant-schema-'));
  let stage='initial preflight';
  const invoke=(cmd,args,input)=> {
    try {return execFileSync(cmd,args,{encoding:'utf8',maxBuffer:5*1024*1024,timeout:180000,stdio:[input===undefined?'ignore':'pipe','pipe','pipe'],...(input===undefined?{}:{input})});}
    catch(e){throw Error(stage+': '+classifyFailure(e.stderr));}
  };
  // Match the exact ephemeral CLI container and its published port before using
  // its internal administrator. This never elevates any hosted database role.
  function localAdmin(sql){
    const project=process.env.PF_REHEARSAL_PROJECT || 'pf-schema-local';
    assert(['pf-schema-local','pf-schema-beta'].includes(project),'Invalid disposable project');
    const container='supabase_db_'+project;
    assert.equal(invoke('docker',['inspect','--format','{{.Name}}',container]).trim(),'/'+container,'Expected isolated Docker container not found');
    const port=new URL(db).port;
    assert(invoke('docker',['port',container,'5432/tcp']).trim().split('\n').some(line=>line.endsWith(':'+port)),'Docker DB port mismatch');
    const args=['exec','-i',container,'psql','-X','-w','-U','supabase_admin','-d','postgres','-v','ON_ERROR_STOP=1'];
    assert.equal(invoke('docker',[...args,'-Atc',"select current_user || ':' || current_database()"]).trim(),'supabase_admin:postgres','Local administrator identity mismatch');
    invoke('docker',[...args,'--single-transaction','-f','-'],sql);
  }
  const q=sql=>invoke('psql',[db,'-X','-v','ON_ERROR_STOP=1','-tAc',sql]).trim();
  const appTables="SELECT count(*) FROM pg_tables WHERE schemaname='public'";
  try {
    assert.equal(q(appTables),'0','Target is not a clean Supabase database');
    assert.equal(q('SELECT count(*) FROM auth.users'),'0','Target has Auth users');
    assert.equal(q('SELECT count(*) FROM storage.objects'),'0','Target has storage files');
    assert.equal(q('SELECT count(*) FROM storage.buckets'),'0','Target has storage buckets');
    assert.equal(q("SELECT count(*) FROM pg_tables WHERE schemaname='private'"),'0','Target has private app tables');
    const toc=invoke('pg_restore',['--list',dump]);
    const allList=join(tmp,'restore.list');
    writeFileSync(allList,verifySchemaToc(toc),{mode:0o600});
    const parts=splitSchemaToc(toc);
    const lists={};
    for(const [name,value] of Object.entries(parts)){
      lists[name]=join(tmp,name+'.toc');
      writeFileSync(lists[name],value,{mode:0o600});
    }
    const ddl=invoke('pg_restore',['--schema-only','--no-owner','--file=-','--use-list='+allList,dump]);
    const cross=readFileSync(extras,'utf8');
    verifyNeutralSql(ddl);verifyNeutralSql(cross);
    assert(cross.includes('on_auth_user_created'),'Missing Auth hook');
    assert.equal((cross.match(/INSERT INTO storage\.buckets/g)||[]).length,4,'Four expected buckets required');
    console.log('PASS: archive contains no table data; known legacy identity scan passed; clean local target');
    stage='application schema restore';
    q('CREATE SCHEMA IF NOT EXISTS private;');
    // Restore as postgres so application-owned security-definer functions retain
    // the expected local owner. Replay ALL archived ACLs separately, as in the
    // previously validated full recovery rehearsal.
    invoke('pg_restore',['--dbname='+db,'--schema-only','--no-owner','--no-privileges','--single-transaction','--exit-on-error','--use-list='+lists.ddl,dump]);
    console.log('PASS: application schema restored');
    stage='application ACL restore';
    invoke('pg_restore',['--dbname='+db,'--schema-only','--no-owner','--single-transaction','--exit-on-error','--use-list='+lists.acl,dump]);
    stage='default ACL restore';
    const defaultSql=invoke('pg_restore',['--schema-only','--no-owner','--file=-','--use-list='+lists.defaultAcl,dump]);
    localAdmin(defaultSql);
    console.log('PASS: application and provider-owned default grants replayed');
    stage='Auth trigger and Storage policy restore';
    localAdmin(cross);
    console.log('PASS: Auth hook and Storage policies restored by isolated administrator');
    stage='empty schema integrity checks';
    assert(Number(q(appTables))>=18,'Missing application tables');
    assert.equal(q("SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' AND NOT c.relrowsecurity"),'0','Public table missing RLS');
    q("DO $$ DECLARE t record; nonempty boolean; BEGIN FOR t IN SELECT schemaname,tablename FROM pg_tables WHERE schemaname IN ('public','private') LOOP EXECUTE format('SELECT EXISTS(SELECT 1 FROM %I.%I)',t.schemaname,t.tablename) INTO nonempty; IF nonempty THEN RAISE EXCEPTION 'Unexpected application rows'; END IF; END LOOP; END $$");
    assert.equal(q('SELECT count(*) FROM storage.objects'),'0');
    assert.equal(q('SELECT count(*) FROM storage.buckets WHERE NOT public'),'4');
    assert.equal(q('SELECT count(*) FROM auth.users'),'0');
    console.log('PASS: actual schema, grants, Auth hook and four private empty buckets restored with no user rows');
    // Independent synthetic owner seed, only after empty-target checks.
    stage='synthetic Head Coach setup';
    const tag=randomUUID().slice(0,8), owner='head-'+tag+'@example.invalid', member='member-'+tag+'@example.invalid', outsider='outsider-'+tag+'@example.invalid', pw='SyntheticOnly!9_'+tag;
    q("INSERT INTO private.settings(key,value) VALUES ('coach_email','"+owner+"'); INSERT INTO private.coach_allowlist(email) VALUES ('"+owner+"'); NOTIFY pgrst,'reload schema';");
    const client=key=>createClient(api,key,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}});
    const admin=client(secret);
    const ok=async p=>{const {data,error}=await p;if(error) throw Error(stage+': Local API failure '+(/^[A-Za-z0-9_]{1,60}$/.test(String(error.code||error.status||''))?String(error.code||error.status):'unknown'));return data;};
    async function user(email){
      const u=await ok(admin.auth.admin.createUser({email,password:pw,email_confirm:true}));
      const c=client(anon);
      await ok(c.auth.signInWithPassword({email,password:pw}));
      assert.equal((await ok(c.auth.getUser())).user.id,u.user.id);
      return {c,id:u.user.id};
    }
    await new Promise(r=>setTimeout(r,1500));
    const a=await user(owner);
    assert.equal((await ok(a.c.from('profiles').select('role').eq('id',a.id).single())).role,'coach');
    assert.equal(await ok(a.c.rpc('pf_head_coach')),true);
    stage='synthetic client ownership and fresh login';
    const cid='synthetic-'+tag;
    await ok(a.c.from('clients').insert({id:cid,email:member,coach_id:a.id,data:{name:'Synthetic client'}}));
    const b=await user(member), x=await user(outsider);
    assert.equal((await ok(b.c.from('clients').select('id').eq('id',cid))).length,1);
    assert.equal((await ok(x.c.from('clients').select('id').eq('id',cid))).length,0);
    const fresh=client(anon);
    await ok(fresh.auth.signInWithPassword({email:owner,password:pw}));
    assert.equal((await ok(fresh.from('clients').select('id').eq('id',cid))).length,1);
    console.log('PASS: new synthetic Head Coach, linked member, outsider denial and durable fresh login on actual local database');
    if(process.env.PF_REHEARSAL_EVIDENCE){
      // Synthetic login credentials never leave the disposable runner.
      const token=(await ok(a.c.auth.getSession())).session.access_token;
      const memberToken=(await ok(b.c.auth.getSession())).session.access_token;
      const outsiderToken=(await ok(x.c.auth.getSession())).session.access_token;
      writeFileSync(process.env.PF_REHEARSAL_EVIDENCE,JSON.stringify({owner,member,outsider,pw,cid,ownerId:a.id,memberId:b.id,outsiderId:x.id,token,memberToken,outsiderToken}),{mode:0o600,flag:'wx'});
    }
  } finally {rmSync(tmp,{recursive:true,force:true});}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  main().catch(e=>{console.error('BLOCKED: '+(e instanceof assert.AssertionError ? e.message : /^(initial preflight|application schema restore|application ACL restore|default ACL restore|Auth trigger and Storage policy restore|empty schema integrity checks|synthetic Head Coach setup|synthetic client ownership and fresh login): [A-Za-z0-9 _-]+$/.test(e.message) ? e.message : 'Local schema rehearsal failed; no private details printed'));process.exitCode=1;});
}
