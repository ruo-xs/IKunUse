'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { key, count, total, cutoff, retentionDays, defaultDir, ownerKey, withDb, ensureLocalHistory, measureRequests,
  childHeader, headerThread, matchesThread, observeContext, archiveRun, issue } = require('./meter.cjs');
const { features, prune, sampleWriter, assign, responseReader, includeUnflushed } = require('./features.cjs');
const { verified } = require('./report.cjs');
const { mergeIdentity } = require('./identity.cjs');
const { restoreModels, name } = require('./guard.cjs');
const { readAccount, executable } = require('./account.cjs');
const { restoreTasks, restoreShort, quota } = require('./tasks.cjs');
const { logShort, beforeResponse, ensureShort } = require('./short-samples.cjs');

function* files(dir) {
  if (!fs.existsSync(dir) || fs.lstatSync(dir).isSymbolicLink()) return;
  for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
    const file=path.join(dir,entry.name);
    if (entry.isDirectory()) yield* files(file);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) yield file;
  }
}

function archivePart(t) {
  if (t.aborted) archiveRun(t,t.requests.values(),t.done);
  if (t.shortLog && t.done && t.segment>0 && t.segment<64)
    (t.shortParts??=[])[t.segment-1]={log:t.shortLog,lastRequest:t.ts,end:t.done};
  delete t.shortLog;
}

