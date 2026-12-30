'use strict';
const { randomUUID } = require('node:crypto');
const { count, total, withDb, cutoff, key, turnKey, ownerKey } = require('./meter.cjs');
const { device } = require('./sync.cjs');
const { name } = require('./guard.cjs');

// The feature store is local only. The sync client opens meter.sqlite exclusively.
function features(dir, action) {
  const installation = device(dir).id;
  return withDb(dir,db=>{
    db.exec('PRAGMA busy_timeout=250; CREATE TABLE IF NOT EXISTS samples ('+
      'scope TEXT, request TEXT, owner TEXT, ts INTEGER, model TEXT, effort TEXT, window INTEGER, status TEXT,'+
      'input INTEGER, output INTEGER, reasoning INTEGER, cached INTEGER, cache_write INTEGER, tokens INTEGER,'+
      'duration_ms INTEGER, child INTEGER, PRIMARY KEY(scope,request));'+
      'CREATE TABLE IF NOT EXISTS pending (scope TEXT PRIMARY KEY, ts INTEGER, tokens INTEGER, reason TEXT);'+
      'CREATE TABLE IF NOT EXISTS starts (scope TEXT, attempt TEXT, ts INTEGER, PRIMARY KEY(scope,attempt));'+
      'CREATE TABLE IF NOT EXISTS imports (file TEXT PRIMARY KEY, size INTEGER, modified REAL, days INTEGER);'+
      'CREATE INDEX IF NOT EXISTS sample_age ON samples(ts)');
    const scope = e => key([installation,turnKey(e)]);
    return action(db,scope,installation);
  },'features.sqlite');
}

function prune(db,since) {
  for (const table of ['samples','pending','starts']) db.prepare('DELETE FROM '+table+' WHERE ts < ?').run(since);
}

// Preserve a measured duration and explicit failures when enriching from a transcript.
function sampleWriter(db) {
  const live = db.prepare("SELECT 1 FROM samples WHERE scope=? AND (request LIKE 'anon:%' OR (? AND status!='recorded')) LIMIT 1");
  const matched = db.prepare('SELECT 1 FROM samples WHERE scope=? AND request=?');
  const insert = db.prepare('INSERT INTO samples VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) '+
    'ON CONFLICT(scope,request) DO UPDATE SET owner=coalesce(samples.owner,excluded.owner), '+
    ['model','effort','window','input','output','reasoning','cached','cache_write','tokens','duration_ms']
      .map(k=>k+'=coalesce(samples.'+k+',excluded.'+k+')').join(',')+
    ",status=CASE WHEN excluded.status='recorded' OR samples.status='completed' THEN samples.status ELSE excluded.status END "+
    'WHERE samples.owner IS NULL OR samples.owner=excluded.owner');
  return (scope,owner,r,child=false)=>{
    if (!r.id || !Number.isSafeInteger(r.ts) || r.ts<=0) return;
    // Without a shared response ID, prefer the live stream to guessing matches.
    const request=(r.anonymous && r.status ? 'anon:' : '')+key([r.id]);
    if (!r.status && !matched.get(scope,request) && live.get(scope,Number(!!r.anonymous))) return;
    const u = r.usage || {};
    return insert.run(scope,request,owner,r.ts,name(r.model),name(r.effort),count(r.window),r.status || 'recorded',
      count(u.input_tokens ?? u.inputTokens),count(u.output_tokens ?? u.outputTokens),
      count(u.reasoning_output_tokens ?? u.reasoningOutputTokens),count(u.cached_input_tokens ?? u.cachedInputTokens),
      count(u.cache_write_input_tokens ?? u.cacheWriteInputTokens),total(u),count(r.duration),Number(child)).changes;
  };
}

function capture(dir,event) {
  const before = event.hook_event_name === 'PreModelRequest';
  if (!before && !['completed','failed','cancelled'].includes(event.status)) return;
  if (before && !event.request_id) return;
  const attempt = key([event.request_id || randomUUID(),event.attempt_number]);
  const ts = Date.now();
  features(dir,(db,scope)=>{
    const id = scope(event);
    if (before) {
      db.prepare('INSERT OR IGNORE INTO starts VALUES(?,?,?)').run(id,attempt,ts);
      return;
    }
    db.exec('BEGIN IMMEDIATE');
    const start = db.prepare('SELECT ts FROM starts WHERE scope=? AND attempt=?').get(id,attempt);
    const changed=sampleWriter(db)(id,null,{id:event.response_id || attempt,anonymous:!event.response_id,ts,model:event.model,usage:event.token_usage,
      status:event.status,duration:start ? ts-start.ts : null,effort:event.effort,window:event.model_context_window},
      !!event.agent_id || !!(event.thread_id && event.thread_id!==event.session_id));
    db.prepare('DELETE FROM starts WHERE scope=? AND attempt=?').run(id,attempt);
    if (changed) db.prepare("INSERT OR IGNORE INTO pending VALUES(?,?,NULL,'等待轮末')").run(id,ts);
    db.exec('COMMIT');
  });
}

