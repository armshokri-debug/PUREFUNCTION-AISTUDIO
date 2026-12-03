// Runs only on 127.0.0.1. Use a private local workstation or authorized SSH
// port forwarding. Never publish this server through a public web proxy.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {validateRegistry,authenticate,visibleStatuses,readPrivateJson,readPrivateReport,appendAudit} from './ops-core.mjs';
const esc=v=>String(v??'—').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function pill(s){return '<span class="pill '+esc(s)+'">'+esc(s)+'</span>';}
export function dashboard(rows,now){
  const counts=state=>rows.filter(r=>r.state===state).length;
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Technical Admin</title><style>'+
  '*{box-sizing:border-box}body{margin:0;background:#101318;color:#eef1f5;font:15px system-ui,sans-serif}main{max-width:1180px;margin:auto;padding:28px}header{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}h1{font-size:26px;margin:6px 0}h2{font-size:19px;margin:0 0 12px}.muted{color:#a6afbd;font-size:13px}.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:12px;margin:24px 0}.card,article{background:#1b2028;border:1px solid #343b46;border-radius:12px;padding:18px}.number{font-size:30px;font-weight:700;display:block;margin-top:8px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));gap:14px}.line{display:flex;justify-content:space-between;gap:12px;align-items:center;margin:10px 0}.pill{font-size:12px;padding:4px 8px;border-radius:6px;background:#374151;color:#fff}.healthy,.ok,.recent,.approved{background:#164e3b;color:#b9f4d0}.down,.unverified,.mismatch,.overdue{background:#672b30;color:#ffd9dd}.attention,.degraded,.stale{background:#624616;color:#fff0bd}a{color:#151515;background:#ffc809;border-radius:8px;padding:10px 14px;text-decoration:none;font-weight:600}code{overflow-wrap:anywhere}footer{margin-top:24px;line-height:1.6}</style></head><body><main>'+
  '<header><div><div class="muted">PRIVATE OPERATIONS • READ ONLY</div><h1>Technical Admin</h1><p class="muted">Verified reporter signatures · '+esc(new Date(now).toISOString())+'</p></div><a href="/">Refresh</a></header>'+
  '<section class="stats">'+[['Approved businesses',rows.length],['Healthy',counts('healthy')],['Needs attention',rows.length-counts('healthy')]].map(([label,n])=>'<div class="card"><span class="muted">'+label+'</span><span class="number">'+n+'</span></div>').join('')+'</section>'+
  '<section class="grid">'+rows.map(r=>'<article><div class="line"><h2>'+esc(r.label)+'</h2>'+pill(r.state)+'</div><div class="muted">'+esc(r.tenantId)+'</div>'+
    (r.reason?'<p>'+esc(r.reason)+'</p>':'<div class="line"><span>App</span>'+pill(r.app)+'</div><div class="line"><span>Database</span>'+pill(r.database)+'</div><div class="line"><span>Storage</span>'+pill(r.storage)+'</div><div class="line"><span>Mail</span>'+pill(r.mail)+'</div><div class="line"><span>Backup</span>'+pill(r.backup)+'</div><div class="line"><span>Release</span>'+pill(r.version)+'</div><p class="muted">Deployed revision<br><code>'+esc(r.revision)+'</code></p><p class="muted">Last backup: '+esc(r.backupAt)+'</p><p class="muted">Last recovery drill: '+esc(r.restoreAt)+'</p>')+
    '<p class="muted">Approved revision: <code>'+esc(r.approvedRevision)+'</code></p><p class="muted">Observed: '+esc(r.observedAt)+'</p></article>').join('')+
  (rows.length?'':'<p>No current owner-approved access.</p>')+'</section><footer class="muted">Signed reports are attestations, not independent proof of health. No customer records, credentials, deployments or remote controls are available here.</footer></main></body></html>';
}
export function createOpsServer({port,registryFile,reportsDir,auditFile,clock=Date.now}){
  assert(Number.isInteger(port)&&port>=1024&&port<=65535,'Invalid local port');
  const host='127.0.0.1:'+port;
  return createServer((req,res)=>{
    const send=(status,body,type='text/plain; charset=utf-8',extra={})=>{
      res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY',...extra});res.end(body);
    };
    try{
      // Host pin prevents DNS rebinding; block cross-site browser navigation.
      if(req.headers.host!==host||req.headers['sec-fetch-site']==='cross-site')return send(403,'Forbidden');
      if(req.method!=='GET'||req.url!=='/')return send(404,'Not found');
      const now=clock(),registry=validateRegistry(readPrivateJson(registryFile));
      const op=authenticate(registry,req.headers.authorization,now);
      if(!op){
        appendAudit(auditFile,{at:new Date(now).toISOString(),event:'access_denied'});
        return send(401,'Technical operator authentication required','text/plain; charset=utf-8',{'WWW-Authenticate':'Basic realm="Technical Admin", charset="UTF-8"'});
      }
      const rows=visibleStatuses(registry,op,id=>readPrivateReport(reportsDir,id),now);
      appendAudit(auditFile,{at:new Date(now).toISOString(),event:'dashboard_view',operatorId:op.operatorId,tenantIds:rows.map(r=>r.tenantId)});
      return send(200,dashboard(rows,now),'text/html; charset=utf-8');
    }catch{return send(503,'Operations console unavailable');}
  });
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const [registry,reports,audit,rawPort='18445']=process.argv.slice(2);
    assert(registry&&reports&&audit,'Usage: ops-server.mjs <private-registry.json> <private-reports-dir> <private-audit.jsonl> [port]');
    const port=Number(rawPort),server=createOpsServer({port,registryFile:resolve(registry),reportsDir:resolve(reports),auditFile:resolve(audit)});
    server.listen(port,'127.0.0.1',()=>console.log('Technical Admin: http://127.0.0.1:'+port+'/ (local only)'));
  }catch{console.error('STOP: private operations console configuration invalid');process.exitCode=1;}
}
