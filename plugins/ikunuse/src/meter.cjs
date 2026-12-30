'use strict';
const { mkdirSync, openSync, fstatSync, readSync, closeSync, readFileSync, appendFileSync } = require('node:fs');
const { join, isAbsolute } = require('node:path');
const { homedir } = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { mergeIdentity } = require('./identity.cjs');

function count(n) { return Number.isSafeInteger(n) && n >= 0 ? n : null; }
function percent(tokens, total, digits = 6) {
  if (count(tokens) == null || !count(total) || tokens > total) return null;
  if (tokens === 0) return '0%';
  const value = tokens / total * 100;
  if (value < 10 ** -digits) return '<' + (10 ** -digits) + '%';
  return Number(value.toFixed(digits)) + '%';
}

function total(usage) {
  if (!usage) return null;
  const explicit = count(usage.total_tokens ?? usage.totalTokens);
  if (explicit !== null) return explicit;
  const input = count(usage.input_tokens ?? usage.inputTokens);
  const output = count(usage.output_tokens ?? usage.outputTokens);
  // Cached input and reasoning output are already part of these counters.
  return input === null || output === null ? null : count(input + output);
}

const key = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const defaultDir = () => join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'ikunuse');
const retention = 7 * 86400000;
const turnKey = event => key([event.session_id, event.thread_id || event.session_id, event.turn_id, event.agent_id || null]);

function issue(dir, stage, error) {
  if (!dir || !isAbsolute(dir)) return;
  try {
    mkdirSync(dir,{recursive:true,mode:0o700});
    const code = /^[A-Z_0-9]{1,40}$/.test(error?.code) ? error.code : 'ERROR';
    const reason = Number.isInteger(error?.errcode) ? code + '/' + error.errcode : code;
    appendFileSync(join(dir,'errors.log'),new Date().toISOString()+' '+stage+' '+reason+'\n',{mode:0o600});
  } catch { /* A read-only directory may also prevent diagnostics. */ }
}

function retentionDays(dir) {
  let days = 90;
  try {
    const settings = JSON.parse(readFileSync(join(dir,'storage.json'),'utf8').replace(/^\uFEFF/,''));
    if (count(settings?.retentionDays) === null) throw new Error();
    days = settings.retentionDays;
  } catch (e) {
    if (e.code !== 'ENOENT') {
      issue(dir,'storage-settings',e);
      return 0; // Invalid settings must not shorten retention.
    }
  }
  return days;
}

function cutoff(dir) {
  const days=retentionDays(dir);
  return days ? Math.max(0,Date.now()-days*86400000) : 0;
}

function withDb(dir, action, file = 'meter.sqlite') {
  if (!dir || !isAbsolute(dir)) return {};
  const { DatabaseSync } = require('node:sqlite');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, file));
  try {
    db.exec('PRAGMA busy_timeout = 500');
    return action(db);
  } finally { db.close(); }
}

// Device-local fallback for hosts with no transcript or a delayed flush.
// No prompt, response text, account identifier or plain thread ID is retained.
function ensureAttempts(db) {
  db.exec('CREATE TABLE IF NOT EXISTS attempts (turn TEXT, request TEXT, tokens INTEGER, ts INTEGER, PRIMARY KEY(turn,request))');
}

function attempts(event, dir) {
  const turn = turnKey(event);
  return withDb(dir, db => {
    ensureAttempts(db);
    if (event.hook_event_name === 'PostModelRequest') {
      const tokens = total(event.token_usage);
      if (tokens == null && event.status !== 'completed') return {};
      const request = event.response_id ? key(['response', event.response_id]) :
        key(['attempt', event.request_id || randomUUID(), event.attempt_number]);
      db.prepare(`INSERT INTO attempts VALUES(?,?,?,?)
        ON CONFLICT(turn,request) DO UPDATE SET tokens=excluded.tokens
        WHERE attempts.tokens IS NULL AND excluded.tokens IS NOT NULL`)
        .run(turn, request, tokens, Date.now());
      return {};
    }
    db.prepare('DELETE FROM attempts WHERE ts < ?').run(cutoff(dir));
    const row = db.prepare('SELECT sum(tokens) AS tokens, count(*) - count(tokens) AS missing FROM attempts WHERE turn=?').get(turn);
    return { tokens: count(row.tokens), partial: row.missing > 0 };
  });
}

