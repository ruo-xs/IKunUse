'use strict';
const fs = require('node:fs');
const https = require('node:https');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { isIPv4 } = require('node:net');
const { withDb, ensureHistory, ownerKey, key, retention, cutoff, count } = require('./meter.cjs');
const { progressReader,windowFor,legacyWindow } = require('./weekly.cjs');
const { shortFor,compactShort } = require('./short.cjs');

const batchSize = 100;
const labelPattern = /^[\p{L}\p{N} _-]{1,32}$/u;
const hex = /^[0-9a-f]{64}$/;
const clientPath = dir => join(dir, 'sync.json');
const targetKey = cfg => key([cfg.owner,cfg.ca,cfg.host,cfg.port]);
const supportsShort = result => result.evidenceVersion===2 && result.shortVersion===1;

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

// A malformed or out-of-range local correction must not block unrelated turns.
function validCorrection(r,c) {
  return !!c && Object.keys(c).every(k=>['base','added','requests','lastAt','closedAt'].includes(k)) &&
    r.observed===1 && count(c.base)>0 && count(c.added)>0 && count(c.requests)>0 &&
    c.base+c.added===r.tokens && count(c.lastAt)>0 && count(c.closedAt)>0 &&
    c.lastAt<=c.closedAt && c.closedAt-c.lastAt<=retention &&
    (!r.from || c.lastAt>=r.from) && c.closedAt<=Math.max(r.ts,r.until||0) &&
    Math.abs(c.closedAt-r.ts)<=retention;
}

// A separate key keeps a 2.0 client reading its original protocol number.
function remember(db,target,version,short) {
  const set=db.prepare('INSERT OR REPLACE INTO protocols VALUES(?,?)');
  set.run(target,version);
  set.run('short:'+target,Number(short));
}

function hasShort(row) {
  // Only a later revision can withdraw a previously recorded sample.
  return count(row.shortRevision)>0 && (row.shortRevision>1 ||
    (row.parts??[row]).some(({shortSamples:s})=>s?.opening || s?.closing || s?.samples?.length));
}

const baseStamp='json_array(h.ts,h.tokens,h.lifetime,h.observed,t.updated,t.state,t.sampled,t.endLeft,coalesce(m.revision,0))';
const baseTables='history h JOIN tasks t USING(owner,session,turn) JOIN task_meta m USING(scope)';

function ignoredRows(db,cfg) {
  const ids=new Set();
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deliveries'").get()){
    const rows=db.prepare(`SELECT h.session,h.turn FROM ${baseTables} JOIN deliveries d USING(session,turn)
      WHERE h.owner=? AND d.target=? AND d.protocol=2 AND d.kind='ignored:'||(SELECT id FROM installation)
      AND d.stamp=${baseStamp} AND t.state='done'`);
    for(const r of rows.iterate(cfg.owner,targetKey(cfg))) ids.add(r.session+r.turn);
  }
  return ids;
}

function shortPending(db,cfg,row,ignored) {
  if (!cfg || !hasShort(row) || !count(row.tokens) ||
      !['done','interrupted'].includes(row.state) || row.started<Date.now()-retention) return false;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deliveries'").get()) return true;
  if ((ignored??ignoredRows(db,cfg)).has(row.session+row.turn)) return false;
  return !db.prepare(`SELECT 1 FROM deliveries WHERE target=? AND protocol=2 AND kind='short'
    AND session=? AND turn=? AND json_extract(stamp,'$[0]')=? AND json_extract(stamp,'$[1]')=?
    AND json_extract(stamp,'$[2]')=?`).get(targetKey(cfg),row.session,row.turn,row.revision,row.tokens,row.shortRevision);
}

