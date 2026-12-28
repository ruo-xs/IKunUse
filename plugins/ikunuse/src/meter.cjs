'use strict';
const { mkdirSync, openSync, fstatSync, readSync, closeSync } = require('node:fs');
const { join, isAbsolute } = require('node:path');
const { homedir } = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { mergeIdentity } = require('./identity.cjs');

function count(n) { return Number.isSafeInteger(n) && n >= 0 ? n : null; }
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

function withDb(dir, action) {
  if (!dir || !isAbsolute(dir)) return {};
  const { DatabaseSync } = require('node:sqlite');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, 'meter.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 500');
    return action(db);
  } finally { db.close(); }
}

// Device-local fallback for hosts with no transcript or a delayed flush.
// No prompt, response text, account identifier or plain thread ID is retained.
function attempts(event, dir) {
  const turn = turnKey(event);
  return withDb(dir, db => {
    db.exec('CREATE TABLE IF NOT EXISTS attempts (turn TEXT, request TEXT, tokens INTEGER, ts INTEGER, PRIMARY KEY(turn,request))');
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
    db.prepare('DELETE FROM attempts WHERE ts < ?').run(Date.now() - retention);
    const row = db.prepare('SELECT sum(tokens) AS tokens, count(*) - count(tokens) AS missing FROM attempts WHERE turn=?').get(turn);
    return { tokens: count(row.tokens), partial: row.missing > 0 };
  });
}

function ownerKey(account) {
  return account?.userId && account.accountId ? key([account.userId, account.accountId]) : null;
}

function ensureHistory(db) {
  db.exec('CREATE TABLE IF NOT EXISTS history (owner TEXT, session TEXT, turn TEXT, ts INTEGER, tokens INTEGER, lifetime INTEGER, observed INTEGER, PRIMARY KEY(owner,session,turn))');
  db.prepare('DELETE FROM history WHERE ts < ?').run(Date.now() - retention);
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

function history(dir, account, entry) {
  const owner = ownerKey(account);
  if (!owner) return [];
  return withDb(dir, db => {
    ensureHistory(db);
    if (!entry) return db.prepare('SELECT session, turn, ts, tokens, lifetime, observed FROM history WHERE owner=? ORDER BY ts DESC LIMIT 20').all(owner);
    const { event, meter } = entry;
    // Lower rank is better: host aggregate, local estimate, partial estimate.
    const rank = meter.partial ? 2 : Number(!!meter.observed);
    const total = count(account.lifetime);
    const denominator = total && total >= meter.tokens ? total : null;
    const session = key([event.session_id]);
    const turn = key([event.turn_id]);
    mergeTurn(db)
      .run(owner, session, turn, Date.now(), meter.tokens, denominator, rank);
    return db.prepare('SELECT tokens, lifetime, observed FROM history WHERE owner=? AND session=? AND turn=?')
      .get(owner, session, turn);
  });
}

// Bound I/O even for multi-gigabyte chats. The first line carries the owner,
// the most recent records near EOF carry the cumulative counters.
function readLines(path, trace) {
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    const chunk = (pos, length) => {
      const buf = Buffer.alloc(length);
      return buf.toString('utf8', 0, readSync(fd, buf, 0, length, pos));
    };
    const limit = 8 * 1024 * 1024;
    if (size <= limit) return chunk(0, size).split('\n');
    if (trace) trace.partial = true;
    const header = chunk(0, 1024 * 1024).split('\n', 1)[0];
    return [header, ...chunk(size - limit, limit).split('\n').slice(1)];
  } finally { closeSync(fd); }
}

