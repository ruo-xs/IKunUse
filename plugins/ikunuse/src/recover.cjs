'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { key, count, total, cutoff, retentionDays, defaultDir, ownerKey, withDb, ensureHistory, mergeTurn, issue } = require('./meter.cjs');
const { features, prune, sampleWriter, assign } = require('./features.cjs');
const { verified } = require('./report.cjs');
const { mergeIdentity } = require('./identity.cjs');
const { restoreModels, name } = require('./guard.cjs');
const { readAccount } = require('./account.cjs');

function* files(dir) {
  if (!fs.existsSync(dir) || fs.lstatSync(dir).isSymbolicLink()) return;
  for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
    const file=path.join(dir,entry.name);
    if (entry.isDirectory()) yield* files(file);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) yield file;
  }
}

// Read only structural events and usage. Do not keep prompts, tool outputs or responses.
async function parse(file,account,since) {
  const lines=createInterface({input:fs.createReadStream(file),crlfDelay:Infinity});
  const identity={},turns=new Map();
  let thread,child=false,active,foreign=false;
  try {
    for await (const line of lines) {
      if (!/session_meta|token_usage_record|task_started|task_complete|turn_aborted|turn_context|token_count/.test(line.slice(0,300))) continue;
      let entry;
      try { entry=JSON.parse(line); } catch { continue; }
      const p=entry?.payload;
      if (!p) continue;
      if (entry.type==='session_meta') {
        const id=p.id || p.session_id || p.sessionId;
        foreign=!!thread && id!==thread;
        if (foreign) { active=null; continue; }
        if (!thread) {
          if (typeof id!=='string' || !id.trim() || !path.basename(file).endsWith(id+'.jsonl')) return;
          thread=id;
          child=!!p.source?.subagent;
        }
        mergeIdentity(identity,[p.creator_user_id,p.creatorUserId],[p.creator_account_id,p.creatorAccountId]);
        for (const provider of [p.model_provider,p.modelProvider]) if (provider) {
          if (identity.provider && identity.provider!==provider) return;
          identity.provider=provider;
        }
        if (!verified(identity,account)) return;
        continue;
      }
      if (!thread) continue;
      const id=p.turn_id ?? p.turnId, tid=p.thread_id ?? p.threadId;
      const session=p.session_id ?? p.sessionId;
      const request=entry.type==='token_usage_record';
      const kind=entry.type==='event_msg' ? p.type : entry.type;
      const source=request ? tid : tid ?? session;
      if ((request || source!=null) && source!==thread || p.agent_id || p.agentId) { active=null; continue; }
      if (foreign && tid!==thread) continue;
      foreign=false;
      if (kind==='token_count') {
        const size=count(p.info?.model_context_window ?? p.info?.modelContextWindow);
        if (size && active && (id==null || id===active.event.turn_id)) active.window=size;
        continue;
      }
      if (typeof id!=='string' || !id.trim()) continue;
      if (!request && !['turn_context','task_started','task_complete','turn_aborted'].includes(kind)) continue;
      const ts=Date.parse(entry.timestamp);
      if (!Number.isSafeInteger(ts) || ts<since || ts>Date.now()+300000) continue;
      if (!turns.has(id)) turns.set(id,{event:{session_id:thread,turn_id:id},requests:new Map(),selections:[],child});
      active=turns.get(id);
      if (kind==='task_complete' || kind==='turn_aborted') { active.done=ts; continue; }
      if (kind==='task_started' || kind==='turn_context') {
        active.effort=name(p.effort) || active.effort;
        active.baseline ??= name(p.model);
        active.window=count(p.model_context_window ?? p.modelContextWindow) || active.window;
        continue;
      }
      if (session && session!==thread) {
        if (!child || (active.event.thread_id && active.event.session_id!==session)) return;
        active.event.session_id=session;
        active.event.thread_id=thread;
      }
      const response=p.response_id ?? p.responseId;
      const usage=p.usage;
      const stable=typeof response==='string' && response.length>0;
      const requestId=stable ? response : key(['log',ts,id,total(usage),p.model]);
      const tokens=total(p.turn_token_usage ?? p.turnTokenUsage);
      const replay=active.requests.has(requestId);
      if (!replay) active.lastId=requestId;
      if (tokens!==null) active.maxTokens=Math.max(active.maxTokens || 0,tokens);
      if (requestId===active.lastId && (!replay || tokens!==null)) active.tokens=tokens===null ? null : active.maxTokens;
      if (replay && active.requests.get(requestId).usage) continue;
      active.requests.set(requestId,{id:requestId,anonymous:!stable,ts,model:name(p.model),effort:active.effort,window:active.window,
        usage:usage && {input_tokens:usage.input_tokens ?? usage.inputTokens,output_tokens:usage.output_tokens ?? usage.outputTokens,
          reasoning_output_tokens:usage.reasoning_output_tokens ?? usage.reasoningOutputTokens,
          cached_input_tokens:usage.cached_input_tokens ?? usage.cachedInputTokens,
          cache_write_input_tokens:usage.cache_write_input_tokens ?? usage.cacheWriteInputTokens,total_tokens:total(usage)}});
      active.ts=Math.max(active.ts || 0,ts);
    }
  } finally { lines.close(); }
  if (!thread || !verified(identity,account)) return;
  return [...turns.values()].filter(t=>t.requests.size);
}

