'use strict';
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { key, turnKey, ownerKey, withDb, retention } = require('./meter.cjs');

function name(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9][\w.:/-]{0,99}$/.test(value) ? value : null;
}

function settings(dir) {
  const builtin = require('../models.json');
  let custom = {};
  try { custom = JSON.parse(readFileSync(join(dir,'models.json'),'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  const invalid = () => { throw new Error('模型配置无效'); };
  const object = v => v && typeof v === 'object' && !Array.isArray(v);
  if (!object(custom) || Object.keys(custom).some(k => !Object.hasOwn(builtin,k))) invalid();
  const cfg = {};
  for (const field of ['aliases','downgrades','locks']) {
    if (field in custom && !object(custom[field])) invalid();
    cfg[field] = new Map(Object.entries({...builtin[field], ...custom[field]}));
  }
  const list = v => Array.isArray(v) && v.every(name);
  if ('models' in custom && !list(custom.models)) invalid();
  cfg.models = new Set([...builtin.models,...(custom.models || [])]);
  for (const [alias,target] of cfg.aliases) {
    if (!name(alias) || cfg.models.has(alias) || !cfg.models.has(target)) invalid();
  }
  for (const [from,to] of cfg.downgrades) {
    if (!cfg.models.has(from) || !list(to) || to.some(m => !cfg.models.has(m) || m === from)) invalid();
  }
  for (const [scope,model] of cfg.locks) if (!/^[a-f0-9]{16}$/.test(scope) || !name(model)) invalid();
  cfg.resolve = value => cfg.aliases.get(name(value)) || name(value);
  return cfg;
}

function tables(db) {
  db.exec('CREATE TABLE IF NOT EXISTS model_attempts (turn TEXT, request TEXT, ts INTEGER, model TEXT, selected TEXT, status TEXT, PRIMARY KEY(turn,request,model,selected,status))');
  db.exec('CREATE TABLE IF NOT EXISTS model_history (owner TEXT, session TEXT, scope TEXT, turn TEXT, ts INTEGER, model TEXT, effort TEXT, window INTEGER, summary TEXT, evidence INTEGER, PRIMARY KEY(owner,scope,turn))');
}

// Store only local evidence. Failed attempts are never proof that a model answered.
function observe(event, dir) {
  if (!['completed','failed','cancelled'].includes(event.status)) return;
  const request = event.response_id ? 'r' + key(['response',event.response_id]) :
    key(['attempt', event.request_id || randomUUID(), event.attempt_number]);
  withDb(dir, db => {
    tables(db);
    db.prepare('INSERT OR IGNORE INTO model_attempts VALUES(?,?,?,?,?,?)')
      .run(turnKey(event),request,Date.now(),name(event.model) || '',name(event.selected_model) || '',event.status);
  });
}

// The transcript and hook often describe the very same requests. Only join
// by response ID. Without a common ID, inspect both streams independently.
function streams(trace, hooks, cfg) {
  const seen = new Map(), records = new Set(), completed = new Set();
  const failed = new Map();
  let conflict;
  function add(stream, request, model) {
    const value = cfg.resolve(model);
    const row = (request && seen.get(request)) || {request,model:value};
    if (row.model && value && row.model !== value) conflict = row.model + ' / ' + value;
    row.model ??= value;
    if (request) seen.set(request,row);
    stream.add(row);
  }
  for (const h of hooks) {
    if (h.status === 'completed') add(completed,h.request,h.model);
    else failed.set(h.request,h);
  }
  for (const request of seen.keys()) failed.delete(request);
  for (const {id,model} of trace.requests) {
    const request = id ? 'r' + key(['response',id]) : null;
    if (!failed.has(request)) add(records,request,model);
  }
  const sequence = rows => rows.map(r => r.model);
  const [longer,shorter] = records.size >= completed.size ? [[...records],[...completed]] : [[...completed],[...records]];
  // A delayed flush or a bounded log tail can leave a shorter subsequence.
  let i = 0;
  for (const row of longer) {
    const next = shorter[i];
    if (!next) break;
    const stable = row.request?.startsWith('r') && next.request?.startsWith('r');
    if (stable ? row.request === next.request : row.model === next.model) i++;
  }
  return {primary:sequence(longer),other:sequence(shorter),conflict,partial:i !== shorter.length,failed:[...failed.values()]};
}

function compare(trace, hooks, cfg, lock, previous) {
  const {primary,other,conflict,partial,failed} = streams(trace,hooks,cfg);
  if (conflict) return {summary:'请求记录冲突（' + conflict + '），无法核验', model:null, evidence:0};
  const selections = new Set([...trace.selections,...hooks.map(h => h.selected)].map(cfg.resolve).filter(Boolean));
  const selectionConflict = selections.size > 1;
  const selected = selections.size === 1 ? [...selections][0] : null;
  const expected = selectionConflict ? null : selected || cfg.resolve(lock);
  const incomplete = partial || trace.partial || selectionConflict;
  const source = selected ? '所选' : '锁定';
  const first = primary.find(Boolean);
  const base = expected || cfg.resolve(trace.baseline) || first;
  const parts = [];
  const known = primary.filter(Boolean);
  const last = primary.at(-1);
  const unknown = primary.length - known.length;
  const changed = known.some(m => m !== first);
  const diff = primary.flatMap((m,i) => m && m !== base ? [i+1] : []);
  const lower = (from,to) => cfg.downgrades.get(from)?.includes(to);
  const prior = cfg.resolve(previous?.model);
  if (!incomplete && prior && first && prior !== first) {
    parts.push('较上轮模型变化 ' + prior + ' → ' + first);
  }
  if (selectionConflict) parts.push('所选模型记录冲突');
  if (partial) {
    parts.push('请求记录无法完整对齐');
    const extra = other?.find(m => m && m !== base);
    if (extra) parts.push('另一来源记录 ' + extra);
  }
  if (!expected) parts.push('无法核验所选模型');
  if (!first) parts.push('缺少有效请求模型');
  else if (diff.length) {
    const from = expected ? source : '轮初基准';
    const lowerAt = diff.find(i => lower(base,primary[i-1]));
    const different = [...new Set(diff.map(i => primary[i-1]))].slice(0,3).join('、');
    if (lowerAt) parts.push('第 ' + lowerAt + ' 次疑似模型降级至 ' + primary[lowerAt-1]);
    parts.push((changed ? '模型切换' : '模型不一致') +
      '（' + from + ' ' + base + ' → ' + different + '，第 ' + diff.slice(0,6).join('、') +
      (diff.length > 6 ? '…' : '') + ' 次，共 ' + diff.length + '/' + primary.length + ' 次偏离）');
    if (!incomplete && last === base) parts.push('已恢复');
  } else if (!incomplete && !unknown) {
    parts.push(expected ? '与' + source + '模型一致（' + known.length + '/' + primary.length + '）' :
      '记录中未见切换（' + primary.length + ' 次）');
  }
  if (unknown && first) parts.push(unknown + ' 次缺少模型');
  if (trace.partial) parts.push('仅核对部分日志');
  if (known.some(m => !cfg.models.has(m))) parts.push('含未收录模型');
  if (failed.length) parts.push(failed.length + ' 次失败或取消' +
    (failed.some(h => base && h.model && cfg.resolve(h.model) !== base) ? '（含其他模型）' : ''));
  if (trace.initialWindow && trace.window && trace.initialWindow !== trace.window) {
    parts.push('本轮窗口变化 ' + trace.initialWindow + ' → ' + trace.window);
  }
  if (prior && first === prior && !diff.length) {
    if (previous.window && trace.window && previous.window !== trace.window) parts.push('较上轮窗口变化 ' + previous.window + ' → ' + trace.window);
    if (previous.effort && trace.effort && previous.effort !== trace.effort) parts.push('推理强度变化 ' + previous.effort + ' → ' + trace.effort);
  }
  // For equal request counts, don't erase a selected-model check on a weaker replay.
  const evidence = known.length * 3 + (selected ? 2 : expected ? 1 : 0);
  return {summary:parts.join(' · '), model:incomplete ? null : last || null, evidence};
}

function guard(event, dir, trace, owner) {
  const scope = key([owner,event.session_id,event.thread_id || event.session_id,event.agent_id || null]).slice(0,16);
  const turn = key([event.turn_id]);
  trace.effort = name(trace.effort);
  return withDb(dir, db => {
    tables(db);
    const cutoff = Date.now() - retention;
    db.prepare('DELETE FROM model_attempts WHERE ts < ?').run(cutoff);
    db.prepare('DELETE FROM model_history WHERE ts < ?').run(cutoff);
    let cfg;
    try { cfg = settings(dir); } catch { return '模型配置无效，未核验'; }
    const hooks = db.prepare('SELECT * FROM model_attempts WHERE turn=? ORDER BY rowid').all(turnKey(event));
    const previous = owner && db.prepare(`SELECT model,effort,window FROM model_history WHERE owner=? AND scope=?
      AND rowid < coalesce((SELECT rowid FROM model_history WHERE owner=? AND scope=? AND turn=?),9223372036854775807)
      ORDER BY rowid DESC LIMIT 1`).get(owner,scope,owner,scope,turn);
    const result = compare(trace,hooks,cfg,owner && cfg.locks.get(scope),previous);
    if (owner) {
      db.prepare(`INSERT INTO model_history VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(owner,scope,turn) DO UPDATE SET
        model=excluded.model,effort=excluded.effort,window=excluded.window,summary=excluded.summary,evidence=excluded.evidence
        WHERE excluded.evidence >= model_history.evidence`)
        .run(owner,key([event.session_id]),scope,turn,Date.now(),result.model,trace.effort,trace.window ?? null,result.summary,result.evidence);
    }
    return result.summary;
  });
}

function modelHistory(dir, account) {
  const owner = ownerKey(account);
  if (!owner || account.mismatch) return [];
  return withDb(dir, db => {
    tables(db);
    return db.prepare('SELECT session,scope,turn,model,summary FROM model_history WHERE owner=? AND ts>=? ORDER BY ts DESC LIMIT 20')
      .all(owner,Date.now()-retention);
  });
}
module.exports = { observe, guard, modelHistory };
