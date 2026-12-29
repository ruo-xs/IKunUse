'use strict';
const fs = require('node:fs');
const https = require('node:https');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { isIPv4 } = require('node:net');
const { withDb, ensureHistory, ownerKey, key, retention, cutoff } = require('./meter.cjs');
const { progressReader,windowFor } = require('./weekly.cjs');

const batchSize = 100;
const labelPattern = /^[\p{L}\p{N} _-]{1,32}$/u;
const hex = /^[0-9a-f]{64}$/;
const clientPath = dir => join(dir, 'sync.json');

// The singleton belongs to this installation, independent of any signed-in user.
// Concurrent first launches agree on the UUID through the unique primary key.
function device(dir, name) {
  if (name !== undefined && (!labelPattern.test(name) || !name.trim())) throw new Error('设备名称请使用 1 到 32 个汉字、字母、数字、空格、下划线或短横线');
  return withDb(dir, db => {
    db.exec('CREATE TABLE IF NOT EXISTS installation (singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT, name TEXT)');
    db.prepare('INSERT OR IGNORE INTO installation VALUES(1,?,?)').run(randomUUID(), '设备');
    if (name !== undefined) db.prepare('UPDATE installation SET name=? WHERE singleton=1').run(name.trim());
    return db.prepare('SELECT id, name FROM installation WHERE singleton=1').get();
  });
}
const display = d => d.name + ' [' + d.id.slice(0,8) + ']';

function config(path) {
  const data = JSON.parse(fs.readFileSync(path,'utf8'));
  if (!data || typeof data.host !== 'string' || !isIPv4(data.host) || !Number.isInteger(data.port) ||
      data.port < 1 || data.port > 65535 || !hex.test(data.owner) || !hex.test(data.token) ||
      typeof data.ca !== 'string' || !data.ca.startsWith('-----BEGIN CERTIFICATE-----')) {
    throw new Error('配对文件格式无效');
  }
  const { host, port, owner, token, ca } = data;
  return { host, port, owner, token, ca };
}

function pairing(dir, account) {
  if (!fs.existsSync(clientPath(dir))) return null;
  const cfg = config(clientPath(dir));
  return cfg.owner === ownerKey(account) ? cfg : null;
}

// Receipts identify the exact row revision that was acknowledged. An update
// made while an earlier batch is in flight therefore remains eligible for upload.
function pending(dir, cfg, sent, weekly) {
  const target = key([cfg.owner, cfg.ca, cfg.host, cfg.port]);
  return withDb(dir, db => {
    ensureHistory(db,cutoff(dir));
    db.exec('CREATE TABLE IF NOT EXISTS receipts (target TEXT, session TEXT, turn TEXT, ts INTEGER, tokens INTEGER, lifetime INTEGER, observed INTEGER, PRIMARY KEY(target,session,turn))');
    db.prepare('DELETE FROM receipts WHERE ts < ?').run(Date.now() - retention);
    if (sent) {
      const ack = db.prepare('INSERT OR REPLACE INTO receipts VALUES(?,?,?,?,?,?,?)');
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const r of sent) ack.run(weekly?target+':'+r.revision:target,r.session,r.turn,r.ts,r.tokens,r.lifetime,r.observed);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    }
    const has=table=>db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
    const details=weekly && has('tasks');
    const revision=details?'coalesce(t.updated,0)':'0';
    const rows=db.prepare('SELECT h.session,h.turn,h.ts,h.tokens,h.lifetime,h.observed,'+revision+' revision ' +
      (details?',t.scope,t.started,t.updated,t.state,CASE WHEN t.startOwner=h.owner AND t.tokens=h.tokens THEN t.sampled END sampled,t.startLeft opening,t.startReset,t.endLeft closing,t.endReset ':'')+
      'FROM history h '+(details?'LEFT JOIN tasks t ON t.owner=h.owner AND t.session=h.session AND t.turn=h.turn ':'')+
      'LEFT JOIN receipts r ON r.target='+ (weekly?"(? || ':' || "+revision+")":"?")+' AND r.session=h.session AND r.turn=h.turn AND r.ts=h.ts ' +
      'AND r.tokens=h.tokens AND r.observed=h.observed AND r.lifetime IS h.lifetime ' +
      'WHERE h.owner=? AND h.ts>=? AND r.turn IS NULL ORDER BY h.ts LIMIT ?').all(target,cfg.owner,Date.now()-retention,batchSize);
    const attempts=progressReader(db);
    return rows.map(r=>{
      const {session,turn,ts,tokens,lifetime,observed,revision}=r;
      const row={session,turn,ts,tokens,lifetime,observed};
      if (r.started && r.started<=ts && r.started>=Date.now()-retention && ts-r.started<=retention) row.from=r.started;
      if (r.updated>=Date.now()-retention && r.updated<=Date.now()+300000 && Math.abs(r.updated-ts)<=retention && ['done','interrupted','partial'].includes(r.state)) {
        row.until=r.updated;
        if (r.sampled>=Date.now()-retention) row.weekly=windowFor(r,attempts);
      }
      Object.defineProperty(row,'revision',{value:revision});
      return row;
    });
  });
}

