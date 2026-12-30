'use strict';
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { dirname } = require('node:path');
const { withDb, defaultDir, cutoff, issue, key, count, total, ownerKey, turnKey, retention,
  ensureAttempts, ensureLocalHistory, mergeTurn, readSaved } = require('./meter.cjs');
const { verified } = require('./report.cjs');
const { readAccount } = require('./account.cjs');
const { quota, liveShort, addSample, ensureShort, updateShort, settleShort, enrichShort, alignShort } = require('./short-samples.cjs');

function tasks(db, since) {
  ensureAttempts(db);
  db.exec(`CREATE TABLE IF NOT EXISTS tasks (
    scope TEXT PRIMARY KEY, session TEXT, turn TEXT, owner TEXT, started INTEGER, updated INTEGER,
    state TEXT, tokens INTEGER, used INTEGER, capacity INTEGER,
    startOwner TEXT, startLeft REAL, startReset INTEGER, sampled INTEGER,
    endLeft REAL, endReset INTEGER);
    CREATE INDEX IF NOT EXISTS task_owner ON tasks(owner,updated);
    CREATE INDEX IF NOT EXISTS task_turn ON tasks(owner,session,turn);
    CREATE TABLE IF NOT EXISTS task_meta (
      scope TEXT PRIMARY KEY REFERENCES tasks(scope) ON DELETE CASCADE, revision INTEGER, data TEXT);
    CREATE TABLE IF NOT EXISTS task_context (
      scope TEXT PRIMARY KEY REFERENCES tasks(scope) ON DELETE CASCADE, at INTEGER, seq INTEGER, hookAt INTEGER, model TEXT);
    CREATE TABLE IF NOT EXISTS closing (scope TEXT PRIMARY KEY, id TEXT, entered INTEGER);`);
  ensureShort(db);
  // A newly completed response can change progress without changing the turn total.
  for (const table of ['tasks','attempts']) for (const action of ['INSERT','UPDATE']) {
    // Context is local display data. Upgrading the old trigger must not change
    // which updates to any of the other fields advance the sync revision.
    const base=table==='tasks' && action==='UPDATE';
    const columns=base ? ' OF scope,session,turn,owner,started,updated,state,tokens,startOwner,startLeft,startReset,sampled,endLeft,endReset' : '';
    const sql=`CREATE TRIGGER IF NOT EXISTS bump_${table}_${action} AFTER ${action}${columns} ON ${table} BEGIN
      INSERT INTO task_meta(scope,revision,data) SELECT scope,1,'{}' FROM tasks
        WHERE scope=NEW.${table==='tasks'?'scope':'turn'}
        ON CONFLICT(scope) DO UPDATE SET revision=revision+1;
    END`;
    if (base && db.prepare("SELECT 1 FROM sqlite_master WHERE name='bump_tasks_UPDATE' AND sql LIKE '%AFTER UPDATE ON tasks%'").get())
      db.exec('SAVEPOINT context_upgrade; DROP TRIGGER IF EXISTS bump_tasks_UPDATE; '+sql+'; RELEASE context_upgrade');
    else db.exec(sql);
  }
  if (since != null) db.prepare('DELETE FROM tasks WHERE updated < ?').run(since);
}