// Only accept a host-supplied aggregate keyed by BOTH thread and turn.
// Never difference consecutive account snapshots, nor reuse the preceding turn.
async function transcript(event, trace) {
  const path = event.transcript_path;
  if (typeof path !== 'string' || !isAbsolute(path)) return {};
  const result = {};
  let active;
  const thread = event.thread_id || event.session_id;
  for (const line of readLines(path,trace)) {
    if (!/token_usage_record|session_meta|task_started|token_count|turn_context|compacted/.test(line)) continue;
    let entry;
    try { entry = JSON.parse(line.trimStart()); } catch { continue; }
    const p = entry?.payload;
    if (!p) continue;
    if (entry.type === 'session_meta') {
      if ((p.id || p.session_id || p.sessionId) !== thread) return { mismatch: true };
      mergeIdentity(result, [p.creator_user_id,p.creatorUserId], [p.creator_account_id,p.creatorAccountId]);
      for (const provider of [p.model_provider,p.modelProvider]) {
        if (!provider) continue;
        if (result.provider && result.provider !== provider) result.identityConflict = true;
        result.provider = provider;
      }
    }
    const turnId = p.turn_id ?? p.turnId;
    const threadId = p.thread_id ?? p.threadId ?? p.session_id ?? p.sessionId;
    const started = entry.type === 'event_msg' && p.type === 'task_started';
    const request = entry.type === 'token_usage_record';
    const snapshot = entry.type === 'event_msg' && p.type === 'token_count';
    const compacted = entry.type === 'compacted' || (entry.type === 'event_msg' && p.type === 'context_compacted');
    if (!request && !started && !snapshot && !compacted && entry.type !== 'turn_context') continue;
    // Anonymous snapshots belong to the last explicitly identified thread and turn.
    const agent = p.agent_id ?? p.agentId;
    if (((request || threadId != null) && threadId !== thread) || (agent != null && agent !== event.agent_id)) {
      active = null;
      continue;
    }
    if (turnId != null || request || started || entry.type === 'turn_context') active = turnId;
    if (active !== event.turn_id) continue;

    const info = snapshot ? p.info : p;
    const size = count(info?.model_context_window ?? info?.modelContextWindow);
    if (trace) {
      if (started || entry.type === 'turn_context') {
        if (started) trace.partial = false;
        trace.baseline ??= p.model;
        trace.selections.push(p.selected_model);
        trace.effort ??= p.effort;
      }
      if (request) trace.requests.push({ model:p.model, id:p.response_id ?? p.responseId });
      if (size) trace.initialWindow ??= size;
    }
    if (started || (p.model && result.model && p.model !== result.model)) {
      result.contextWindow = null;
      result.contextUsed = null;
    }
    if (p.model) result.model = p.model;
    if (compacted) {
      result.contextUsed = null;
      continue;
    }
    if (size) {
      if (result.contextWindow && result.contextWindow !== size) result.contextUsed = null;
      result.contextWindow = size;
    }
    // A single request measures the live context. Turn and thread totals count repeated inputs.
    if (request) {
      result.contextUsed = total(p.usage);
      const tokens = total(p.turn_token_usage ?? p.turnTokenUsage);
      if (tokens !== null) {
        result.tokens = tokens;
        result.thread = total(p.thread_token_usage ?? p.threadTokenUsage);
      }
    }
    if (snapshot) {
      const last = info?.last_token_usage ?? info?.lastTokenUsage;
      if (last) result.contextUsed = total(last);
      if (p.rate_limits || p.rateLimits) result.limits = p.rate_limits ?? p.rateLimits;
    }
  }
  if (event.model && result.model && event.model !== result.model) {
    result.contextWindow = null;
    result.contextUsed = null;
  }
  result.model = event.model || result.model;
  return result;
}

function selectMeter(record, local) {
  if (record.mismatch) return { mismatch: true };
  if (record.tokens != null) return { ...record, conflict: local.tokens != null && local.tokens !== record.tokens };
  return { ...record, ...local, thread: null, observed: true };
}

module.exports = { count, total, attempts, transcript, selectMeter, defaultDir, history,
  key, turnKey, ownerKey, withDb, ensureHistory, mergeTurn, retention };