// A receipt covers the transmitted revision only. A changed request, task,
// window or history row remains eligible even if an older upload finishes last.
function pending({dir,cfg,client,queryStarted,blocked},mode,short,delivered,learned) {
  const target=targetKey(cfg);
  const now=Date.now(),since=now-retention;
  return withDb(dir,db=>{
    const localCutoff=cutoff(dir);
    ensureHistory(db,localCutoff);
    db.exec('CREATE TABLE IF NOT EXISTS deliveries (target TEXT,protocol INTEGER,session TEXT,turn TEXT,kind TEXT,stamp TEXT,ts INTEGER,PRIMARY KEY(target,protocol,session,turn,kind));'+
      'CREATE TABLE IF NOT EXISTS protocols (target TEXT PRIMARY KEY,version INTEGER)');
    if (learned!=null) remember(db,target,learned,short);
    const cached=db.prepare('SELECT version FROM protocols WHERE target=?');
    mode??=cached.get(target)?.version??2;
    short??=cached.get('short:'+target)?.version===1;
    const receiptCutoff=Math.max(localCutoff,since);
    db.prepare('DELETE FROM deliveries WHERE ts<?').run(receiptCutoff);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='receipts'").get())
      db.prepare('DELETE FROM receipts WHERE ts<?').run(receiptCutoff);
    if (delivered?.length) {
      const ack=db.prepare('INSERT OR REPLACE INTO deliveries VALUES(?,?,?,?,?,?,?)');
      db.exec('BEGIN IMMEDIATE');
      try {
        const current=delivered.some(i=>i.short) && db.prepare(`SELECT 1 FROM tasks t
          JOIN task_meta m USING(scope) JOIN task_short s USING(scope)
          JOIN history h USING(owner,session,turn)
          WHERE t.owner=? AND t.session=? AND t.turn=? AND m.revision=? AND t.tokens=? AND h.tokens=t.tokens
            AND s.revision=? AND t.state IN ('done','interrupted') AND h.ts>=?`);
        const currentBase=delivered.some(i=>i.checkBase) && db.prepare(`SELECT 1 FROM ${baseTables}
          WHERE h.owner=? AND h.session=? AND h.turn=? AND h.ts>=? AND ${baseStamp}=?`);
        for (const {data,signal,short,bound,ignored,checkBase,stamp,protocol,ts} of delivered){
          if (short && !current.get(cfg.owner,data.session,data.turn,data.revision,data.tokens,data.shortRevision,receiptCutoff)) continue;
          if (checkBase && !currentBase.get(cfg.owner,data.session,data.turn,receiptCutoff,stamp)) continue;
          const kind=ignored?'ignored:'+client.id:bound?'bound:'+data.started:short?'short':signal?'state':'turn';
          ack.run(target,protocol,data.session,data.turn,kind,stamp,ts??data.ts);
        }
        db.exec('COMMIT');
      } catch(e) {db.exec('ROLLBACK');throw e;}
    }
    // Keep the task and its request progress on the same SQLite snapshot.
    db.exec('BEGIN');
    const has=table=>db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
    const details=!!mode && has('tasks'),meta=details && has('task_meta');
    const joinMeta=meta?' LEFT JOIN task_meta m ON m.scope=t.scope ':' ';
    const revision=meta?'coalesce(m.revision,0)':'0';
    const queue=[],ignored=mode===2 && meta && ignoredRows(db,cfg);
    // A user can close the overlay while the task is running. Persist its
    // presence independently of the transient WSS connection and token rows.
    if (mode===2 && details) {
      const start=meta?"coalesce(json_extract(m.data,'$.segmentAt'),t.started)":"t.started";
      const states=db.prepare(`SELECT t.session,t.turn,${start} started,t.updated ts,t.state,t.tokens,${revision} revision,
        ${meta?'m.data':'NULL'} meta,d.stamp
        FROM tasks t ${joinMeta} LEFT JOIN deliveries d ON d.target=? AND d.protocol=2 AND d.kind='state'
          AND d.session=t.session AND d.turn=t.turn
        WHERE t.owner=? AND t.updated>=? AND (t.state='active' OR
          (t.state IN ('done','interrupted') AND (t.tokens IS NULL ${meta?"OR json_array_length(m.data,'$.parts')>0":''})))
        ORDER BY (t.updated>?), t.updated`);
      for(const {stamp:old,meta:raw,...data} of states.iterate(target,cfg.owner,since,now+300000)){
        if (blocked.has('state'+data.session+data.turn)) continue;
        if (!data.started || data.started>data.ts || data.started<since) data.started=null;
        const m=JSON.parse(raw||'{}');
        if (data.started) data.priorSegments=require('./tasks.cjs').priorSegments(m,since);
        if (data.priorSegments && data.priorSegments.length<m.parts.length) data.priorIncomplete=true;
        if (data.state!=='active' && data.tokens!=null &&
            (!data.priorSegments || data.priorSegments.length!==m.parts.length || ignored.has(data.session+data.turn))) continue;
        if (data.state==='interrupted' && m.missing) data.missing=true;
        const stamp=JSON.stringify([data.ts,data.state,data.tokens,data.revision,data.started,data.priorSegments,data.missing,data.priorIncomplete]);
        if (old===stamp) continue;
        queue.push({data,signal:true,stamp});
        if (queue.length===batchSize) break;
      }
    }
    const taskFields=details?',t.scope,t.started,t.updated,t.state,t.tokens taskTokens,'+
      'CASE WHEN t.startOwner=h.owner AND t.tokens=h.tokens THEN t.sampled END sampled,t.startLeft opening,t.startReset,t.endLeft closing,t.endReset'+(meta?',m.revision,m.data taskMeta':''):'';
    const stamp=meta?baseStamp:'json_array(h.ts,h.tokens,h.lifetime,h.observed'+(details?',t.updated,t.state,t.sampled,t.endLeft,0':'')+')';
    const rows=db.prepare(`SELECT h.session,h.turn,h.ts,h.tokens,h.lifetime,h.observed,${stamp} stamp ${taskFields}
      FROM history h ${details?'LEFT JOIN tasks t ON t.owner=h.owner AND t.session=h.session AND t.turn=h.turn '+joinMeta:''}
      WHERE h.owner=? AND h.ts>=? ${details?"AND (t.state IS NULL OR t.state NOT IN ('active','pending'))":''}
        ${meta?"AND coalesce(json_extract(m.data,'$.missing'),0)=0":''}
        AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.target=? AND d.protocol=? AND d.kind IN ('turn',?)
          AND d.session=h.session AND d.turn=h.turn AND d.stamp=${stamp})
      ORDER BY (${details?'max(h.ts,coalesce(t.updated,0))':'h.ts'}>?),h.ts LIMIT ?`)
      .all(cfg.owner,since,target,mode,'ignored:'+client.id,now+300000,batchSize);
    const attempts=progressReader(db);
    for(const r of rows){
      const {session,turn,ts,tokens,lifetime,observed}=r;
      const data={session,turn,ts,tokens,lifetime,observed};
      if (r.started>=since && r.started<=ts && ts-r.started<=retention) data.from=r.started;
      if (r.updated>=since && ['done','interrupted','partial'].includes(r.state)){
        r.owner=cfg.owner;
        if (r.taskMeta) require('./tasks.cjs').enrichTask(db,r,{revision:r.revision,data:r.taskMeta,short:null});
        data.until=r.updated;
        const w=r.sampled>=since && r.taskTokens===tokens ? windowFor(r,attempts) : null;
        if (w?.end===r.updated) data.weekly=legacyWindow(w);
        if(mode===2) {
          data.evidence={revision:r.revision||0,state:r.state,confirmed:observed===0 && !!r.confirmed,window:w};
          if (validCorrection(data,r.correction))
            data.evidence.correction=r.correction;
        }
      }
      queue.push({data,stamp:r.stamp,signal:false,checkBase:!!(meta && r.taskMeta && data.evidence)});
    }
    if (short && mode===2 && meta && has('task_short')) {
      const candidates=db.prepare(`SELECT h.session,h.turn,h.ts,h.tokens,h.observed,s.data shortData,s.revision shortRev ${taskFields}
        FROM history h JOIN tasks t USING(owner,session,turn) JOIN task_meta m USING(scope)
        JOIN task_short s USING(scope)
        WHERE h.owner=? AND h.ts>=? AND t.started>=? AND t.started<=h.ts AND t.updated>=?
          AND t.state IN ('done','interrupted') AND h.tokens>0 AND t.tokens=h.tokens AND h.observed<>2
          AND s.revision>0 AND CASE WHEN json_valid(s.data) THEN json_type(s.data)='array' END
          AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.target=?
            AND d.protocol=2 AND d.kind='short' AND d.session=h.session AND d.turn=h.turn
            AND json_extract(d.stamp,'$[0]')=m.revision AND json_extract(d.stamp,'$[1]')=h.tokens
            AND json_extract(d.stamp,'$[2]')=s.revision)
        ORDER BY (max(h.ts,t.updated)>?),h.ts`);
      let n=0;
      for (const r of candidates.iterate(cfg.owner,since,since,since,target,now+300000)){
        const {session,turn,ts,tokens,revision}=r;
        if (blocked.has(session+turn) || ignored.has(session+turn)) continue;
        r.owner=cfg.owner;
        require('./tasks.cjs').enrichTask(db,r,{revision,data:r.taskMeta,short:{revision:r.shortRev,data:r.shortData}});
        if (!hasShort(r)) continue;
        const {shortRevision}=r;
        const data={session,turn,tokens,revision,shortRevision,short:shortFor(r,attempts)};
        // Fixed per-entry budget makes the transmitted precision independent of batch order.
        if (Buffer.byteLength(JSON.stringify(data))>63000) data.short=compactShort(data.short);
        if (Buffer.byteLength(JSON.stringify(data))>63000) data.short=null;
        const stamp=JSON.stringify([revision,tokens,shortRevision,key([data])]);
        queue.push({data,stamp,ts,until:r.updated,short:true});
        if (++n===batchSize) break;
      }
    }
    if (mode===2 && meta && count(queryStarted) && queryStarted<=now) {
      const bounds=db.prepare(`WITH edges AS (
        SELECT t.session,t.turn,coalesce(json_extract(m.data,'$.segmentAt'),t.started) started,t.updated ts,m.revision
        FROM tasks t JOIN task_meta m USING(scope) WHERE t.state='pending' AND t.owner=?
          AND coalesce(json_extract(m.data,'$.unbound'),0)=0
        UNION ALL
        SELECT t.session,t.turn,p.value->>'started',p.value->>'updated',p.value->>'boundRevision'
        FROM tasks t JOIN task_meta m USING(scope),json_each(m.data,'$.parts') p
        WHERE t.owner=? AND (t.state IN ('active','pending') OR m.data->>'missing') AND p.value->>'boundRevision'>0)
        SELECT * FROM edges e WHERE started BETWEEN ? AND ts AND ts<=?
          AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.target=? AND d.protocol=2 AND d.kind='bound:'||e.started
            AND d.session=e.session AND d.turn=e.turn AND d.stamp=json_array(e.started,e.ts,e.revision))
        ORDER BY ts`);
      let n=0;
      for (const data of bounds.iterate(cfg.owner,cfg.owner,since,queryStarted,target)){
        if (blocked.has('bound'+data.session+data.turn+data.started)) continue;
        queue.push({data,bound:true,stamp:JSON.stringify([data.started,data.ts,data.revision])});
        if (++n===batchSize) break;
      }
    }
    db.exec('COMMIT');
    queue.sort((a,b)=>Number(future(a.short?a:a.data,now))-Number(future(b.short?b:b.data,now)));
    return {queue,mode};
  });
}