// Keep a local cursor even for explicit nulls. A recovered file may be an older
// archive or a prefix of the live transcript, including same-millisecond events.
function saveContext(db,old,record,resume,event,requests) {
  let {contextUsed:used,contextWindow:capacity,contextAt:at=0,contextSeq:seq=0,liveContext:live}=record;
  let model=record.model ? key([record.model]) : null;
  const cursor=db.prepare('SELECT * FROM task_context WHERE scope=?').get(old.scope);
  const post=event?.hook_event_name==='PostModelRequest';
  const missing=post && (!event.response_id || record.contextRequest===event.response_id || !requests?.some(r=>r.id===event.response_id));
  if (missing && !live && total(event.token_usage)!=null) {
    const ts=event.response_id && db.prepare('SELECT ts FROM attempts WHERE turn=? AND request=?')
      .get(old.scope,key(['response',event.response_id]))?.ts;
    if (ts || !record.contextReset)
      live={ts:ts || Date.now(),tokens:total(event.token_usage),model:event.model,window:event.model_context_window};
  }
  if ((resume && at<old.updated) || (!seq && model && cursor?.model && model!==cursor.model)) {
    used=capacity=null;
    at=live?.ts??Date.now();
  }
  const window=count(event?.model_context_window ?? event?.modelContextWindow);
  if (event?.hook_event_name==='PreModelRequest' && window && old.capacity!==window) {
    used=null;
    capacity=window;
    at=Date.now();
    seq=(cursor?.seq??0)+1;
  } else if (capacity===undefined && window) capacity=window;
  // Hooks and log events have separate clocks. Once a hook has contributed, a
  // duplicate cannot undo a later compaction even if the log flush was delayed.
  const hookAt=cursor?.hookAt??0;
  const fresh=live && live.ts>hookAt && live.ts>=(cursor?.at??0) && (record.contextReset ? live.ts>at : live.ts>=at);
  if (at<hookAt && !fresh && used!=null && !resume) return;
  if (cursor && (at<cursor.at || (at===cursor.at && seq<=cursor.seq))) {
    if (!fresh) return;
    ({at,seq,model}=cursor);
    capacity=old.capacity;
  }
  if (fresh) {
    const current=live.model && key([live.model]);
    if (current && model && current!==model) capacity=null;
    model=current || model;
    if (count(live.window)) capacity=live.window;
    record.contextUsed=used=live.tokens;
    record.contextWindow=capacity;
  }
  if (used===undefined && capacity===undefined && (!model || cursor?.model===model)) return;
  if (used===undefined) used=capacity!==undefined && old.capacity && capacity!==old.capacity ? null : old.used;
  if (capacity===undefined) capacity=old.capacity;
  if (old.used!==used || old.capacity!==capacity)
    db.prepare('UPDATE tasks SET used=?,capacity=? WHERE scope=?').run(used,capacity,old.scope);
  db.prepare(`INSERT OR REPLACE INTO task_context VALUES(?,?,?,?,?)`)
    .run(old.scope,at,seq,Math.max(hookAt,live?.ts??0),model??cursor?.model??null);
}

function metaFor(db,scope) {
  return JSON.parse(db.prepare('SELECT data FROM task_meta WHERE scope=?').get(scope)?.data || '{}');
}
function saveMeta(db,scope,data) {
  db.prepare(`INSERT INTO task_meta VALUES(?,1,?) ON CONFLICT(scope) DO UPDATE
    SET revision=revision+1,data=excluded.data WHERE task_meta.data<>excluded.data`).run(scope,JSON.stringify(data));
}

function segment(row,meta) {
  const part={
    started:meta.segmentAt??row.started,updated:row.updated,sampled:row.sampled,
    startReset:row.startReset,opening:row.opening,endReset:row.endReset,closing:row.closing,
    tokens:row.tokens==null?null:count(row.tokens-(meta.base??0)),
    ended:meta.ended??row.updated
  };
  for (const name of ['openFrom','closeFrom','source']) if (meta[name]!=null) part[name]=meta[name];
  return part;
}

function priorSegments(meta,since=Date.now()-retention) {
  if (!meta.parts?.length || !count(meta.segmentAt)) return;
  const spans=[];
  let last=since;
  for (const p of meta.parts.slice(-63)) {
    if (p.verified && count(p.started)>=last && count(p.updated)>p.started && p.updated<=meta.segmentAt) {
      spans.push([p.started,p.updated]);
      last=p.updated;
    }
  }
  if (spans.length) return spans;
}

