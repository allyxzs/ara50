import { createServer } from 'node:http';
import { createHmac, timingSafeEqual, randomUUID, createHash } from 'node:crypto';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, extname, join, resolve, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const envFile = join(root, '.env');
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2].replace(/^(["'])(.*)\1$/, '$2');
  }
}

const config = {
  port: Number(process.env.PORT || 3400),
  secret: process.env.WEBHOOK_SECRET || 'dev_webhook_secret_change_me',
  adminToken: process.env.ADMIN_TOKEN || 'dev_admin_token_change_me',
  targetUrl: process.env.TARGET_URL || '',
  dbPath: resolve(root, process.env.DB_PATH || './data/ara50.sqlite'),
  maxAttempts: Math.max(1, Number(process.env.MAX_ATTEMPTS || 5)),
  retryBaseMs: Math.max(250, Number(process.env.RETRY_BASE_MS || 1500)),
  signatureToleranceSeconds: Number(process.env.SIGNATURE_TOLERANCE_SECONDS || 300),
  maxBodyBytes: Math.min(10_000_000, Number(process.env.MAX_BODY_BYTES || 1_048_576)),
};

mkdirSync(dirname(config.dbPath), { recursive: true });
const db = new DatabaseSync(config.dbPath);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    event_key TEXT NOT NULL,
    payload TEXT NOT NULL,
    headers TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','delivered','dead_letter')),
    attempts INTEGER NOT NULL DEFAULT 0,
    received_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    target_status INTEGER,
    last_error TEXT,
    response_preview TEXT,
    UNIQUE(source, event_key)
  );
  CREATE INDEX IF NOT EXISTS events_status_due ON events(status, next_attempt_at, received_at);
  CREATE INDEX IF NOT EXISTS events_received ON events(received_at DESC);