function responseReader(db,scope,owner) {
  const select=db.prepare(`SELECT request,tokens,ts,model,window FROM samples
    WHERE scope=? AND status='completed' AND tokens IS NOT NULL AND request NOT LIKE 'anon:%'
    AND (owner IS NULL OR owner=?) ORDER BY ts,rowid`);
  return event=>select.all(scope(event),owner);
}

// A completed response can precede the transcript flush. Only join on stable IDs.
function includeUnflushed(dir,event,record,trace,read) {
  if (record.tokens==null || trace.partial || !trace.requests.length || trace.requests.some(r=>!r.id || r.anonymous)) return;
  const seen=new Set(trace.requests.map(r=>key([r.id])));
  const live=read ? read(event) : features(dir,(db,scope)=>responseReader(db,scope,ownerKey(record))(event));
  // The host total already covers gaps before the last logged response.
  const last=live.findLastIndex(r=>seen.has(r.request));
  if (last<0 || live[last].request!==[...seen].at(-1)) return;
  for (const r of live.slice(last+1)) {
    if (count(record.tokens+r.tokens)==null) { record.partial=true; break; }
    record.tokens+=r.tokens;
    // The task's local cursor determines whether this response preceded a reset.
    record.liveContext=r;
    record.lastRequest=Math.max(record.lastRequest || 0,r.ts);
    record.confirmed=false;
    delete record.correction;
    delete record.prefixes;
    record.thread=null;
    record.observed=true;
  }
}

function assign(db,id,owner,effort) {
  if (owner) db.prepare('UPDATE samples SET owner=?,effort=coalesce(effort,?) WHERE scope=? AND owner IS NULL')
    .run(owner,name(effort),id);
}

function settle(dir,event,trace,owner,meter,saved) {
  features(dir,(db,scope)=>{
    const id=scope(event),since=cutoff(dir);
    db.exec('BEGIN IMMEDIATE');
    prune(db,since);
    const write=sampleWriter(db);
    if (!meter.mismatch) {
      for (const r of trace.requests) {
        if (r.ts>=since) write(id,owner,r,!!event.agent_id || !!(event.thread_id && event.thread_id!==event.session_id));
      }
    }
    assign(db,id,owner,trace.effort);
    if (saved) db.prepare('DELETE FROM pending WHERE scope=?').run(id);
    else {
      const reason = !owner ? '待核验' : meter.tokens==null ? '缺少用量' : '写入失败';
      db.prepare('INSERT INTO pending VALUES(?,?,?,?) ON CONFLICT(scope) DO UPDATE SET '+
        'tokens=coalesce(excluded.tokens,pending.tokens),reason=excluded.reason')
        .run(id,Date.now(),count(meter.tokens),reason);
    }
    db.exec('COMMIT');
  });
}

function overview(dir,account) {
  return features(dir,db=>{
    const since=cutoff(dir);
    const pending=db.prepare('SELECT reason,count(*) n FROM pending WHERE ts>=? GROUP BY reason').all(since);
    const rows=db.prepare('SELECT model,effort,child,count(*) n,sum(input) inputs,sum(output) outputs,'+
      'sum(reasoning) reasoning,sum(cached) cached,sum(cache_write) writes,round(avg(duration_ms)) duration,'+
      'round(avg(100.0*reasoning/nullif(output,0)),2) reasoning_pct,round(avg(100.0*cached/nullif(input,0)),2) cached_pct,'+
      'round(avg(100.0*output/nullif(input,0)),2) output_pct,round(avg(1000.0*output/nullif(duration_ms,0)),2) throughput '+
      "FROM samples WHERE owner=? AND ts>=? AND status IN ('completed','recorded') AND model IS NOT NULL "+
      'GROUP BY model,effort,child ORDER BY n DESC').all(account.mismatch ? null : ownerKey(account),since);
    return {pending,rows};
  });
}
module.exports = {features,prune,sampleWriter,capture,settle,overview,assign,includeUnflushed,responseReader};