function ownerKey(account) {
  return account?.userId && account.accountId ? key([account.userId, account.accountId]) : null;
}

function ensureHistory(db, since = Date.now() - retention) {
  db.exec('CREATE TABLE IF NOT EXISTS history (owner TEXT, session TEXT, turn TEXT, ts INTEGER, tokens INTEGER, lifetime INTEGER, observed INTEGER, PRIMARY KEY(owner,session,turn))');
  db.prepare('DELETE FROM history WHERE ts < ?').run(since);
}

// Keep the original footer separate from token totals that recovery may correct.
function ensureLocalHistory(db, since, inTransaction=false) {
  ensureHistory(db,since);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_shares'").get()) return;
  const own=!inTransaction;
  if (own) db.exec('BEGIN IMMEDIATE');
  db.exec(`
    CREATE TABLE IF NOT EXISTS account_shares (
      owner TEXT, session TEXT, turn TEXT, shareTokens INTEGER NOT NULL, share TEXT NOT NULL,
      PRIMARY KEY(owner,session,turn,shareTokens,share),
      FOREIGN KEY(owner,session,turn) REFERENCES history(owner,session,turn) ON DELETE CASCADE)`);
  const insert=db.prepare('INSERT OR IGNORE INTO account_shares VALUES(?,?,?,?,?)');
  for (const row of db.prepare('SELECT * FROM history WHERE lifetime IS NOT NULL').iterate()) {
    const share=percent(row.tokens,row.lifetime);
    if (share) insert.run(row.owner,row.session,row.turn,row.tokens,share);
  }
  if (own) db.exec('COMMIT');
}

// Both the local and shared ledger count one row per owner/session/turn,
// regardless of the device, retry count, or order of delivery.
function mergeTurn(db) {
  return db.prepare(`INSERT INTO history VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(owner,session,turn) DO UPDATE SET
        ts = CASE WHEN excluded.tokens > history.tokens THEN excluded.ts ELSE history.ts END,
        tokens = excluded.tokens, observed = excluded.observed,
        lifetime = CASE WHEN excluded.tokens = history.tokens THEN coalesce(history.lifetime,excluded.lifetime)
                   ELSE excluded.lifetime END
      WHERE excluded.observed < history.observed
         OR (excluded.observed = history.observed AND excluded.tokens > history.tokens)
         OR (excluded.observed = history.observed AND excluded.tokens = history.tokens
             AND history.lifetime IS NULL AND excluded.lifetime IS NOT NULL)`);
}

function readSaved(db, owner, session, turn) {
  const saved=db.prepare('SELECT tokens, lifetime, observed FROM history WHERE owner=? AND session=? AND turn=?')
    .get(owner, session, turn);
  if (!saved) return;
  saved.share=percent(saved.tokens,saved.lifetime);
  if (saved.share) db.prepare('INSERT OR IGNORE INTO account_shares VALUES(?,?,?,?,?)')
    .run(owner,session,turn,saved.tokens,saved.share);
  return saved;
}

function history(dir, account, entry, limit = 20) {
  const owner = ownerKey(account);
  if (!owner) return [];
  return withDb(dir, db => {
    ensureLocalHistory(db,cutoff(dir));
    if (!entry) {
      const rows=db.prepare('SELECT session,turn,ts,tokens,lifetime,observed FROM history WHERE owner=? ORDER BY ts DESC LIMIT ?').all(owner,limit);
      const shares=db.prepare('SELECT shareTokens,share FROM account_shares WHERE owner=? AND session=? AND turn=? ORDER BY rowid DESC');
      for (const row of rows) row.shares=shares.all(owner,row.session,row.turn);
      return rows;
    }
    const { event, meter } = entry;
    // Lower rank is better: host aggregate, local estimate, partial estimate.
    const rank = meter.partial ? 2 : Number(!!meter.observed);
    const total = count(account.lifetime);
    const denominator = total && total >= meter.tokens ? total : null;
    const session = key([event.session_id]);
    const turn = key([event.turn_id]);
    db.exec('BEGIN IMMEDIATE');
    mergeTurn(db)
      .run(owner, session, turn, Date.now(), meter.tokens, denominator, rank);
    const saved=readSaved(db,owner,session,turn);
    db.exec('COMMIT');
    return saved;
  });
}

