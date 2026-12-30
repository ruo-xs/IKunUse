'use strict';
const fs = require('node:fs');
const https = require('node:https');
const { join } = require('node:path');
const { isIPv4 } = require('node:net');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { count, ensureHistory, key, ownerKey, withDb, retention } = require('../plugins/ikunuse/src/meter.cjs');
const { config, batchSize, labelPattern, hex } = require('../plugins/ikunuse/src/sync.cjs');
const { attachLive, validSignal } = require('./live-hub.cjs');
const {validEvidence,validShortEntry,createLedger,writer,shortWriter,selectShorts,lifecycle}=require('./ledger.cjs');
const { validWindow,allocate } = require('../plugins/ikunuse/src/weekly.cjs');
const {allocateShort}=require('../plugins/ikunuse/src/short.cjs');

function initialize(dir, account, host, port=8743) {
  return initOwner(dir,ownerKey(account),host,port);
}

function initOwner(dir,owner,host,port) {
  if (typeof owner!=='string' || !hex.test(owner) || !isIPv4(host) || host === '0.0.0.0' || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('需要已登录账户、本机可访问的 IPv4 地址和有效端口');
  const hub = join(dir,'hub');
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  if (fs.existsSync(hub)) throw new Error('同步目录已存在，未覆盖。请使用 npm run hub 启动');
  const staging = fs.mkdtempSync(join(dir,'hub-init-'));
  try {
    execFileSync('openssl',['req','-config','-','-x509','-newkey','rsa:2048','-nodes','-days','365',
      '-subj','/CN=IKunUse','-addext','subjectAltName=IP:' + host,
      '-keyout','server.key','-out','server.crt'],{cwd:staging,windowsHide:true,stdio:['pipe','ignore','pipe'],
        input:'[req]\ndistinguished_name = dn\n[dn]\nCN = IKunUse\n'});
    const ca = fs.readFileSync(join(staging,'server.crt'),'utf8');
    fs.writeFileSync(join(staging,'pair.json'),JSON.stringify({host,port,owner,ca,token:randomBytes(32).toString('hex')}),{mode:0o600,flag:'wx'});
    fs.renameSync(staging,hub);
  } catch {
    for (const file of ['server.key','server.crt','pair.json']) fs.rmSync(join(staging,file),{force:true});
    fs.rmdirSync(staging);
    throw new Error('初始化失败。请检查 OpenSSL 3、PATH 和数据目录权限后重试');
  }
  return join(hub,'pair.json');
}

function validDevice(d) {
  return typeof d?.id==='string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(d.id) &&
    typeof d.name==='string' && labelPattern.test(d.name) && !!d.name.trim();
}

function valid(payload,owner) {
  if (payload?.owner !== owner || !validDevice(payload.device) ||
      typeof payload.query !== 'boolean' || typeof payload.filter !== 'string' ||
      !/^(?:[0-9a-f-]{8,36})?$/.test(payload.filter) ||
      !Array.isArray(payload.rows) || payload.rows.length > batchSize) return false;
  if (payload.signals!=null && (!Array.isArray(payload.signals) || payload.signals.length>batchSize ||
      !payload.signals.every(validSignal))) return false;
  if (payload.bounds!==undefined && (!Array.isArray(payload.bounds) || payload.bounds.length>batchSize)) return false;
  return payload.rows.every(r => r && typeof r.session === 'string' && hex.test(r.session) &&
    typeof r.turn === 'string' && hex.test(r.turn) && count(r.tokens) !== null &&
    count(r.ts) !== null && (r.from==null || (count(r.from) && r.from<=r.ts && r.ts-r.from<=retention)) &&
    (r.until==null || (count(r.until) && Math.abs(r.until-r.ts)<=retention)) &&
    (r.weekly==null || (r.observed!==2 && validWindow(r.weekly,r.tokens) && r.weekly.end===r.until &&
      Object.keys(r.weekly).every(k=>['start','end','reset','opening','closing','progress'].includes(k)))) &&
    validEvidence(r) && [0,1,2].includes(r.observed) && (r.lifetime === null ||
      (count(r.lifetime) > 0 && r.lifetime >= r.tokens)));
}

const bytes=value=>Buffer.byteLength(JSON.stringify(value));

// Keep pending intervals and the existing weekly attribution ahead of optional detail.
function views(result,visible,weekly,fiveHour,pending,limit){
  const devices=result.devices;
  result.devices=[];
  result.weekly={shares:{},pending,totals:[]};
  result.fiveHour={shares:{},pending,totals:[]};
  let remaining=limit-bytes(result)-64; // Three possible truncation flags.
  function take(n){
    if (remaining<n) return false;
    remaining-=n;
    return true;
  }
  const required=new Set(result.history.map(r=>r.device));
  for (const d of devices) if (required.has(d.id)) take(bytes(d)+1);
  function select(source,out,isWeek){
    const totals=new Map(source.totals.map(p=>[p.reset,p]));
    const used=new Set(),segments=[];
    for (const r of visible){
      const id=r.session+r.turn,s=source.shares[id];
      if (!s) continue;
      const parts=isWeek && s.segments;
      if (isWeek) {
        s.revision=r.revision;
        if (parts) delete s.segments;
      }
      const resets=(isWeek?[s.reset]:s.periods.map(p=>p.reset)).filter(n=>!used.has(n));
      const size=bytes(s)+bytes(id)+2+resets.reduce((n,k)=>n+bytes(totals.get(k))+1,0);
      if (!take(size)) {out.truncated=true;continue;}
      out.shares[id]=s;
      if (parts) segments.push([s,parts]);
      for (const reset of resets) used.add(reset);
    }
    out.totals=source.totals.filter(p=>used.has(p.reset));
    for (const [s,parts] of segments){
      if (take(bytes(parts)+12)) s.segments=parts;
      else out.truncated=true;
    }
  }
  select(weekly,result.weekly,true);
  result.devices=devices.filter(d=>required.has(d.id) || take(bytes(d)+1));
  if (result.devices.length<devices.length) result.truncated=result.fiveHour.truncated=true;
  select(fiveHour,result.fiveHour,false);
}

function ingest(hub, {owner, device, rows, query, filter, signals=[], shorts=[], bounds=[], live},limit=1024*1024) {
  return withDb(hub, db => {
    db.exec('BEGIN IMMEDIATE');
    try {
      ensureHistory(db);
      db.exec('CREATE TABLE IF NOT EXISTS devices (owner TEXT,id TEXT,name TEXT,seen INTEGER,PRIMARY KEY(owner,id));' +
        'CREATE TABLE IF NOT EXISTS weekly (owner TEXT,session TEXT,turn TEXT,tokens INTEGER,started INTEGER,window TEXT,source TEXT,updated INTEGER,PRIMARY KEY(owner,session,turn),'+
        'FOREIGN KEY(owner,session,turn) REFERENCES history(owner,session,turn) ON DELETE CASCADE);'+
        'CREATE TABLE IF NOT EXISTS origins (owner TEXT,session TEXT,turn TEXT,device TEXT,shared INTEGER,PRIMARY KEY(owner,session,turn))');
      db.exec('DELETE FROM origins WHERE NOT EXISTS (SELECT 1 FROM history h WHERE h.owner=origins.owner AND h.session=origins.session AND h.turn=origins.turn)');
      db.prepare('DELETE FROM devices WHERE seen < ? AND NOT EXISTS (SELECT 1 FROM origins o WHERE o.owner=devices.owner AND o.device=devices.id)').run(Date.now()-retention);
      if (device) db.prepare('INSERT OR REPLACE INTO devices VALUES(?,?,?,?)').run(owner,device.id,device.name,Date.now());
      const now=Date.now();
      createLedger(db,now);
      const save=rows.length && writer(db,owner,now), state=lifecycle(db,owner,now);
      const decisions=rows.map(r=>{
        if (r.ts<now-retention) return 'expired';
        if (r.ts>now+300000 || r.until>now+300000 || r.evidence?.correction?.closedAt>now+300000) return 'future';
        const decision=save(device.id,r);
        state.record(device.id,r,decision);
        return decision;
      });
      const statuses=decisions.map(d=>d==='expired'||d==='future'?d:'ok');
      const acknowledged=signals.map(r=>{
        if (r.ts<now-retention) return 'expired';
        if (r.ts>now+300000) return 'future';
        state.record(device.id,r);
        return 'ok';
      });
      const saveShort=shorts.length && shortWriter(db,owner,device.id,now);
      const shortStatuses=shorts.map(s=>{
        if (!validShortEntry(s)) return 'invalid';
        if (rows.some((r,i)=>decisions[i]==='ignored' && r.session===s.session && r.turn===s.turn &&
            r.evidence.revision===s.revision && r.tokens===s.tokens)) return 'unmatched';
        return saveShort(s);
      });
      const result={owner,statuses,weeklyVersion:1,evidenceVersion:2,acknowledged,
        digest:key([rows,signals]),shortVersion:1,shortStatuses,lifecycleVersion:1,
        decisions,decisionDigest:key([rows,decisions])};
      if (bounds.length) {
        result.boundStatuses=bounds.map(r=>state.bound(device.id,r));
        if (!result.boundStatuses.includes('invalid')) result.boundDigest=key([bounds,result.boundStatuses]);
      }
      // A malformed, deeply nested extension must not roll back verified base rows.
      try {result.shortDigest=key([shorts]);}
      catch (e) {if (!(e instanceof RangeError)) throw e;}
      if (live) for(const peer of live) peer.tasks=peer.tasks.filter(r=>state.visible(peer.id,r));
      if (query) {
        // Recompute from all retained turns, independently of display pagination and arrival order.
        const turns=db.prepare(`SELECT h.session,h.turn,h.tokens,h.observed,max(h.ts,coalesce(w.updated,0)) ts,o.device,coalesce(json_extract(a.data,'$.revision'),0) revision,
            coalesce(w.started,(SELECT min(json_extract(peer.data,'$.knownFrom')) FROM reports peer
              WHERE peer.owner=h.owner AND peer.session=h.session AND peer.turn=h.turn AND peer.version=2
              AND json_extract(peer.data,'$.tokens')=h.tokens
              AND max(json_extract(peer.data,'$.ts'),coalesce(json_extract(peer.data,'$.until'),0))=max(h.ts,coalesce(w.updated,0)))) AS "from",w.window,
            json_extract(source.data,'$.segments') segments
          FROM history h JOIN origins o USING(owner,session,turn)
          LEFT JOIN weekly w ON w.owner=h.owner AND w.session=h.session AND w.turn=h.turn AND w.tokens=h.tokens
          LEFT JOIN reports a ON a.owner=h.owner AND a.session=h.session AND a.turn=h.turn AND a.device=o.device AND a.version=2
          LEFT JOIN reports source ON source.owner=h.owner AND source.session=h.session AND source.turn=h.turn
            AND source.device=w.source AND source.version=2 AND json_extract(source.data,'$.tokens')=h.tokens
          WHERE h.owner=? ORDER BY ts DESC,h.session,h.turn`).all(owner);
        for (const r of turns) {
          r.weekly=JSON.parse(r.window);
          r.segments=JSON.parse(r.segments);
          if (r.weekly?.start<now-retention) r.weekly=null;
        }
        result.devices = db.prepare('SELECT d.id,d.name,d.seen,count(h.turn) AS turns, ' +
          'count(DISTINCT h.session) AS sessions,coalesce(sum(h.tokens),0) AS tokens, ' +
          'coalesce(sum(h.observed>0),0) AS estimates,coalesce(sum(o.shared),0) AS shared ' +
          'FROM devices d LEFT JOIN origins o ON o.owner=d.owner AND o.device=d.id ' +
          'LEFT JOIN history h ON h.owner=o.owner AND h.session=o.session AND h.turn=o.turn ' +
          'WHERE d.owner=? GROUP BY d.id ORDER BY tokens DESC,d.id').all(owner);
        const ids = result.devices.filter(d=>d.id.startsWith(filter));
        if (filter && ids.length !== 1) throw new Error('设备标识不存在或不唯一');
        result.history = db.prepare('SELECT h.session,h.turn,h.ts,h.tokens,h.lifetime,h.observed,o.device,o.shared ' +
          'FROM history h JOIN origins o USING(owner,session,turn) WHERE h.owner=? AND (? IS NULL OR o.device=?) ' +
          'ORDER BY h.ts DESC,h.session,h.turn LIMIT 100').all(owner,filter ? ids[0].id : null,filter ? ids[0].id : null);
        const revisions=new Map(turns.map(r=>[r.session+r.turn,r.revision]));
        for (const r of result.history) r.revision=revisions.get(r.session+r.turn);
        const visible=device ? result.history : turns.slice(0,2048);
        const shortTurns=selectShorts(db,owner,turns,now);
        const gaps=state.unknown();
        const weekly=allocate(turns.concat(gaps));
        for (const r of turns) {
          const share=weekly.shares[r.session+r.turn];
          if (share) Object.assign(share,{opening:r.weekly.opening,closing:r.weekly.closing});
        }
        views(result,visible,weekly,allocateShort(shortTurns.concat(gaps)),state.pending(),limit);
        if (!device && shortTurns.slice(visible.length).some(r=>r.short)) result.fiveHour.truncated=true;
      }
      db.exec('COMMIT');
      return result;
    } catch (err) { db.exec('ROLLBACK'); throw err; }
  });
}

function server(dir) {
  const hub = join(dir,'hub');
  const cfg = config(join(hub,'pair.json'));
  const expected = Buffer.from('Bearer ' + cfg.token);
  const authorized=req=>{
    const supplied = Buffer.from(req.headers.authorization || '');
    return supplied.length===expected.length && timingSafeEqual(supplied,expected);
  };
  const app = https.createServer({
    key:fs.readFileSync(join(hub,'server.key')),cert:cfg.ca,minVersion:'TLSv1.2',
    requestTimeout:10000,headersTimeout:5000
  }, async (req,res) => {
    const end = (status,data={}) => {
      res.writeHead(status,{'content-type':'application/json','cache-control':'no-store','connection':'close'});
      res.end(JSON.stringify(data));
    };
    if (req.method !== 'POST' || req.url !== '/v1/sync') return end(404);
    if (!authorized(req)) return end(401);
    try {
      let length=0;
      const chunks=[];
      for await (const chunk of req) {
        length+=chunk.length;
        if (length>65536) return end(413);
        chunks.push(chunk);
      }
      const payload = JSON.parse(Buffer.concat(chunks).toString());
      if (!valid(payload,cfg.owner)) return end(400);
      if (payload.shorts!==undefined && (payload.evidenceVersion!==2 ||
          (payload.shortVersion!==undefined && payload.shortVersion!==1) ||
          !Array.isArray(payload.shorts) || payload.shorts.length>batchSize)) {
        if (!payload.rows.length && !payload.signals?.length) return end(400);
        delete payload.shorts;
      }
      end(200,ingest(hub,{...payload,live:undefined}));
      if (payload.rows.length || payload.signals?.length || payload.shorts?.length || payload.bounds?.length) live.changed();
    } catch { end(400); }
  });
  app.maxConnections=128;
  const live=attachLive(app,cfg.owner,authorized,validDevice,
    (peers,limit)=>ingest(hub,{owner:cfg.owner,rows:[],query:true,filter:'',live:peers},limit),
    (device,signals)=>ingest(hub,{owner:cfg.owner,device,rows:[],signals,query:false}));
  return {app,host:cfg.host,port:cfg.port};
}

module.exports = { initialize, initOwner, server };
