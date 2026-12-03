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
  const invoke=(cmd,args)=>execFileSync(cmd,args,{encoding:'utf8',timeout:120000,stdio:['ignore','pipe','pipe']});
  const q=sql=>invoke('psql',[db,'-X','-v','ON_ERROR_STOP=1','-tAc',sql]).trim();
  const appTables="SELECT count(*) FROM pg_tables WHERE schemaname='public'";
  try {
    assert.equal(q(appTables),'0','Target is not a clean Supabase database');
    assert.equal(q('SELECT count(*) FROM auth.users'),'0','Target has Auth users');
    assert.equal(q('SELECT count(*) FROM storage.objects'),'0','Target has storage files');
    assert.equal(q('SELECT count(*) FROM storage.buckets'),'0','Target has storage buckets');
    assert.equal(q("SELECT count(*) FROM pg_tables WHERE schemaname='private'"),'0','Target has private app tables');
    const toc=invoke('pg_restore',['--list',dump]);
    const list=join(tmp,'restore.list');
    writeFileSync(list,verifySchemaToc(toc),{mode:0o600});
    const ddl=invoke('pg_restore',['--schema-only','--no-owner','--file=-','--use-list='+list,dump]);
    const cross=readFileSync(extras,'utf8');
    verifyNeutralSql(ddl);verifyNeutralSql(cross);
    assert(cross.includes('on_auth_user_created'),'Missing Auth hook');
    assert.equal((cross.match(/INSERT INTO storage\.buckets/g)||[]).length,4,'Four expected buckets required');
    console.log('PASS: archive contains no table data; known legacy identity scan passed; clean local target');
    q('CREATE SCHEMA IF NOT EXISTS private;');
    // Keep source ACLs; do not broaden them to make a test pass.
    invoke('pg_restore',['--dbname='+db,'--schema-only','--no-owner','--single-transaction','--exit-on-error','--use-list='+list,dump]);
    invoke('psql',[db,'-X','-v','ON_ERROR_STOP=1','--single-transaction','--file='+extras]);
    assert(Number(q(appTables))>=18,'Missing application tables');
    assert.equal(q("SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' AND NOT c.relrowsecurity"),'0','Public table missing RLS');
    q("DO $$ DECLARE t record; nonempty boolean; BEGIN FOR t IN SELECT schemaname,tablename FROM pg_tables WHERE schemaname IN ('public','private') LOOP EXECUTE format('SELECT EXISTS(SELECT 1 FROM %I.%I)',t.schemaname,t.tablename) INTO nonempty; IF nonempty THEN RAISE EXCEPTION 'Unexpected application rows'; END IF; END LOOP; END $$");
    assert.equal(q('SELECT count(*) FROM storage.objects'),'0');
    assert.equal(q('SELECT count(*) FROM storage.buckets WHERE NOT public'),'4');
    assert.equal(q('SELECT count(*) FROM auth.users'),'0');
    console.log('PASS: actual schema, grants, Auth hook and four private empty buckets restored with no user rows');
    // Independent synthetic owner seed, only after empty-target checks.
    const tag=randomUUID().slice(0,8), owner='head-'+tag+'@example.invalid', member='member-'+tag+'@example.invalid', outsider='outsider-'+tag+'@example.invalid', pw='SyntheticOnly!9_'+tag;
    q("INSERT INTO private.settings(key,value) VALUES ('coach_email','"+owner+"'); INSERT INTO private.coach_allowlist(email) VALUES ('"+owner+"'); NOTIFY pgrst,'reload schema';");
    const client=key=>createClient(api,key,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}});
    const admin=client(secret);
    const ok=async p=>{const {data,error}=await p;if(error) throw Error('Local API failure: '+(error.code||error.status||'unknown'));return data;};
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
    const cid='synthetic-'+tag;
    await ok(a.c.from('clients').insert({id:cid,email:member,coach_id:a.id,data:{name:'Synthetic client'}}));
    const b=await user(member), x=await user(outsider);
    assert.equal((await ok(b.c.from('clients').select('id').eq('id',cid))).length,1);
    assert.equal((await ok(x.c.from('clients').select('id').eq('id',cid))).length,0);
    const fresh=client(anon);
    await ok(fresh.auth.signInWithPassword({email:owner,password:pw}));
    assert.equal((await ok(fresh.from('clients').select('id').eq('id',cid))).length,1);
    console.log('PASS: new synthetic Head Coach, linked member, outsider denial and durable fresh login on actual local database');
  } finally {rmSync(tmp,{recursive:true,force:true});}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  main().catch(e=>{console.error('BLOCKED: '+(e instanceof assert.AssertionError?e.message:'Local schema/SQL/API rehearsal failed; inspect privately without printing schema or credentials'));process.exitCode=1;});
}