// Read only structural events and usage. Do not keep prompts, tool outputs or responses.
async function parse(file,account,since) {
  const lines=createInterface({input:fs.createReadStream(file),crlfDelay:Infinity});
  const identity={},turns=new Map();
  let thread,child=false,agent,active,foreign=false;
  try {
    for await (const line of lines) {
      if (!/session_meta|token_usage_record|task_started|task_complete|turn_aborted|turn_context|token_count|compacted/.test(line)) continue;
      let entry;
      try { entry=JSON.parse(line); } catch { continue; }
      const p=entry?.payload;
      if (!p) continue;
      if (entry.type==='session_meta') {
        const id=headerThread(p);
        if (!id) return;
        foreign=!!thread && id!==thread;
        if (foreign) { active=null; continue; }
        if (!thread) {
          if (!path.basename(file).endsWith(id+'.jsonl')) return;
          thread=id;
          child=childHeader(p);
        } else if (childHeader(p) && !child) return;
        const idAgent=p.agent_id??p.agentId;
        if (agent && idAgent && agent!==idAgent) return;
        agent??=idAgent;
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
      const compacted=entry.type==='compacted' || (entry.type==='event_msg' && kind==='context_compacted');
      if (!request && !compacted && !['turn_context','task_started','task_complete','turn_aborted','token_count'].includes(kind)) continue;
      if (!matchesThread(p,thread,request,identity,child,foreign,agent)) { active=null; continue; }
      foreign=false;
      const ts=Date.parse(entry.timestamp);
      if (!Number.isSafeInteger(ts) || ts<since || ts>Date.now()+300000) continue;
      if (kind==='token_count' || compacted) {
        if (id!=null) active=turns.get(id);
        if (!active) continue;
        observeContext(active,kind,p,ts);
        if (compacted) continue;
        logShort(active,p,ts,active.done,thread,active.event.turn_id);
        const week=quota(p.rate_limits ?? p.rateLimits,10080,ts);
        if (week) {active.week=week;active.weekAt=ts;}
        continue;
      }
      if (typeof id!=='string' || !id.trim()) { active=null; continue; }
      if (!turns.has(id)) turns.set(id,{event:{session_id:thread,turn_id:id,agent_id:agent},requests:new Map(),selections:[],child,segment:0});
      active=turns.get(id);
      if (kind==='task_complete' || kind==='turn_aborted') { active.done=ts; active.aborted=kind==='turn_aborted'; continue; }
      if (kind==='task_started' || kind==='turn_context') {
        if (kind==='task_started') {
          archivePart(active);
          if (active.done) active.resumedAt=ts;
          active.done=null;active.aborted=false;active.week=null;
          active.segment++;
        }
        active.started ??= ts;
        active.effort=name(p.effort) || active.effort;
        active.baseline ??= name(p.model);
        observeContext(active,kind,p,ts,kind==='task_started' && active.segment>1);
        continue;
      }
      if (tid==null) active.sessionFallback=true;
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
      if (!replay) active.week=null;
      const resumed=!replay && active.aborted && ts>=active.done;
      if (resumed) {
        archivePart(active);
        active.done=null;active.aborted=false;active.week=null;active.resumedAt=ts;active.segment++;
      }
      if (!replay) beforeResponse(active,ts);
      if (replay) {
        const original=active.requests.get(requestId);
        if (tokens!==null) original.aggregate=tokens;
        if (original.usage) continue;
      }
      if (!replay) observeContext(active,kind,p,ts,resumed);
      active.requests.set(requestId,{id:requestId,anonymous:!stable,ts,model:name(p.model),effort:active.effort,window:active.contextWindow,
        segment:active.segment,aggregate:tokens??active.requests.get(requestId)?.aggregate,
        usage:usage && {input_tokens:usage.input_tokens ?? usage.inputTokens,output_tokens:usage.output_tokens ?? usage.outputTokens,
          reasoning_output_tokens:usage.reasoning_output_tokens ?? usage.reasoningOutputTokens,
          cached_input_tokens:usage.cached_input_tokens ?? usage.cachedInputTokens,
          cache_write_input_tokens:usage.cache_write_input_tokens ?? usage.cacheWriteInputTokens,total_tokens:total(usage)}});
      active.ts=Math.max(active.ts || 0,ts);
    }
  } finally { lines.close(); }
  if (!thread || !verified(identity,account)) return;
  return [...turns.values()].filter(t=>t.requests.size || (t.started && t.done));
}

function storeTurns(dir,owner,turns,since,read) {
  const added={history:0,models:0,incomplete:0};
  withDb(dir,db=>{
    ensureLocalHistory(db,since);
    const saveTask=restoreTasks(db,since);
    let model;
    try { model=restoreModels(db,dir,owner,since); }
    catch (e) { issue(dir,'recover-models',e); added.errors=1; }
    db.exec('BEGIN IMMEDIATE');
    for (const t of turns) {
      t.requests=[...t.requests.values()];
      if (t.child) continue;
      const latest=Math.max(t.ts??0,t.resumedAt??0);
      const complete=t.done && t.done>=latest;
      const ts=complete ? t.done : latest;
      const meter={...t,...measureRequests(t.requests,t.done)};
      includeUnflushed(dir,t.event,meter,t,read);
      if (!complete && ts>Date.now()-1800000) {
        saveTask(owner,t,ts,meter,'active');
        added.incomplete++;
        continue;
      }
      if (!complete) meter.partial=true;
      added.history+=saveTask(owner,t,ts,meter,!complete?'partial':t.aborted?'interrupted':'done');
      if (!t.requests.length) continue;
      if (model) added.models+=model(t.event,{...t,window:meter.contextWindow},ts);
    }
    db.exec('COMMIT');
  });
  return added;
}

function storeFile(dir,account,turns,stamp,since,legacy) {
  const owner=ownerKey(account);
  return features(dir,(db,scope)=>{
    let added={};
    // Older indexes skipped session-only requests and context invalidations.
    // Keep all other turns untouched, except for the existing v4 short-window import.
    const affected=t=>t.sessionFallback || t.contextReset || t.runs?.length || t.event.agent_id;
    if (legacy===4) {
      withDb(dir,meter=>{
        meter.exec('BEGIN IMMEDIATE');
        ensureShort(meter);
        for (const t of turns) if (!affected(t) && (t.shortLog || t.shortParts))
          restoreShort(meter,owner,t,measureRequests(t.requests.values(),t.done),since);
        meter.exec('COMMIT');
      });
    }
    if (legacy) turns=turns.filter(affected);
    if (turns.length) added=storeTurns(dir,owner,turns,since,responseReader(db,scope,owner));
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
    return added;
  });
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
        const stamp=v=>key(['tasks-v'+v,installation,ownerKey(account),file]);
        const id=stamp(6),prior=index.get(id);
        const same=r=>r?.modified===stat.mtimeMs && r.size===stat.size;
        if (!force && same(prior)) { result.unchanged++; continue; }
        const legacy=!force && !prior && [5,4].find(v=>same(index.get(stamp(v))));
        const turns=await parse(file,account,since);
        if (!turns) { result.skipped++; continue; }
        const added=storeFile(dir,account,turns,[id,stat.size,stat.mtimeMs,days],since,legacy);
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

// Run once from the existing background SessionStart job, never from the chat's working directory.
function setupFollow(dir, exec=require('node:child_process').execFileSync, cli=executable) {
  try {
    const local=process.env.LOCALAPPDATA;
    if (!path.isAbsolute(local || '') || fs.existsSync(path.join(local,'IKunUse','follow-choice'))) return;
    const options={cwd:__dirname,windowsHide:true,timeout:10000,stdio:['ignore','pipe','ignore']};
    const [file,...args]=cli();
    const list=exec(file,[...args,'plugin','marketplace','list','--json'],options);
    const root=JSON.parse(list).marketplaces.find(m=>m.name==='ikun-local')?.root;
    if (!path.isAbsolute(root || '')) throw {code:'NO_MARKETPLACE'};
    // The cache directory changes on upgrade. Only link to the matching local distribution.
    const src=path.join(root,'plugins','ikunuse','src');
    for (const name of fs.readdirSync(__dirname).filter(name=>/\.(cjs|py)$/.test(name))) {
      if (!fs.readFileSync(path.join(src,name)).equals(fs.readFileSync(path.join(__dirname,name))))
        throw {code:'SOURCE_MISMATCH'};
    }
    const python=(process.env.PATH || '').split(path.delimiter).filter(path.isAbsolute)
      .map(p=>path.join(p,'python.exe')).find(p=>fs.existsSync(p) && fs.existsSync(path.join(path.dirname(p),'pythonw.exe')));
    if (!python) throw {code:'NO_PYTHON'};
    exec(python,['-B',path.join(src,'windows_follow.py'),'--default'],{...options,cwd:src,stdio:'ignore'});
  } catch (e) { issue(dir,'desktop-setup',e.status===1 ? {code:'CHECK_PYTHON_OR_SHORTCUT'} : e); }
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
    if (background && process.platform==='win32') setupFollow(dir);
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
module.exports={recover,setupFollow};