// A host total covers its own response and the entire prefix, never a later response.
// Both the live hook and full-file recovery use the same ordered, deduplicated stream.
function measureRequests(requests,closedAt,truncated=false) {
  const seen=new Map();
  for (const r of requests) {
    const id=r.id || r;
    const prior=seen.get(id);
    if (!prior) seen.set(id,r);
    else {
      if (r.aggregate!=null) {prior.aggregate=r.aggregate;prior.thread=r.thread;}
      if (total(prior.usage)===null) prior.usage=r.usage;
    }
  }
  const rows=Array.from(seen.values());
  if (!rows.length) return {};
  const last=rows.at(-1);
  const valid=rows.every(r=>count(r.ts)>0);
  const result={lastRequest:valid ? rows.reduce((max,r)=>Math.max(max,r.ts),0) : null};
  const stable=!truncated && rows.every(r=>typeof r.id==='string' && r.id && !r.anonymous);
  const prefix=rows.findLastIndex(r=>r.aggregate!=null);
  const anchor=rows[prefix];
  const tail=rows.slice(prefix+1);
  const amounts=tail.map(r=>total(r.usage));
  const missing=amounts.includes(null);
  const added=amounts.reduce((sum,n)=>sum+(n??0),0);
  if (!anchor && !amounts.some(n=>n!=null)) return result;
  result.tokens=count((anchor?.aggregate??0)+added);
  if (result.tokens===null) return result;
  const ordered=valid && rows.every((r,i)=>!i || r.ts>=rows[i-1].ts);
  const onePart=rows.every(r=>r.segment===last.segment);
  const complete=stable && ordered && onePart && result.lastRequest<=closedAt;
  if (complete) result.prefixes=rows.slice(0,-1).filter(r=>r.aggregate!=null).map(r=>r.aggregate);
  if (!tail.length) {
    result.thread=anchor.thread;
    result.confirmed=stable && ordered && result.lastRequest<=closedAt;
  } else {
    result.observed=true;
    result.partial=missing || !stable;
    result.thread=null;
    if (complete && !missing && anchor?.aggregate>0 && added>0)
      result.correction={base:anchor.aggregate,added,requests:tail.length,lastAt:result.lastRequest,closedAt};
  }
  return result;
}

// Bound I/O even for multi-gigabyte chats. The first line carries the owner,
// the most recent records near EOF carry the cumulative counters.
function readLines(path, trace, headerOnly) {
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    const chunk = (pos, length) => {
      const buf = Buffer.alloc(length);
      return buf.toString('utf8', 0, readSync(fd, buf, 0, length, pos));
    };
    const limit = 8 * 1024 * 1024;
    if (headerOnly) {
      const first=chunk(0,Math.min(size,65536));
      if (first.includes('\n') || first.length===size) return [first.split('\n',1)[0]];
      const head=chunk(0,Math.min(size,limit));
      return [head.includes('\n') || size<=limit ? head.split('\n',1)[0] : null];
    }
    if (size <= limit) return chunk(0, size).split('\n');
    if (trace) trace.partial = true;
    const first = 1024 * 1024;
    let head = chunk(0, first);
    if (!head.includes('\n')) head = chunk(0, limit);
    const end = head.indexOf('\n');
    const header = end < 0 ? null : head.slice(0, end);
    return [header, ...chunk(size - limit, limit).split('\n').slice(1)];
  } finally { closeSync(fd); }
}

function consistentIds(p) {
  return ['session','thread','turn','agent','response'].every(field=>{
    const a=p[field+'_id'],b=p[field+'Id'];
    return (a==null || b==null || a===b) && (a==null && b==null ||
      typeof (a??b)==='string' && !!(a??b).trim());
  });
}

const childHeader=p=>!!(p.source?.subagent || p.agent_id || p.agentId);

function headerThread(p) {
  const thread=p.id ?? p.thread_id ?? p.threadId ?? p.session_id ?? p.sessionId;
  const session=p.session_id ?? p.sessionId;
  if (!consistentIds(p) || typeof thread!=='string' || !thread.trim() ||
      (p.thread_id ?? p.threadId ?? thread)!==thread ||
      (!childHeader(p) && session!=null && session!==thread)) return null;
  return thread;
}