`);
// Recover work left in flight by a process restart.
db.prepare("UPDATE events SET status='pending', updated_at=? WHERE status='processing'").run(new Date().toISOString());

const statements = {
  insert: db.prepare(`INSERT INTO events(id,source,event_key,payload,headers,received_at,updated_at)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(source,event_key) DO NOTHING`),
  getKey: db.prepare('SELECT id,status FROM events WHERE source=? AND event_key=?'),
  due: db.prepare("SELECT * FROM events WHERE status='pending' AND next_attempt_at<=? ORDER BY received_at LIMIT 1"),
  claim: db.prepare("UPDATE events SET status='processing', attempts=attempts+1, updated_at=? WHERE id=? AND status='pending'"),
  delivered: db.prepare("UPDATE events SET status='delivered',updated_at=?,target_status=?,last_error=NULL,response_preview=? WHERE id=?"),
  failed: db.prepare("UPDATE events SET status=?,updated_at=?,next_attempt_at=?,last_error=? WHERE id=?"),
  stats: db.prepare("SELECT status,COUNT(*) AS count FROM events GROUP BY status"),
  list: db.prepare(`SELECT id,source,event_key,status,attempts,received_at,updated_at,next_attempt_at,target_status,last_error,response_preview
    FROM events WHERE (?='' OR status=?) ORDER BY received_at DESC LIMIT ?`),
  one: db.prepare('SELECT * FROM events WHERE id=?'),
  requeue: db.prepare("UPDATE events SET status='pending',attempts=0,next_attempt_at=0,updated_at=?,last_error=NULL WHERE id=? AND status='dead_letter'"),
};

const mime = { '.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.svg':'image/svg+xml','.png':'image/png' };
function send(res, status, value, headers={}) {
  const body = typeof value === 'string' ? value : JSON.stringify(value);
  res.writeHead(status, { 'content-type': typeof value === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', 'x-content-type-options':'nosniff', ...headers });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolveBody, reject) => {
    const chunks=[]; let size=0; let tooLarge=false;
    req.on('data', chunk => { size += chunk.length; if (size > config.maxBodyBytes) { if (!tooLarge) reject(Object.assign(new Error('Request body is too large'),{status:413})); tooLarge=true; } else if (!tooLarge) chunks.push(chunk); });
    req.on('end', () => { if (!tooLarge) resolveBody(Buffer.concat(chunks)); });
    req.on('error', reject);
  });
}
function validSignature(body, headers) {
  const signature = headers['x-webhook-signature'] || '';
  const timestamp = headers['x-webhook-timestamp'];
  let signed = body;
  if (timestamp) {
    if (!/^\d{10,13}$/.test(timestamp)) return false;
    const seconds = timestamp.length === 13 ? Math.floor(Number(timestamp)/1000) : Number(timestamp);
    if (config.signatureToleranceSeconds > 0 && Math.abs(Date.now()/1000 - seconds) > config.signatureToleranceSeconds) return false;
    signed = Buffer.concat([Buffer.from(`${timestamp}.`), body]);
  }
  const expected = `sha256=${createHmac('sha256', config.secret).update(signed).digest('hex')}`;
  const a = Buffer.from(signature); const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a,b);
}
function authorized(req) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i,'');
  const a=Buffer.from(token); const b=Buffer.from(config.adminToken);
  return a.length === b.length && timingSafeEqual(a,b);
}
function safeHeaders(headers) {
  const result={};
  for (const [key,value] of Object.entries(headers)) {
    if (/^(content-type|user-agent|x-event-type|x-request-id)$/i.test(key) && typeof value === 'string') result[key]=value.slice(0,500);
  }
  return JSON.stringify(result);
}
function stats() {
  const counts={pending:0,processing:0,delivered:0,dead_letter:0};
  for (const row of statements.stats.all()) counts[row.status]=row.count;
  const total=Object.values(counts).reduce((a,b)=>a+b,0);
  return { counts,total,deliveryEnabled:Boolean(config.targetUrl),maxAttempts:config.maxAttempts };
}

async function handle(req,res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (req.method==='GET' && url.pathname==='/api/health') return send(res,200,{ok:true,service:'ara-50',time:new Date().toISOString()});
  if (req.method==='POST' && url.pathname.startsWith('/webhooks/')) {
    const source=decodeURIComponent(url.pathname.slice('/webhooks/'.length)).slice(0,120);
    if (!source || source.includes('/')) return send(res,400,{error:'Invalid source'});
    let body;
    try { body=await readBody(req); } catch(e) { return send(res,e.status||400,{error:e.message}); }
    if (!validSignature(body,req.headers)) return send(res,401,{error:'Invalid signature'});
    const rawId=req.headers['idempotency-key'] || req.headers['x-event-id'];
    const eventKey=(typeof rawId==='string' && rawId.trim()) ? rawId.trim().slice(0,255) : createHash('sha256').update(body).digest('hex');
    const now=new Date().toISOString(); const id=randomUUID();
    const inserted=statements.insert.run(id,source,eventKey,body.toString('utf8'),safeHeaders(req.headers),now,now);
    const existing=statements.getKey.get(source,eventKey);
    return send(res,inserted.changes ? 202 : 200,{accepted:true,duplicate:!inserted.changes,event_id:existing.id,status:existing.status});
  }
  if (url.pathname.startsWith('/api/')) {
    if (!authorized(req)) return send(res,401,{error:'Admin token required'});
    if (req.method==='POST' && url.pathname==='/api/demo') {
      let input; try { input=JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res,400,{error:'Invalid JSON'}); }
      if (typeof input.payload!=='string' || Buffer.byteLength(input.payload)>config.maxBodyBytes) return send(res,400,{error:'Invalid demo payload'});
      const payload=Buffer.from(input.payload); const eventKey=`demo-${createHash('sha256').update(payload).digest('hex')}`;
      const now=new Date().toISOString(); const id=randomUUID();
      const inserted=statements.insert.run(id,'demo',eventKey,payload.toString(),JSON.stringify({'content-type':'application/json'}),now,now);
      const event=statements.getKey.get('demo',eventKey);
      return send(res,inserted.changes?202:200,{accepted:true,duplicate:!inserted.changes,event_id:event.id,status:event.status});
    }
    if (req.method==='GET' && url.pathname==='/api/stats') return send(res,200,stats());
    if (req.method==='GET' && url.pathname==='/api/events') {
      const state=url.searchParams.get('status')||'';
      if (state && !['pending','processing','delivered','dead_letter'].includes(state)) return send(res,400,{error:'Invalid status filter'});
      const limit=Math.min(100,Math.max(1,Number(url.searchParams.get('limit')||50)));
      return send(res,200,{events:statements.list.all(state,state,limit)});
    }
    const retry=url.pathname.match(/^\/api\/events\/([^/]+)\/retry$/);
    if (req.method==='POST' && retry) {
      const result=statements.requeue.run(new Date().toISOString(),retry[1]);
      if (!result.changes) return send(res,404,{error:'Dead-letter event not found'});
      return send(res,202,{accepted:true,id:retry[1],status:'pending'});
    }
    const detail=url.pathname.match(/^\/api\/events\/([^/]+)$/);
    if (req.method==='GET' && detail) {
      const event=statements.one.get(detail[1]);
      if (!event) return send(res,404,{error:'Event not found'});
      return send(res,200,{...event,headers:JSON.parse(event.headers)});
    }
    return send(res,404,{error:'Not found'});
  }
  const relative=normalize(url.pathname==='/'?'index.html':url.pathname).replace(/^[/\\]+/, '').replace(/^([.][.][/\\])+/, '');
  const file=resolve(root,'public',relative);
  if (!file.startsWith(resolve(root,'public')+'/') && file!==resolve(root,'public','index.html')) return send(res,403,'Forbidden');
  try { const bytes=readFileSync(file); res.writeHead(200,{'content-type':mime[extname(file)]||'application/octet-stream','x-content-type-options':'nosniff'}); return res.end(bytes); }
  catch { return send(res,404,'Not found'); }
}

let working=false;
async function workOnce() {
  if (working || !config.targetUrl) return;
  const event=statements.due.get(Date.now()); if (!event) return;
  const now=new Date().toISOString();
  if (!statements.claim.run(now,event.id).changes) return;
  working=true;
  try {
    const response=await fetch(config.targetUrl,{method:'POST',headers:{'content-type':'application/json','x-ara-event-id':event.id,'x-ara-source':event.source,'x-ara-attempt':String(event.attempts+1)},body:event.payload,signal:AbortSignal.timeout(10_000)});
    const text=(await response.text()).slice(0,1000);
    if (!response.ok) throw Object.assign(new Error(`Destination returned HTTP ${response.status}${text?`: ${text}`:''}`),{targetStatus:response.status});
    statements.delivered.run(new Date().toISOString(),response.status,text,event.id);
  } catch(error) {
    const attempts=event.attempts+1;
    const dead=attempts>=config.maxAttempts;
    const delay=Math.min(300_000,config.retryBaseMs * (2 ** Math.max(0,attempts-1)));
    statements.failed.run(dead?'dead_letter':'pending',new Date().toISOString(),dead?0:Date.now()+delay,String(error.message).slice(0,1000),event.id);
    console.error(`[queue] ${event.id} ${dead?'moved to dead-letter':'retry scheduled'}: ${error.message}`);
  } finally { working=false; }
}

const server=createServer((req,res)=>{handle(req,res).catch(error=>{console.error(error);if(!res.headersSent)send(res,500,{error:'Internal server error'});else res.destroy();});});
server.listen(config.port,()=>console.log(`ARA 50 listening on http://localhost:${config.port} · ${config.targetUrl?'delivery enabled':'delivery paused (set TARGET_URL)'}`));
const poll=setInterval(workOnce,500); poll.unref();
function shutdown(){clearInterval(poll);server.close(()=>{db.close();process.exit(0);});setTimeout(()=>process.exit(1),5000).unref();}
process.on('SIGINT',shutdown); process.on('SIGTERM',shutdown);
