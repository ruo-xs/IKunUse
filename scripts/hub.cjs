'use strict';
const fs = require('node:fs');
const https = require('node:https');
const { join } = require('node:path');
const { isIPv4 } = require('node:net');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { count, ensureHistory, mergeTurn, ownerKey, withDb, retention } = require('../plugins/ikunuse/src/meter.cjs');
const { config, batchSize, labelPattern, hex } = require('../plugins/ikunuse/src/sync.cjs');
const { attachLive } = require('./live-hub.cjs');
const { validWindow,allocate } = require('../plugins/ikunuse/src/weekly.cjs');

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
  return payload.rows.every(r => r && typeof r.session === 'string' && hex.test(r.session) &&
    typeof r.turn === 'string' && hex.test(r.turn) && count(r.tokens) !== null &&
    count(r.ts) !== null && (r.from==null || (count(r.from) && r.from<=r.ts && r.ts-r.from<=retention)) &&
    (r.until==null || (count(r.until) && Math.abs(r.until-r.ts)<=retention)) &&
    (r.weekly==null || (r.observed!==2 && validWindow(r.weekly,r.tokens) && r.weekly.end===r.until &&
      Object.keys(r.weekly).every(k=>['start','end','reset','opening','closing','progress'].includes(k)))) &&
    [0,1,2].includes(r.observed) && (r.lifetime === null ||
      (count(r.lifetime) > 0 && r.lifetime >= r.tokens)));
}

function ingest(hub, {owner, device, rows, query, filter}) {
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
      const save = mergeTurn(db);
      // A mirrored turn is credited once to its first reporter. Higher-quality
      // totals can correct the row without moving it to another installation.
      const assign = db.prepare('INSERT INTO origins VALUES(?,?,?,?,0) ON CONFLICT(owner,session,turn) ' +
        'DO UPDATE SET shared=1 WHERE origins.device<>excluded.device');
      const now = Date.now();
      const evidence=db.prepare(`INSERT INTO weekly VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(owner,session,turn) DO UPDATE SET
        tokens=excluded.tokens,started=excluded.started,window=excluded.window,source=excluded.source,updated=excluded.updated
        WHERE weekly.tokens<>excluded.tokens OR (weekly.source=excluded.source AND excluded.updated>weekly.updated)
          OR (weekly.window IS NULL AND excluded.window IS NOT NULL AND excluded.updated>=weekly.updated)
          OR (excluded.updated=weekly.updated AND json_array_length(excluded.window,'$.progress')>json_array_length(weekly.window,'$.progress'))`);
      const accepted=db.prepare('SELECT tokens,observed FROM history WHERE owner=? AND session=? AND turn=?');
      const statuses = rows.map(r => {
        if (r.ts < now - retention) return 'expired';
        if (r.ts > now + 300000 || r.until > now + 300000) return 'future';
        save.run(owner,r.session,r.turn,r.ts,r.tokens,r.lifetime,r.observed);
        assign.run(owner,r.session,r.turn,device.id);
        if (r.from || r.until) {
          const saved=accepted.get(owner,r.session,r.turn);
          if (saved.tokens===r.tokens && saved.observed===r.observed) {
            const window=r.weekly?.start>=now-retention && r.weekly.end<=now+300000 ? JSON.stringify(r.weekly) : null;
            evidence.run(owner,r.session,r.turn,r.tokens,r.from??null,window,device.id,r.until??0);
          }
        }
        return 'ok';
      });
      const result = {owner,statuses,weeklyVersion:1};
      if (query) {
        // Recompute from all retained turns, independently of display pagination and arrival order.
        const turns=db.prepare(`SELECT h.session,h.turn,h.tokens,h.observed,max(h.ts,coalesce(w.updated,0)) ts,o.device,w.started AS "from",w.window
          FROM history h JOIN origins o USING(owner,session,turn)
          LEFT JOIN weekly w ON w.owner=h.owner AND w.session=h.session AND w.turn=h.turn AND w.tokens=h.tokens
          WHERE h.owner=? ORDER BY ts DESC,h.session,h.turn`).all(owner);
        for (const r of turns) {
          r.weekly=JSON.parse(r.window);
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
        const {shares,totals}=allocate(turns);
        // Bound the response only after attribution across the entire ledger.
        const visible=device ? result.history : turns.slice(0,2048);
        const selected={},resets=new Set();
        for (const r of visible) {
          const id=r.session+r.turn;
          if (!shares[id]) continue;
          selected[id]=shares[id];
          resets.add(shares[id].reset);
        }
        result.weekly={shares:selected,totals:totals.filter(p=>resets.has(p.reset))};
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
      end(200,ingest(hub,payload));
      if (payload.rows.length) live.changed();
    } catch { end(400); }
  });
  app.maxConnections=128;
  const live=attachLive(app,cfg.owner,authorized,validDevice,()=>
    ingest(hub,{owner:cfg.owner,rows:[],query:true,filter:''}));
  return {app,host:cfg.host,port:cfg.port};
}

module.exports = { initialize, initOwner, server };