// A session alone identifies a request only inside its verified primary header.
// A child can name its parent session separately, but must supply its own thread.
function matchesThread(p,thread,request,identity,child,foreign,agent) {
  const tid=p.thread_id ?? p.threadId, session=p.session_id ?? p.sessionId;
  const source=p.agent_id ?? p.agentId;
  if (!consistentIds(p) || (source!=null && source!==agent) || (p.source?.subagent && !child)) return false;
  if (tid!=null && tid!==thread || session!=null && session!==thread && !(child && tid===thread)) return false;
  if (foreign && tid!==thread) return false;
  if (!request || tid===thread) return true;
  return !child && session===thread && !!identity.userId && !!identity.accountId &&
    !identity.identityConflict && (!identity.provider || identity.provider==='openai');
}

// An absent property means unobserved. Null explicitly invalidates the stored value.
// Ignore duplicate response IDs before calling this, including after compaction.
function observeContext(target,kind,p,at,resumed=false) {
  const snapshot=kind==='token_count', request=kind==='token_usage_record';
  const info=snapshot ? p.info : p;
  const size=count(info?.model_context_window ?? info?.modelContextWindow);
  if (kind!=='hook' && count(at)!=null && target.contextAt>at) return size;
  const model=p.model || info?.model;
  const switched=model && target.model && model!==target.model;
  const compacted=kind==='compacted' || kind==='context_compacted';
  const newSize=size && target.contextWindow!==size;
  const resized=newSize && target.contextWindow;
  const last=snapshot && (info?.last_token_usage ?? info?.lastTokenUsage);
  if (kind==='task_started' && target.contextUsed!==undefined) resumed=true;
  if (resumed || switched || compacted || resized) {
    target.contextReset=true;
    target.contextUsed=null;
    if (resumed || switched) target.contextWindow=null;
  }
  if (model) target.model=model;
  if (size) target.contextWindow=size;
  if (request || last) target.contextUsed=total(request ? p.usage : last);
  if (resumed || switched || compacted || newSize || request || last) {
    target.contextRequest=request && target.contextUsed==null ? p.response_id ?? p.responseId : undefined;
    target.contextAt=count(at)??target.contextAt;
    target.contextSeq=(target.contextSeq??0)+1;
  }
  return size;
}

// Keep the verified log boundaries even if several resumptions happened offline.
function archiveRun(t,requests,end) {
  const started=t.resumedAt??t.startedAt??t.started;
  if (!started || !(end>started) || t.runs?.length>=63) return;
  const prior=measureRequests(requests,end);
  const tokens=count(prior.tokens-(t.prefix??0));
  (t.runs??=[]).push({started,updated:end,ended:end,tokens,verified:tokens>0 && !prior.partial});
  t.prefix=prior.tokens;
}