function future(row,now){
  return row.ts>now+300000 || row.until>now+300000;
}

function packet(queue,owner,device,manual,filter,mode){
  const body={owner,device,query:manual,filter,rows:[]};
  if(mode===2) Object.assign(body,{evidenceVersion:2,signals:[]});
  let size=Buffer.byteLength(JSON.stringify(body));
  const sent=[];
  for (const item of queue){
    let data=item.data;
    let bytes=Buffer.byteLength(JSON.stringify(data))+1;
    if (bytes>63000 && data.evidence){
      data={...data,weekly:null,evidence:{...data.evidence,window:null}};
      bytes=Buffer.byteLength(JSON.stringify(data))+1;
    }
    if (item.short && !body.shorts) bytes+=Buffer.byteLength(',"shortVersion":1,"shorts":[]');
    if (item.bound && !body.bounds) bytes+=Buffer.byteLength(',"bounds":[]');
    if (size+bytes>65536 || sent.length===batchSize) break;
    size+=bytes;
    if (item.short && !body.shorts) Object.assign(body,{shortVersion:1,shorts:[]});
    (item.bound?(body.bounds??=[]):item.short?body.shorts:item.signal?body.signals:body.rows).push(data);
    sent.push(item);
  }
  if (queue.length && !sent.length) throw new Error('任务证据超过同步上限');
  return {body,sent};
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

async function sync(dir, account, { manual=false, filter='', background=false, cfg=pairing(dir, account),weekly=true,evidence,short } = {}) {
  if (!cfg) return null;
  if (cfg.owner !== ownerKey(account) || account.mismatch) throw new Error('配对文件与当前登录用户或工作区不匹配');
  const client=device(dir);
  const requested=!weekly?0:evidence===false?1:evidence===true?2:null;
  const blocked=new Set();
  const context={dir,cfg,client,queryStarted:account.queryStarted,blocked};
  let {queue,mode}=pending(context,requested,short);
  let accepted=0,expired=0,shortFuture=0;
  if(background && !queue.length) return {accepted:0};
  const deadline=Date.now()+(manual?30000:background?8000:1300);
  do {
    const {body,sent}=packet(queue,cfg.owner,client,manual,filter,mode);
    const timeout=deadline-Date.now();
    if(timeout<1) throw new Error('同步超时，请稍后重试');
    const result=await exchange(cfg,body,timeout);
    const learned=result.evidenceVersion===2?2:result.weeklyVersion===1?1:0;
    const supported=supportsShort(result);
    const protocol=Math.min(learned,mode);
    if(protocol===2 && (result.digest!==key([body.rows,body.signals]) ||
        !Array.isArray(result.acknowledged) || result.acknowledged.length!==body.signals.length ||
        !result.acknowledged.every(s=>['ok','expired','future'].includes(s))))
      throw new Error('同步证据回执无效');
    const statuses=result.statuses,ack=[];
    const verified=supported && body.shorts && result.shortDigest===key([body.shorts]) &&
      Array.isArray(result.shortStatuses) && result.shortStatuses.length===body.shorts.length;
    const extended=protocol===2 && result.lifecycleVersion===1;
    if (extended && (!Array.isArray(result.decisions) || result.decisions.length!==body.rows.length ||
        result.decisionDigest!==key([body.rows,result.decisions]))) throw Error('同步处理结果无效');
    const bounds=extended && body.bounds && result.boundStatuses?.length===body.bounds.length &&
      result.boundDigest===key([body.bounds,result.boundStatuses]);
    let signal=0,row=0,index=0,bound=0,futureCount=0;
    for(const item of sent){
      if (item.bound) {
        if (bounds && result.boundStatuses[bound++]==='ok') ack.push({...item,protocol});
        else blocked.add('bound'+item.data.session+item.data.turn+item.data.started);
        continue;
      }
      if (item.short){
        const status=verified && result.shortStatuses[index++];
        if (status==='ok') ack.push({...item,protocol});
        else {
          if (status==='future') shortFuture++;
          blocked.add(item.data.session+item.data.turn);
        }
        continue;
      }
      if (item.signal && protocol<2) continue;
      const status=item.signal?result.acknowledged[signal++]:statuses[row++];
      if (status==='future'){futureCount++;continue;}
      if (item.signal && !extended && (item.data.priorSegments || item.data.missing ||
          (item.data.state==='done' && item.data.tokens===null))) {
        blocked.add('state'+item.data.session+item.data.turn);
        continue;
      }
      if (!item.signal) {
        const decision=extended && result.decisions[row-1];
        if (decision==='ignored' && item.checkBase && item.data.observed!==0) {
          ack.push({...item,ignored:true,protocol});
          continue;
        }
        if (status==='ok') accepted+=Number(decision!=='stale');
        else expired++;
      }
      ack.push({...item,protocol});
    }
    const nextMode=requested==null?learned:Math.min(learned,requested);
    const next=pending(context,nextMode,supported,ack,learned);
    queue=next.queue;mode=next.mode;
    // Finish the other pages before a rejected first page can be queued again.
    if ((!manual && !(background && blocked.size)) || !queue.length || futureCount)
      return {...result,accepted,expired,future:futureCount+shortFuture,more:queue.length>0,shortRetry:blocked.size>0};
  } while(true);
}

async function pair(dir, account, path) {
  const cfg = config(path);
  if (cfg.owner !== ownerKey(account)) throw new Error('配对文件与当前登录用户或工作区不匹配');
  const client = device(dir);
  const result=await exchange(cfg,{owner:cfg.owner,device:client,rows:[],query:false,filter:''},5000);
  withDb(dir,db=>{
    db.exec('CREATE TABLE IF NOT EXISTS protocols (target TEXT PRIMARY KEY,version INTEGER)');
    const version=result.evidenceVersion===2?2:result.weeklyVersion===1?1:0;
    remember(db,targetKey(cfg),version,supportsShort(result));
  });
  const tmp = join(dir, randomUUID() + '.tmp');
  fs.writeFileSync(tmp,JSON.stringify(cfg),{flag:'wx',mode:0o600});
  fs.renameSync(tmp,clientPath(dir));
}

module.exports = { validCorrection, device, display, sync, pair, pairing, clientPath, config, batchSize, labelPattern, hex, shortPending, supportsShort, ignoredRows };