function exchange(cfg, body, timeout) {
  return new Promise((resolve,reject) => {
    const bytes = Buffer.from(JSON.stringify(body));
    const req = https.request({
      host:cfg.host, port:cfg.port, path:'/v1/sync', method:'POST', agent:false,
      ca:cfg.ca, rejectUnauthorized:true, minVersion:'TLSv1.2',
      headers:{authorization:'Bearer ' + cfg.token,'content-type':'application/json','content-length':bytes.length}
    }, res => {
      const chunks = [];
      let length = 0;
      res.on('data', chunk => {
        length += chunk.length;
        if (length > 1024 * 1024) res.destroy(new Error('同步响应过大'));
        else chunks.push(chunk);
      });
      res.on('error',reject);
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) throw new Error('同步服务拒绝请求 (' + res.statusCode + ')');
          const result = JSON.parse(Buffer.concat(chunks).toString());
          if (!Array.isArray(result.statuses) || result.statuses.length !== body.rows.length ||
              !result.statuses.every(s=>['ok','expired','future'].includes(s)) ||
              result.owner !== cfg.owner) throw new Error('同步回执无效');
          resolve(result);
        } catch (err) { reject(err); }
      });
    });
    const timer = setTimeout(() => req.destroy(new Error('同步超时')),timeout);
    req.on('close',()=>clearTimeout(timer));
    req.on('error',reject);
    req.end(bytes);
  });
}

async function sync(dir, account, { manual=false, filter='', background=false, cfg=pairing(dir, account),weekly=true } = {}) {
  if (!cfg) return null;
  if (cfg.owner !== ownerKey(account)) throw new Error('配对文件与当前登录用户或工作区不匹配');
  const client = device(dir);
  let rows = pending(dir,cfg,null,weekly);
  let accepted = 0, expired = 0;
  if (background && !rows.length) return {accepted:0};
  const deadline = Date.now() + (manual ? 30000 : background ? 8000 : 1300);
  do {
    // Remain below the original hub's 64 KiB request limit, including progress points.
    if (rows.length>50 && rows.some(r=>r.weekly)) rows=rows.slice(0,50);
    const timeout = deadline - Date.now();
    if (timeout < 1) throw new Error('同步超时，请稍后重试');
    const result = await exchange(cfg, {
      owner:cfg.owner, device:client, rows, query:manual, filter
    }, timeout);
    const statuses = result.statuses;
    accepted += statuses.filter(s=>s==='ok').length;
    expired += statuses.filter(s=>s==='expired').length;
    const future = statuses.filter(s=>s==='future').length;
    // Expired rows have reached the hub's retention limit. Future timestamps
    // remain pending. Older valid rows are always sent first.
    const resolved = rows.filter((_,i)=>statuses[i]!=='future');
    // An older hub can acknowledge tokens only. Keep the samples eligible for backfill.
    weekly &&= result.weeklyVersion===1;
    const next = rows.length ? pending(dir,cfg,resolved,weekly) : [];
    if (!manual || !next.length || future) return {...result,accepted,expired,future,more:next.length>0};
    rows = next;
  } while (true);
}

async function pair(dir, account, path) {
  const cfg = config(path);
  if (cfg.owner !== ownerKey(account)) throw new Error('配对文件与当前登录用户或工作区不匹配');
  const client = device(dir);
  await exchange(cfg,{owner:cfg.owner,device:client,rows:[],query:false,filter:''},5000);
  const tmp = join(dir, randomUUID() + '.tmp');
  fs.writeFileSync(tmp,JSON.stringify(cfg),{flag:'wx',mode:0o600});
  fs.renameSync(tmp,clientPath(dir));
}

module.exports = { device, display, sync, pair, pairing, clientPath, config, batchSize, labelPattern, hex };