// Old databases can be opened by the uploader before a single v2 hook has run.
function enrichTask(db,row,stored) {
  if (stored===undefined && row.scope && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_meta'").get())
    stored=db.prepare('SELECT revision,data FROM task_meta WHERE scope=?').get(row.scope);
  const meta=JSON.parse(stored?.data || '{}');
  row.revision=stored?.revision??0;
  row.confirmed=meta.confirmedTokens!=null && meta.confirmedTokens===row.tokens;
  if (meta.correction && meta.correction.base+meta.correction.added===row.tokens) row.correction=meta.correction;
  row.ended=meta.ended??row.updated;
  for (const name of ['openFrom','closeFrom','source']) if (meta[name]!=null) row[name]=meta[name];
  if (meta.missing) row.missing=true;
  if (meta.parts?.length) {
    row.parts=[...meta.parts,segment(row,meta)];
    row.priorSegments=priorSegments(meta);
  }
  enrichShort(db,row,stored?.short);
  return row;
}

function launchSample(dir,scope,id) {
  const child=spawn(process.execPath,['--no-warnings',__filename,scope,id],{
    detached:true,windowsHide:true,stdio:'ignore',env:{...process.env,CODEX_HOME:dirname(dir)}
  });
  child.on('error',e=>issue(dir,'quota-start',e));
  child.unref();
}

async function sample(dir,scope,read=readAccount,id) {
  const from=Date.now();
  let account;
  try { account=await read(); }
  catch (e) { issue(dir,'quota-start',e); }
  const sampled=account?.limitsAt??Date.now();
  const owner=ownerKey(account), w=quota(account?.limits,10080,sampled);
  const openFrom=account?.queryStarted??from;
  const point=owner && liveShort(account,openFrom,sampled);
  const matched=withDb(dir,db=>{
    db.exec('BEGIN IMMEDIATE');
    const meta=metaFor(db,scope);
    if (id && id!==meta.sampling) return;
    const row=db.prepare("SELECT * FROM tasks WHERE scope=? AND state='active'").get(scope);
    if (!row) return;
    delete meta.sampling;
    const valid=owner && !account.mismatch && (!row.owner || row.owner===owner);
    const started=meta.segmentAt??row.started;
    // attempts is written before track(). Check it under the same write lock.
    if (valid && sampled>=started && !(row.tokens>(meta.base??0)) &&
        !db.prepare('SELECT 1 FROM attempts WHERE turn=? AND ts>=? LIMIT 1').get(scope,started)) {
      if (w && !row.sampled) {
        db.prepare('UPDATE tasks SET startOwner=?,startLeft=?,startReset=?,sampled=? WHERE scope=?')
          .run(owner,w.left,w.reset,sampled,scope);
        if (openFrom<=sampled) meta.openFrom=openFrom;
      }
      if (point && point.from>=started && !db.prepare('SELECT 1 FROM closing WHERE scope=?').get(scope))
        updateShort(db,row,meta,owner,p=>{p.opening??=point});
    }
    saveMeta(db,scope,meta);
    db.exec('COMMIT');
    return valid && row.owner===owner;
  });
  if (matched) return account;
}

// Called once per completed account query, never by a repaint of the cached view.
function observeShort(dir,account) {
  const owner=ownerKey(account);
  if (!owner) return;
  const point=liveShort(account,account.queryStarted,account.limitsAt);
  if (!point?.reset) return;
  withDb(dir,db=>{
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_meta'").get()) return;
    db.exec('BEGIN IMMEDIATE');
    ensureShort(db);
    const rows=db.prepare(`SELECT t.scope,t.owner,t.started,m.data FROM tasks t JOIN task_meta m USING(scope)
      WHERE t.owner=? AND t.state='active' AND NOT EXISTS (SELECT 1 FROM closing c WHERE c.scope=t.scope)`)
      .all(owner);
    for (const row of rows) {
      const meta=JSON.parse(row.data);
      if (point.from>=(meta.segmentAt??row.started))
        updateShort(db,row,meta,owner,p=>addSample(p,{...point}));
    }
    db.exec('COMMIT');
  });
}

// The account read is asynchronous. Claim the first Stop before starting it so
// duplicate hooks returning out of order cannot replace its original denominator.
function claimStop(dir,event,entered) {
  return withDb(dir,db=>{
    tasks(db);
    const id=randomUUID();
    db.prepare('DELETE FROM closing WHERE entered<?').run(entered-20000);
    const won=db.prepare('INSERT OR IGNORE INTO closing VALUES(?,?,?)').run(turnKey(event),id,entered).changes;
    return won ? {id,entered} : null;
  });
}

function beginPart(old,meta,now,log) {
  const parts=[...(meta.parts||[])],snapshots=[...(meta.snapshots||[])];
  let base=old?.tokens??0;
  if (old && (old.state!=='active' || !log?.runs?.length)) {
    const previous=segment({...old,opening:old.startOwner===old.owner ? old.startLeft:null,closing:old.endLeft},meta);
    if (old.state==='interrupted' && old.owner && meta.live && previous.tokens>0) previous.verified=true;
    if (old.state==='pending') {
      previous.pending=true;
      if (old.owner && !meta.unbound && meta.pendingInterrupt) previous.boundRevision=old.revision;
      previous.tokens=null;
    }
    parts.push(previous);
    snapshots.push({ended:meta.live??old.updated,lifetime:meta.lifetime,lifetimeAt:meta.lifetimeAt});
  }
  // A scan may span multiple interruptions. Keep original samples and append only missing runs.
  for (const run of log?.runs||[]) {
    if (run.updated>now) continue;
    const last=parts.at(-1);
    if (last && run.started<last.updated) {
      if (run.verified && last.tokens>0 && run.started===last.started && run.updated===last.updated) last.verified=true;
      continue;
    }
    const known=meta.segmentAt??old?.started;
    // Keep the start already announced to the hub, even if task_started flushed later.
    if (old?.state==='active' && known && known<run.updated && (!last || known>=last.updated)) run.started=known;
    if (old?.state==='active' && old.owner && old.startOwner===old.owner &&
        run.started<=old.sampled && old.sampled<=run.updated) {
      Object.assign(run,{opening:old.startLeft,sampled:old.sampled,startReset:old.startReset,openFrom:meta.openFrom});
    }
    parts.push(run);
    snapshots.push({ended:run.updated});
    base=log.prefix??base;
  }
  return {parts,snapshots,segmentAt:now,base};
}

function newSegment(old,meta,log) {
  return log.resumedAt>(meta.segmentAt??0) && log.resumedAt<=(Date.now()+300000) &&
    (!old || log.resumedAt>=old.updated || (old.state==='active' && log.runs?.length));
}

function closingSample(record,account,now,started) {
  const quotaNow=quota(account.limits,10080,account.limitsAt??now);
  if (quotaNow) {
    const ended=account.limitsAt??now;
    const from=account.queryStarted??record.queryStarted;
    return {...quotaNow,ended,source:'live',closeFrom:from<=ended?from:undefined};
  }
  // Keep old snapshots for diagnostics, but never upgrade them to a fresh endpoint.
  const week=quota(record.limits,10080,record.limitsAt);
  if (week && record.lastRequest && record.limitsAt>=Math.max(started,record.lastRequest) && record.limitsAt<=now)
    return {...week,ended:record.limitsAt,source:'log'};
  return {};
}

// A replay of an interrupted prefix isn't evidence for the resumed segment.
function missingEnd(meta,meter) {
  if (count(meter.tokens)===null) return true;
  if (meta.segmentAt==null) return false;
  if (meter.tokens<meta.base || (meter.lastRequest && meter.lastRequest<meta.segmentAt)) return true;
  return (meter.tokens===meta.base || meter.observed) && (!meter.lastRequest || !!meter.partial);
}

function markMissing(db,meta,old,state,meter) {
  const start=meta.segmentAt??old?.started??meter.started??0;
  if (state==='done' || old?.tokens>(meta.base??0) || (meter.lastRequest && meter.lastRequest>=start) ||
      (old && db.prepare('SELECT 1 FROM attempts WHERE turn=? AND ts>=? AND tokens IS NULL').get(old.scope,start)))
    meta.missing=true;
}

function hiddenPrefix(meta,meter) {
  return meta.parts?.at(-1)?.pending && (!(meter.lastRequest>=meta.segmentAt) || missingEnd(meta,meter));
}

// The task, its active evidence and the saved display value share a transaction.
// Recovery can correct a proven prefix but cannot invent a present-day denominator.
function saveTurn(db,row,meta,meter,at,fresh,lifetime) {
  const args=[row.owner,row.session,row.turn];
  const prev=db.prepare('SELECT * FROM history WHERE owner=? AND session=? AND turn=?').get(...args);
  const tokens=count(meter.tokens);
  if (tokens===null) return {saved:null,changes:0};
  const rank=meter.partial ? 2 : Number(!!meter.observed);
  const sameEnd=prev && meter.lastRequest && meter.lastRequest<=prev.ts &&
    meter.prefixes?.includes(prev.tokens);
  const repair=rank===1 && sameEnd && meter.correction?.base===prev.tokens;
  const withinSnapshot=sameEnd && meter.lastRequest<=(meta.lifetimeAt??prev.ts);
  const delayed=meta.missing && meter.lastRequest && meter.lastRequest<=at;
  const value=fresh ? lifetime : delayed && meter.lastRequest<=meta.lifetimeAt ? meta.lifetime : withinSnapshot ? prev.lifetime : null;
  const denominator=count(value)>0 && value>=tokens ? value : null;
  let changes=0;
  if (repair || (sameEnd && rank===0 && tokens>prev.tokens)) {
    changes=db.prepare('UPDATE history SET tokens=?,lifetime=?,observed=? WHERE owner=? AND session=? AND turn=?')
      .run(tokens,denominator,rank,...args).changes;
  } else if ((fresh || delayed) && prev && meta.parts?.length && tokens>=prev.tokens) {
    // A resumed segment has its own lifetime even when it consumed no extra tokens.
    changes=db.prepare('UPDATE history SET ts=?,tokens=?,lifetime=?,observed=? WHERE owner=? AND session=? AND turn=?')
      .run(at,tokens,denominator,rank,...args).changes;
  } else if (!(meta.correction?.base===tokens && !fresh && !(meter.confirmed && meter.lastRequest>=prev?.ts))) {
    changes=mergeTurn(db).run(...args,at,tokens,denominator,rank).changes;
  }
  const saved=readSaved(db,...args);
  if (saved && saved.tokens===tokens && saved.observed===rank) {
    if (meter.confirmed && rank===0) meta.confirmedTokens=tokens;
    else if (changes) delete meta.confirmedTokens;
    if (meter.correction && rank===1) meta.correction=meter.correction;
    else if (changes) delete meta.correction;
  }
  return {saved,changes};
}

function track(dir,event,record,account,launch,claim,requests) {
  if (event.agent_id || (event.thread_id && event.thread_id!==event.session_id) || record.child ||
      record.mismatch || record.identityConflict || (record.provider && record.provider!=='openai')) return;
  const scope=turnKey(event), now=Date.now();
  const name=event.hook_event_name;
  const final=name==='Stop'||name==='Interrupt';
  const post=name==='PostModelRequest';
  const owner=ownerKey(record);
  const ok=final && verified(record,account);
  const state=!final ? 'active' : !ok ? 'pending' : name==='Stop' ? 'done' : 'interrupted';
  let launchId;
  const result=withDb(dir,db=>{
    db.exec('BEGIN IMMEDIATE');
    const since=final ? cutoff(dir) : null;
    tasks(db,since);
    if (claim && !db.prepare('DELETE FROM closing WHERE scope=? AND id=?').run(scope,claim.id).changes) return;
    if (ok) ensureLocalHistory(db,since,true);
    const started=count(record.startedAt) && record.startedAt<=now ? record.startedAt : final || post ? null : now;
    const added=db.prepare(`INSERT OR IGNORE INTO tasks(scope,session,turn,owner,started,updated,state)
      VALUES(?,?,?,?,?,?,'active')`).run(scope,key([event.session_id]),key([event.turn_id]),owner,started??null,now).changes;
    let tokens=count(record.tokens);
    if (post && tokens===null) tokens=db.prepare('SELECT sum(tokens) n FROM attempts WHERE turn=?').get(scope).n;
    const old=db.prepare('SELECT t.*,m.revision FROM tasks t LEFT JOIN task_meta m USING(scope) WHERE scope=?').get(scope);
    if (old.owner && owner && old.owner!==owner) return;
    let meta=metaFor(db,scope);
    const progress=tokens!==null && (old.tokens==null || tokens>old.tokens);
    const reopening=!final && !post && old.state==='active' &&
      db.prepare('SELECT 1 FROM closing WHERE scope=?').get(scope);
    const continued=newSegment(added?null:old,meta,record) && record.resumedAt<=now;
    const retry=old.state==='pending' && meta.pendingInterrupt && (name==='UserPromptSubmit' || continued);
    const logged=old.state==='active' && continued && owner && record.runs?.length;
    const resume=retry || reopening || logged ||
      (old.state==='interrupted' && (continued || (!final ? !post || progress : ok && progress && !meta.missing)));
    if (resume) {
      const from=continued ? record.resumedAt :
        (post || final) && record.lastRequest>old.updated && record.lastRequest<=now ? record.lastRequest : now;
      meta=beginPart(added?null:old,meta,from,(ok || logged) && !reopening?record:null);
      db.prepare('UPDATE tasks SET startOwner=NULL,startLeft=NULL,startReset=NULL,sampled=NULL WHERE scope=?').run(scope);
      db.prepare('DELETE FROM closing WHERE scope=?').run(scope);
    }
    let saved;
    // A full-file scan can run just before the hook starts as well as during
    // its account read. Never attach a later replay to an old restored task.
    const firstAfterScan=claim && meta.awaitingStop && claim.entered>=meta.awaitingStop &&
      claim.entered-meta.awaitingStop<=10000 && record.closedAt===meta.awaitingStop;
    const inFlight=claim && meta.recovered===claim.id;
    // An unbound, still-flushing transcript can acquire its identity during
    // the same close. An already identified task never gets this grace period.
    const arrivedHeader=!old.owner && old.state==='pending' && claim &&
      claim.entered>=old.updated && claim.entered-old.updated<=2000;
    const verifiedLater=ok && old.state==='pending' && !resume && !arrivedHeader;
    if (final) delete meta.awaitingStop;
    const legacy=ok && added && db.prepare('SELECT 1 FROM history WHERE owner=? AND session=? AND turn=?')
      .get(owner,old.session,old.turn);
    const fresh=ok && !legacy && !meta.live && (old.state==='active' || resume || inFlight || firstAfterScan || arrivedHeader);
    if (state==='pending' && name==='Interrupt') meta.pendingInterrupt=true;
    if (state==='pending' && (!owner || account.mismatch || (ownerKey(account) && ownerKey(account)!==owner)))
      meta.unbound=true;
    if (ok && missingEnd(meta,record)) {
      if (fresh || verifiedLater || meta.missing) {
        markMissing(db,meta,old,state,record);
        tokens=record.tokens=null;
      }
    } else if (ok) {
      const at=verifiedLater || meta.missing ? old.updated : now;
      const measured=saveTurn(db,{...old,owner},meta,record,at,fresh,account.lifetime);
      saved=measured.saved;
      if (saved) {
        tokens=saved.tokens;
        delete meta.missing;
      }
    }
    if (fresh || resume || old.state==='active') {
      const hidden=!final && hiddenPrefix(meta,record);
      const week=fresh ? closingSample(record,account,now,meta.segmentAt??old.started) : {};
      if (fresh) {
        meta.live=now;
        meta.lifetime=count(account.lifetime);
        meta.lifetimeAt=account.lifetimeAt??now;
        meta.ended=week.ended;
        meta.source=week.source;
        meta.closeFrom=week.closeFrom;
        delete meta.sampling;
      }
      const end=state==='pending' && claim?.entered>=old.updated ? claim.entered : now;
      db.prepare(`UPDATE tasks SET owner=coalesce(owner,?),updated=?,state=?,tokens=?,
        endLeft=?,endReset=? WHERE scope=?`)
        .run(owner,end,state,hidden?null:final?tokens:tokens??old.tokens,week.left??null,week.reset??null,scope);
    } else if (verifiedLater) {
      db.prepare('UPDATE tasks SET state=?,owner=coalesce(owner,?),tokens=? WHERE scope=?')
        .run(state,owner,tokens,scope);
    } else if (ok && old.state==='interrupted' && state==='done') {
      // A matching Stop only confirms the interrupt. It is not another sample.
      db.prepare("UPDATE tasks SET state='done',tokens=coalesce(?,tokens) WHERE scope=?").run(tokens,scope);
    } else if (ok && saved && tokens!==old.tokens) {
      db.prepare('UPDATE tasks SET tokens=? WHERE scope=?').run(tokens,scope);
    }
    if (final || resume || old.state==='active') saveContext(db,old,record,resume,event,requests);
    if (launch && !final && !post && (added || resume || old.state==='active') &&
        !meta.sampling && (resume || !old.sampled) && !(old.tokens>(meta.base??0))) {
      meta.sampling=launchId=randomUUID();
    }
    const point=fresh && liveShort(account,account.queryStarted??record.queryStarted,account.limitsAt??now);
    const corrected=ok && !fresh && saved && tokens!==old.tokens;
    const log=(fresh || (post && (resume || old.state==='active'))) && record.shortLog;
    if (owner && (!old.owner || fresh || log || corrected))
      settleShort(db,{...old,owner},meta,owner,{log,point,lastRequest:record.lastRequest,since,end:fresh?now:null,corrected});
    if (fresh || corrected || (post && !resume && ['done','interrupted'].includes(old.state)))
      alignShort(db,{...old,owner},meta,requests);
    saveMeta(db,scope,meta);
    db.exec('COMMIT');
    return saved;
  });
  if (launchId) launch(dir,scope,launchId);
  return result;
}

function restoreShort(db,owner,t,meter,since,corrected=false) {
  if (t.child) return;
  const scope=turnKey(t.event),readings=t.shortLog || t.shortParts || corrected;
  if (!readings && !db.prepare('SELECT 1 FROM task_short WHERE scope=?').get(scope)) return;
  const row=db.prepare('SELECT * FROM tasks WHERE scope=? AND owner=?').get(scope,owner);
  if (!row || row.tokens!==meter.tokens) return;
  const meta=metaFor(db,row.scope);
  const end=['done','interrupted'].includes(row.state) ? row.updated : null;
  const aligned=t.segment===(meta.parts?.length??0)+1;
  if (readings) settleShort(db,row,meta,owner,{log:t.shortLog,lastRequest:meter.lastRequest,since,end,corrected,
    previous:aligned?t.shortParts:null,ambiguous:t.segment>1 && !aligned});
  if (end && aligned) alignShort(db,row,meta,t.requests?.values());
}

function restoreTasks(db,since) {
  tasks(db,since);
  const find=db.prepare('SELECT t.*,m.revision FROM tasks t LEFT JOIN task_meta m USING(scope) WHERE scope=?');
  // Replaying an unchanged base row would fire the revision trigger for a short-only log append.
  const insert=db.prepare(`INSERT INTO tasks(scope,session,turn,owner,started,updated,state,tokens,endLeft,endReset)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(scope) DO UPDATE SET
    owner=excluded.owner,
    tokens=excluded.tokens,endLeft=excluded.endLeft,endReset=excluded.endReset,
    updated=excluded.updated,state=excluded.state,started=coalesce(tasks.started,excluded.started)
    WHERE (tasks.owner,tasks.updated,tasks.state,tasks.started,tasks.tokens,tasks.endLeft,tasks.endReset)
    IS NOT (excluded.owner,excluded.updated,excluded.state,coalesce(tasks.started,excluded.started),
      excluded.tokens,
      excluded.endLeft,excluded.endReset)`);
  return (owner,t,ts,meter,state)=>{
    const scope=turnKey(t.event), old=find.get(scope);
    if (old?.owner && old.owner!==owner) return 0;
    const row={scope,owner,session:key([t.event.session_id]),turn:key([t.event.turn_id])};
    let meta=metaFor(db,scope);
    let {tokens}=meter;
    const completed=state==='done'||state==='interrupted';
    const continued=newSegment(old,meta,t);
    const resume=(old?.state==='interrupted' && (continued || (!meta.missing && tokens>old.tokens && ts>=old.updated))) ||
      (continued && ((old?.state==='pending' && meta.pendingInterrupt) || ((!old || old.state==='active') && t.runs?.length)));
    if (resume) meta=beginPart(old,meta,t.resumedAt??t.ts,t);
    const hidden=state==='active' && hiddenPrefix(meta,meter);
    let changes=0;
    const missing=missingEnd(meta,meter);
    if (completed && missing && (resume || !old || (old.state==='active' && ts>=old.updated) || old.state==='pending' || meta.missing)) {
      markMissing(db,meta,old,state,meter);
      tokens=null;
    } else if (state!=='active' && !missing && (!meta.missing || completed)) {
      const result=saveTurn(db,row,meta,meter,meta.missing?old.updated:ts,false);
      changes=result.changes;
      t.saved=!!result.saved;
      if (t.saved) delete meta.missing;
      tokens=result.saved?.tokens??tokens;
    }
    // Full-file recovery may win the race with Stop. It is never a live observation.
    if (old && !resume && (old.state==='done' || old.state==='interrupted')) {
      if (changes && tokens!==old.tokens) {
        const keepEnd=meter.lastRequest && meter.lastRequest<=(meta.ended??old.updated);
        db.prepare('UPDATE tasks SET tokens=?,endLeft=?,endReset=? WHERE scope=?')
          .run(tokens,keepEnd?old.endLeft:null,keepEnd?old.endReset:null,scope);
      }
    } else if (!old || resume || (old.state==='pending' && completed && tokens>=old.tokens) ||
               (ts>=old.updated && !(state==='active' && tokens<old.tokens))) {
      const week=completed && t.week && t.weekAt>=meter.lastRequest && meter.lastRequest &&
        t.weekAt>= (meta.segmentAt??old?.started??0) && t.weekAt<=ts ? t.week : null;
      insert.run(scope,row.session,row.turn,owner,t.started??null,ts,state,hidden?null:tokens??(completed?null:old?.tokens??null),
        week?.left??null,week?.reset??null);
      if (resume) db.prepare('UPDATE tasks SET startOwner=NULL,startLeft=NULL,startReset=NULL,sampled=NULL WHERE scope=?').run(scope);
      if (completed) {
        if (old?.state==='active' && !meta.live) meta.awaitingStop=t.done;
        meta.recovered=db.prepare('SELECT id FROM closing WHERE scope=?').get(scope)?.id;
        meta.ended=week ? t.weekAt : undefined;
        meta.source=week ? 'log' : undefined;
      }
    }
    const stored=old || find.get(scope);
    if (stored) {
      if (!old || resume || ts>=old.updated || meter.contextAt>=old.updated ||
          (completed && (changes || meter.tokens===old.tokens && (t.contextReset || t.sessionFallback))))
        saveContext(db,stored,meter,resume);
      saveMeta(db,scope,meta);
    }
    restoreShort(db,owner,t,meter,since,changes && old && tokens!==old.tokens && !resume);
    return changes;
  };
}

async function background() {
  const dir=defaultDir(), scope=process.argv[2];
  const account=scope==='--flush' ? await readAccount() : await sample(dir,scope,readAccount,process.argv[3]);
  if (!ownerKey(account) || account.mismatch) return;
  const {sync,pairing}=require('./sync.cjs');
  const cfg=pairing(dir,account);
  if (cfg) await sync(dir,account,{background:true,cfg});
}
if (require.main===module) background().catch(e=>issue(defaultDir(),'quota-start',e));
module.exports={quota,tasks,track,claimStop,launchSample,sample,restoreTasks,restoreShort,enrichTask,observeShort,priorSegments};