// Only accept a host-supplied aggregate keyed by BOTH thread and turn.
// Never difference consecutive account snapshots, nor reuse the preceding turn.
async function transcript(event, trace, headerOnly=false) {
  const path = event.transcript_path;
  if (typeof path !== 'string' || !isAbsolute(path)) return {};
  const { logShort, beforeResponse } = require('./short-samples.cjs');
  const result = {};
  const requests=[],responses=new Set();
  let active, primary = false, foreign = false, segment=0, closedAt,aborted;
  let agent=event.agent_id??event.agentId;
  const thread = event.thread_id || event.session_id;
  if (!consistentIds(event)) return {mismatch:true};
  for (const line of readLines(path,trace,headerOnly)) {
    if (line === null) { result.headerTooLarge = true; continue; }
    if (!/token_usage_record|session_meta|task_started|task_complete|turn_aborted|token_count|turn_context|compacted/.test(line)) continue;
    let entry;
    try { entry = JSON.parse(line.trimStart()); } catch { continue; }
    const p = entry?.payload;
    if (!p) continue;
    if (entry.type === 'session_meta') {
      if (result.headerTooLarge) continue;
      const id=headerThread(p);
      if (!id) return {mismatch:true};
      foreign = id !== thread;
      if (foreign && !primary) return { mismatch: true };
      if (foreign) { active = null; continue; }
      primary = true;
      if (childHeader(p)) result.child=true;
      const idAgent=p.agent_id??p.agentId;
      if (idAgent && agent && agent!=='subagent' && agent!==idAgent) return {mismatch:true};
      if (idAgent) agent=idAgent;
      mergeIdentity(result, [p.creator_user_id,p.creatorUserId], [p.creator_account_id,p.creatorAccountId]);
      for (const provider of [p.model_provider,p.modelProvider]) {
        if (!provider) continue;
        if (result.provider && result.provider !== provider) result.identityConflict = true;
        result.provider = provider;
      }
    }
    const turnId = p.turn_id ?? p.turnId;
    const started = entry.type === 'event_msg' && p.type === 'task_started';
    const closed=entry.type==='event_msg' && (p.type==='task_complete'||p.type==='turn_aborted');
    const request = entry.type === 'token_usage_record';
    const snapshot = entry.type === 'event_msg' && p.type === 'token_count';
    const compacted = entry.type === 'compacted' || (entry.type === 'event_msg' && p.type === 'context_compacted');
    if (!request && !started && !closed && !snapshot && !compacted && entry.type !== 'turn_context') continue;
    // Anonymous snapshots belong to the last explicitly identified thread and turn.
    if (!matchesThread(p,thread,request,result,result.child || agent || thread!==event.session_id,foreign,agent)) {
      active = null;
      continue;
    }
    foreign = false;
    if (turnId != null || request || started || entry.type === 'turn_context') active = turnId;
    if (active !== event.turn_id) continue;
    if (closed) {closedAt=count(Date.parse(entry.timestamp));aborted=p.type==='turn_aborted';continue;}
    if (started) {
      if (aborted && closedAt) archiveRun(result,requests,closedAt);
      segment++;
      result.startedAt??=count(Date.parse(entry.timestamp));
      if (segment>1) result.resumedAt=count(Date.parse(entry.timestamp));
      closedAt=null;
      result.limits=result.limitsAt=null;
      delete result.shortLog;
    }

    const at=Date.parse(entry.timestamp), response=p.response_id ?? p.responseId;
    const replay=request && response && responses.has(response);
    const kind=entry.type==='event_msg' ? p.type : entry.type;
    const size=replay ? null : observeContext(result,kind,p,at,started && segment>1);
    if (trace) {
      if (started || entry.type === 'turn_context') {
        if (started) trace.partial = false;
        trace.baseline ??= p.model;
        if (entry.type === 'turn_context' && p.model) trace.context = p.model;
        trace.selections.push(p.selected_model);
        trace.effort ??= p.effort;
      }
      if (size) trace.initialWindow ??= size;
    }
    // A single request measures the live context. Turn and thread totals count repeated inputs.
    if (request) {
      // Even a same-millisecond prior snapshot precedes this response in the log.
      const row={model:p.model,id:response,usage:p.usage,ts:at,
        effort:p.effort ?? trace?.effort,window:size || result.contextWindow,segment,
        aggregate:total(p.turn_token_usage ?? p.turnTokenUsage),thread:total(p.thread_token_usage ?? p.threadTokenUsage)};
      if (!replay) {
        result.limitsAt=null;
        beforeResponse(result,row.ts);
      }
      if (row.id) responses.add(row.id);
      requests.push(row);
      trace?.requests.push(row);
    }
    if (snapshot) {
      if (p.rate_limits || p.rateLimits) {
        result.limits = p.rate_limits ?? p.rateLimits;
        result.limitsAt=count(Date.parse(entry.timestamp));
        if (result.userId && result.accountId)
          logShort(result,p,result.limitsAt,closedAt,thread,event.turn_id);
      }
    }
  }
  // A Post hook may cover a newer unflushed response. Compare its model only
  // when accepting that response, without making its own sample look stale.
  if (event.model && event.hook_event_name!=='PostModelRequest')
    observeContext(result,'hook',{model:event.model},Date.now());
  if (closedAt) result.closedAt=closedAt;
  Object.assign(result,measureRequests(requests,closedAt,trace?.partial));
  return result;
}

function selectMeter(record, local) {
  if (record.mismatch) return { mismatch: true };
  if (record.tokens != null) return { ...record, conflict: local.tokens != null && local.tokens !== record.tokens };
  return { ...record, ...local, thread: null, observed: true };
}

module.exports = { count, percent, total, attempts, ensureAttempts, measureRequests, transcript, selectMeter, defaultDir, history, ensureLocalHistory,readSaved,
  consistentIds, childHeader, headerThread, matchesThread, observeContext, archiveRun,
  key, turnKey, ownerKey, withDb, ensureHistory, mergeTurn, retention, retentionDays, cutoff, issue };
