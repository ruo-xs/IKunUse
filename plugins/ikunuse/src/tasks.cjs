'use strict';
const { spawn } = require('node:child_process');
const { dirname } = require('node:path');
const { withDb, defaultDir, cutoff, issue, key, count, total, ownerKey, turnKey } = require('./meter.cjs');
const { verified } = require('./report.cjs');
const { readAccount } = require('./account.cjs');

function quota(limits, minutes = 10080) {
  for (const w of [limits?.primary, limits?.secondary]) {
    if ((w?.windowDurationMins ?? w?.window_minutes) !== minutes) continue;
    const used = w.usedPercent ?? w.used_percent;
    if (Number.isFinite(used) && used >= 0 && used <= 100)
      return { left: Number((100-used).toFixed(6)), reset: count(w.resetsAt ?? w.resets_at) };
  }
  return null;
}

function tasks(db, since) {
  db.exec(`CREATE TABLE IF NOT EXISTS tasks (
    scope TEXT PRIMARY KEY, session TEXT, turn TEXT, owner TEXT, started INTEGER, updated INTEGER,
    state TEXT, tokens INTEGER, used INTEGER, capacity INTEGER,
    startOwner TEXT, startLeft REAL, startReset INTEGER, sampled INTEGER,
    endLeft REAL, endReset INTEGER);
    CREATE INDEX IF NOT EXISTS task_owner ON tasks(owner,updated);
    CREATE INDEX IF NOT EXISTS task_turn ON tasks(owner,session,turn)`);
  if (since != null) db.prepare('DELETE FROM tasks WHERE updated < ?').run(since);
}

function launchSample(dir, scope) {
  const child=spawn(process.execPath,['--no-warnings',__filename,scope],{
    detached:true,windowsHide:true,stdio:'ignore',env:{...process.env,CODEX_HOME:dirname(dir)}
  });
  child.on('error',e=>issue(dir,'quota-start',e));
  child.unref();
}

async function sample(dir,scope,read=readAccount) {
  const account=await read();
  const w=quota(account.limits), owner=ownerKey(account);
  if (!w || !owner || account.mismatch) return;
  // Once a response has been counted, the starting balance is no longer observable.
  withDb(dir,db=>db.prepare(`UPDATE tasks SET startOwner=?,startLeft=?,startReset=?,sampled=?
    WHERE scope=? AND state='active' AND tokens IS NULL AND sampled IS NULL AND (owner IS NULL OR owner=?)`)
    .run(owner,w.left,w.reset,Date.now(),scope,owner));
}

function track(dir,event,record,account,launch) {
  if (event.agent_id || (event.thread_id && event.thread_id!==event.session_id) ||
      record.mismatch || record.identityConflict || (record.provider && record.provider!=='openai')) return;
  const scope=turnKey(event), now=Date.now();
  const name=event.hook_event_name;
  const final=name==='Stop'||name==='Interrupt';
  const post=name==='PostModelRequest';
  const owner=ownerKey(record);
  const ok=final && verified(record,account);
  const week=ok ? quota(account.limits) || quota(record.limits) : null;
  const state=!final ? 'active' : !ok ? 'pending' : name==='Stop' ? 'done' : 'interrupted';
  const created=withDb(dir,db=>{
    tasks(db,final ? cutoff(dir) : null);
    db.exec('BEGIN IMMEDIATE');
    const added=db.prepare(`INSERT OR IGNORE INTO tasks(scope,session,turn,owner,started,updated,state)
      VALUES(?,?,?,?,?,?,'active')`).run(scope,key([event.session_id]),key([event.turn_id]),owner,now,now).changes;
    let tokens=count(record.tokens);
    if (post && tokens===null) tokens=db.prepare('SELECT sum(tokens) n FROM attempts WHERE turn=?').get(scope).n;
    const used=(post ? total(event.token_usage) : null) ?? count(record.contextUsed);
    const cap=count(record.contextWindow ?? event.model_context_window);
    const old=db.prepare('SELECT owner,state,tokens FROM tasks WHERE scope=?').get(scope);
    const progress=tokens!==null && (old.tokens==null || tokens>old.tokens);
    const resume=old.state==='interrupted' && !final && (!post || progress);
    const settle=final && ok && (old.state==='pending' || progress ||
      (old.state==='interrupted' && state==='done'));
    if ((!old.owner || !owner || old.owner===owner) && (old.state==='active' || resume || settle)) {
      db.prepare(`UPDATE tasks SET owner=coalesce(owner,?),updated=?,state=?,tokens=coalesce(?,tokens),
        used=coalesce(?,used),capacity=coalesce(?,capacity),endLeft=?,endReset=? WHERE scope=?`)
        .run(owner,now,state,tokens,used,cap,week?.left??null,week?.reset??null,scope);
    }
    db.exec('COMMIT');
    return added;
  });
  if (created && !final && !post) launch?.(dir,scope);
}

function restoreTasks(db,since) {
  tasks(db,since);
  const insert=db.prepare(`INSERT INTO tasks(scope,session,turn,owner,started,updated,state,tokens,used,capacity,endLeft,endReset)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(scope) DO UPDATE SET
    owner=excluded.owner,used=coalesce(excluded.used,tasks.used),capacity=coalesce(excluded.capacity,tasks.capacity),
    tokens=coalesce(excluded.tokens,tasks.tokens),endLeft=excluded.endLeft,endReset=excluded.endReset,
    updated=excluded.updated,state=excluded.state
    WHERE (tasks.owner IS NULL OR tasks.owner=excluded.owner)
      AND (excluded.updated>=tasks.updated OR
        (tasks.state='pending' AND excluded.state='done' AND excluded.tokens>=coalesce(tasks.tokens,0)))
      AND (tasks.state NOT IN ('done','interrupted') OR
        (tasks.state='interrupted' AND excluded.tokens>coalesce(tasks.tokens,0)))`);
  return (owner,t,ts,tokens,state)=>insert.run(turnKey(t.event),key([t.event.session_id]),key([t.event.turn_id]),owner,
    t.started??null,ts,state || (t.aborted?'interrupted':t.done?'done':'partial'),tokens,t.used??null,t.window??null,
    t.done ? t.week?.left??null : null,t.done ? t.week?.reset??null : null);
}
if (require.main===module) sample(defaultDir(),process.argv[2]).catch(e=>issue(defaultDir(),'quota-start',e));
module.exports={quota,tasks,track,launchSample,sample,restoreTasks};
