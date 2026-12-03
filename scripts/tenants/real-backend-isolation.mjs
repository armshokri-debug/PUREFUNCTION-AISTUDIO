// Actual signed-in REST, Storage and Realtime against the restored synthetic
// app schema. All network destinations are pinned to the disposable loopback API.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {createPublicKey,verify} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {createClient} from '@supabase/supabase-js';
import {validateLocalStatus} from './schema-rehearsal.mjs';
const [mode,statusFile,identityFile,signingKeysFile,foreignFile]=process.argv.slice(2);
const status=JSON.parse(readFileSync(statusFile,'utf8'));
const {api,db,anon,secret}=validateLocalStatus(status);
assert(['exercise','foreign'].includes(mode),'Invalid local rehearsal mode');
const identity=JSON.parse(readFileSync(identityFile,'utf8'));
const [jwk]=JSON.parse(readFileSync(signingKeysFile,'utf8'));
const client=()=>createClient(api,anon,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}});
const ok=async p=>{const {data,error}=await p;if(error)throw Error('Local API operation failed: '+(error.code||error.status||'unknown'));return data;};
const parse=s=>JSON.parse(Buffer.from(s,'base64url').toString('utf8'));
function verifyLocalToken(token){
  const [header,payload,signature]=token.split('.');
  const h=parse(header),p=parse(payload);
  assert(h.alg==='ES256'&&h.kid===jwk.kid,'Actual login did not use independent configured signing key');
  const pub=createPublicKey({key:{kty:'EC',crv:'P-256',x:jwk.x,y:jwk.y},format:'jwk'});
  assert(verify('sha256',Buffer.from(header+'.'+payload),{key:pub,dsaEncoding:'ieee-p1363'},Buffer.from(signature,'base64url')),'Invalid actual login signature');
  assert(p.exp*1000>Date.now(),'Expired synthetic token');
  return p;
}
async function login(email,id){
  const c=client(),d=await ok(c.auth.signInWithPassword({email,password:identity.pw}));
  assert.equal(verifyLocalToken(d.session.access_token).sub,id,'Wrong signed identity');
  return {c,token:d.session.access_token};
}
async function denied(token,path){
  const r=await fetch(api+path,{headers:{apikey:anon,Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(10000)});
  assert([400,401,403].includes(r.status),'Foreign token not rejected by local service');
  await r.body?.cancel();
}
async function verifyForeign(own){
  const other=JSON.parse(readFileSync(foreignFile,'utf8'));
  assert.notEqual(other.kid,jwk.kid,'Independent signing keys required');
  assert.notEqual(other.publicKey,anon,'Independent public API keys required');
  assert.notEqual(other.secretKey,secret,'Independent private API keys required');
  const [foreignHeader,foreignPayload]=other.token.split('.');
  assert(parse(foreignHeader).kid===other.kid&&parse(foreignPayload).exp*1000>Date.now(),'Foreign token expired or invalid test evidence');
  // Use the correct destination API key with a real token issued by the other
  // stack. Require explicit rejection, not just an empty row set.
  for(const path of ['/auth/v1/user','/rest/v1/clients?select=id','/storage/v1/object/authenticated/client-videos/'+identity.cid+'/synthetic.mp4'])await denied(other.token,path);
  const wrong=await client().auth.signInWithPassword({email:other.owner,password:other.pw});
  assert(wrong.error&&wrong.data.session===null,'Foreign credentials accepted');
  const rows=await ok(own.c.from('clients').select('id').eq('id',identity.cid));
  assert.equal(rows.length,1,'Positive control: local record unavailable');
  const foreign=await ok(own.c.from('clients').select('id').eq('id',other.cid));
  assert.equal(foreign.length,0,'Foreign record present in independent database');
  console.log('PASS: real foreign JWT rejected by Auth, REST and Storage; foreign credentials and data isolated');
}
async function main(){
  const owner=await login(identity.owner,identity.ownerId), member=await login(identity.member,identity.memberId), outsider=await login(identity.outsider,identity.outsiderId);
  assert.equal((await ok(owner.c.from('clients').select('id').eq('id',identity.cid))).length,1);
  assert.equal((await ok(member.c.from('clients').select('id').eq('id',identity.cid))).length,1);
  assert.equal((await ok(outsider.c.from('clients').select('id').eq('id',identity.cid))).length,0);
  const path=identity.cid+'/synthetic.mp4',binary=Buffer.from('synthetic private media '+identity.cid);
  if(mode==='exercise'){
    await ok(owner.c.storage.from('client-videos').upload(path,binary,{contentType:'video/mp4',upsert:false}));
    const media=await ok(member.c.storage.from('client-videos').download(path));
    assert.deepEqual(Buffer.from(await media.arrayBuffer()),binary,'Private member media mismatch');
    assert((await outsider.c.storage.from('client-videos').download(path)).error,'Outsider downloaded private file');
    console.log('PASS: authorized coach upload, assigned member download and outsider Storage refusal');
    // A channel join acknowledgment precedes the asynchronous PostgreSQL CDC
    // subscription. Assert the restored publication and wait for the actual
    // database subscription confirmation before writing the test record.
    const query=sql=>execFileSync('psql',[db,'-X','-v','ON_ERROR_STOP=1','-tAc',sql],{
      env:{...process.env,PGOPTIONS:'-c default_transaction_read_only=on -c statement_timeout=5000'},
      encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:10000
    }).trim();
    assert.equal(query("SELECT count(*) FROM pg_publication_tables WHERE pubname='supabase_realtime' AND schemaname='public' AND tablename='workouts'"),'1','Workouts missing from restored Realtime publication');
    assert.equal(query("SELECT current_setting('wal_level')"),'logical','Logical WAL is required');
    console.log('PASS: restored workouts publication and logical WAL verified');
    const wid='workout-'+identity.cid;
    await member.c.realtime.setAuth(member.token);
    await outsider.c.realtime.setAuth(outsider.token);
    let resolveEvent,foreignEvents=0;
    const event=new Promise(r=>{resolveEvent=r;});
    const channel=(c,name,callback)=>c.channel(name).on('postgres_changes',{event:'INSERT',schema:'public',table:'workouts',filter:'id=eq.'+wid},callback);
    const m=channel(member.c,'member-'+wid,p=>resolveEvent(p)),o=channel(outsider.c,'outsider-'+wid,()=>foreignEvents++);
    const ready=(ch,label)=>new Promise((resolve,reject)=>{
      let joined=false,cdc=false,done=false,last='none';
      const finish=err=>{
        if(done)return;
        done=true;clearTimeout(timer);
        if(err)reject(err);else resolve();
      };
      const check=()=>{if(joined&&cdc)finish();};
      const timer=setTimeout(()=>finish(Error('Realtime PostgreSQL readiness timeout: '+label+'; join='+joined+'; CDC='+cdc+'; last='+last)),45000);
      // The server emits this system event only after the actual Postgres
      // changes subscription succeeds. A Phoenix/SUBSCRIBED reply alone is
      // insufficient. Do not retry writes or skip missing events.
      ch.on('system',{},msg=>{
        if(msg.extension!=='postgres_changes')return;
        if(msg.status==='ok'){cdc=true;last='ok';check();}
        else if(msg.status==='error'){
          cdc=false;
          const detail=String(msg.message||'');
          last=/permission|privilege|unauthori/i.test(detail)?'permission':
            /publication|table|relation|filter/i.test(detail)?'publication-or-filter':
            /jwt|token|signature/i.test(detail)?'authentication':'server-error';
        }
      });
      ch.subscribe(s=>{
        if(s==='SUBSCRIBED'){joined=true;check();}
        else if(['CHANNEL_ERROR','TIMED_OUT','CLOSED'].includes(s))finish(Error('Realtime channel failed: '+label+'; '+s+'; CDC='+last));
      });
    });
    let timer;
    try{
      await Promise.all([ready(m,'member'),ready(o,'outsider')]);
      console.log('PASS: both Realtime channels confirmed PostgreSQL CDC subscriptions');
      await ok(owner.c.from('workouts').insert({id:wid,client_id:identity.cid,date:'2026-12-03',data:{title:'Synthetic realtime workout',status:'planned',blocks:[]}}));
      assert.equal((await ok(member.c.from('workouts').select('id').eq('id',wid))).length,1,'Member cannot read inserted workout via REST');
      assert.equal((await ok(outsider.c.from('workouts').select('id').eq('id',wid))).length,0,'Outsider can read inserted workout via REST');
      const received=await Promise.race([event,new Promise((_,j)=>{timer=setTimeout(()=>j(Error('Realtime event not received after confirmed CDC and REST checks')),20000);})]);
      assert.equal(received.new.id,wid,'Unexpected workout event');
      await new Promise(r=>setTimeout(r,1500));
      assert.equal(foreignEvents,0,'Outsider received private workout event');
      console.log('PASS: real Realtime member receives new workout; outsider receives no matching event');
    }catch(e){
      // Only aggregate counts from the disposable local DB. Never log token
      // claims, connection strings or unrestricted container logs.
      try{
        console.error('DIAGNOSTIC: active logical slots='+query("SELECT count(*) FROM pg_replication_slots WHERE slot_type='logical' AND active")+
          '; registered workout subscriptions='+query("SELECT count(*) FROM realtime.subscription WHERE entity='public.workouts'::regclass"));
      }catch{console.error('DIAGNOSTIC: replication catalog unavailable');}
      throw e;
    }finally{
      clearTimeout(timer);
      await Promise.all([member.c.removeChannel(m),outsider.c.removeChannel(o)]);
      member.c.realtime.disconnect();outsider.c.realtime.disconnect();
    }
    writeFileSync(identityFile,JSON.stringify({...identity,token:owner.token,kid:jwk.kid,publicKey:anon,secretKey:secret}),{mode:0o600});
    if(foreignFile)await verifyForeign(owner);
  }else{
    const media=await ok(member.c.storage.from('client-videos').download(path));
    assert.deepEqual(Buffer.from(await media.arrayBuffer()),binary,'Persisted media lost after restart');
    assert.equal((await ok(member.c.from('workouts').select('id').eq('id','workout-'+identity.cid))).length,1);
    assert(foreignFile,'Foreign evidence required');
    await verifyForeign(owner);
    console.log('PASS: original environment recovered persisted records and media after restart');
  }
}
try{await main();}
catch(e){console.error('BLOCKED: real local backend isolation rehearsal failed: '+String(e.message).replace(/[\r\n]/g,' ').slice(0,200));process.exitCode=1;}