function storeFile(dir,account,turns,stamp,since) {
  const owner=ownerKey(account);
  const added={history:0,models:0,incomplete:0};
  withDb(dir,db=>{
    ensureHistory(db,since);
    const save=mergeTurn(db);
    let model;
    try { model=restoreModels(db,dir,owner,since); }
    catch (e) { issue(dir,'recover-models',e); added.errors=1; }
    db.exec('BEGIN IMMEDIATE');
    for (const t of turns) {
      t.requests=[...t.requests.values()];
      if (t.child) continue;
      const complete=t.done>=t.ts;
      if (!complete && t.ts>Date.now()-1800000) { added.incomplete++; continue; }
      const ts=complete ? t.done : t.ts;
      const counts=t.requests.map(r=>total(r.usage));
      const tokens=t.tokens ?? (counts.some(n=>n!==null) ? count(counts.reduce((s,n)=>s+(n||0),0)) : null);
      const rank=!complete || (t.tokens==null && counts.includes(null)) ? 2 : t.tokens==null ? 1 : 0;
      // Never substitute today's account lifetime for an old snapshot.
      if (tokens!==null) {
        added.history+=save.run(owner,key([t.event.session_id]),key([t.event.turn_id]),ts,tokens,null,rank).changes;
        t.saved=true;
      }
      if (model) added.models+=model(t.event,t,ts);
    }
    db.exec('COMMIT');
  });
  features(dir,(db,scope)=>{
    const write=sampleWriter(db);
    const clear=db.prepare('DELETE FROM pending WHERE scope=?');
    db.exec('BEGIN IMMEDIATE');
    for (const t of turns) {
      const id=scope(t.event);
      for (const r of t.requests) write(id,owner,r,t.child);
      if (t.saved || t.child) {
        assign(db,id,owner,t.effort);
        clear.run(id);
      }
    }
    if (!added.errors && !added.incomplete) db.prepare('INSERT OR REPLACE INTO imports VALUES(?,?,?,?)').run(...stamp);
    db.exec('COMMIT');
  });
  return added;
}

async function recover(dir,account,{force=false}={}) {
  if (!ownerKey(account) || account.mismatch) throw Object.assign(new Error('未核验登录身份'),{code:'NO_OWNER'});
  const since=cutoff(dir),days=retentionDays(dir);
  const result={scanned:0,unchanged:0,skipped:0,history:0,models:0,incomplete:0,errors:0};
  const {index,installation}=features(dir,(db,scope,installation)=>{
    prune(db,since);
    db.prepare('DELETE FROM imports WHERE days<>?').run(days);
    return {installation,index:new Map(db.prepare('SELECT * FROM imports').all().map(r=>[r.file,r]))};
  });
  for (const base of ['sessions','archived_sessions']) {
    for (const file of files(path.join(path.dirname(dir),base))) {
      try {
        const stat=fs.statSync(file);
        if (stat.mtimeMs<since) continue;
        const id=key([installation,ownerKey(account),file]);
        const prior=index.get(id);
        if (!force && prior && prior.modified===stat.mtimeMs && prior.size===stat.size) { result.unchanged++; continue; }
        const turns=await parse(file,account,since);
        if (!turns) { result.skipped++; continue; }
        const added=storeFile(dir,account,turns,[id,stat.size,stat.mtimeMs,days],since);
        result.scanned++;
        for (const field of Object.keys(added)) result[field]+=added[field];
      } catch (e) {
        issue(dir,'recover-file',e);
        result.errors++;
      }
    }
  }
  return result;
}

async function run() {
  const dir=defaultDir();
  const background=process.argv.includes('--startup');
  const lock=path.join(dir,'recover.lock');
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  if (fs.existsSync(lock) && Date.now()-fs.statSync(lock).mtimeMs>3600000) fs.unlinkSync(lock);
  try { fs.writeFileSync(lock,'',{flag:'wx'}); }
  catch(e) { if(e.code==='EEXIST') { if (!background) console.log('本机正在补采'); return; } throw e; }
  try {
    const result=await recover(dir,await readAccount(),{force:!background});
    if (!background) console.log(JSON.stringify(result));
    if (result.errors) process.exitCode=1;
  } finally { fs.unlinkSync(lock); }
}
if (require.main===module) run().catch(e=>{
  issue(defaultDir(),'recover',e);
  console.error('补采未完成，请检查登录状态及本机 errors.log。');
  process.exitCode=1;
});
module.exports={recover};
