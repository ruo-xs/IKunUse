'use strict';
const {key,total}=require('./meter.cjs');
const {maxPoints}=require('./weekly.cjs');

const timestamp=t=>Number.isSafeInteger(t) && t>0;
const disagree=(a,b)=>a!=null && b!=null && a!==b;

function quota(limits,minutes=10080,at=Date.now()) {
  if (!timestamp(at)) return null;
  let value=null;
  for (const w of [limits?.primary,limits?.secondary]) {
    if (w?.windowDurationMins!==minutes && w?.window_minutes!==minutes) continue;
    const used=w.usedPercent??w.used_percent,reset=w.resetsAt??w.resets_at??null;
    if (disagree(w.windowDurationMins,w.window_minutes) || disagree(w.usedPercent,w.used_percent) ||
        disagree(w.resetsAt,w.resets_at) || !Number.isFinite(used) || used<0 || used>100 ||
        (reset!=null && (!timestamp(reset) || !timestamp(reset*1000) || reset*1000<=at))) return null;
    const left=Number((100-used).toFixed(6));
    if (value && (value.left!==left || value.reset!==reset)) return null;
    value={left,reset};
  }
  return value;
}

function liveShort(account,from,at) {
  if (account.mismatch || account.identityConflict || !timestamp(from) || !timestamp(at) ||
      from>at || at>Date.now()) return;
  const value=quota(account.limits,300,at);
  if (value) return {at,...value,from,source:'live'};
}

function conflict(part,reset) {
  if (!reset) return;
  const periods=part.conflicts??=[];
  if (!periods.includes(reset)) {
    if (periods.length>=128) {part.conflict=true;return;}
    periods.push(reset);
    periods.sort((a,b)=>a-b);
  }
  for (const p of [part.opening,part.samples?.find(s=>s.reset===reset),part.closing])
    if (p?.reset===reset) p.conflict=true;
}

// Compare in both time directions because a log flush can trail a live reading.
function check(part,point) {
  const {reset,at,left}=point;
  let invalid=point.conflict || part.conflicts?.includes(reset);
  function compare(period,value,first,last=first) {
    if (last<part.opening?.at || first>part.closing?.at) return;
    if (period===reset) {
      if ((first<=at && value<left) || (last>=at && value>left)) invalid=true;
    } else if (first<=at && last>=at) {
      conflict(part,period);
      invalid=true;
    }
  }
  for (const s of [part.opening,...(part.samples??[]),part.closing])
    if (s) compare(s.reset,s.left,s.at);
  for (const range of part.checks??[]) compare(...range);
  if (invalid) conflict(part,reset);
}

// Private ranges let late readings check the discarded middle values.
function remember(part,{reset,left,at}) {
  const checks=part.checks??=[];
  const range=checks.find(r=>r[0]===reset && r[1]===left);
  if (range) {
    range[2]=Math.min(range[2],at);
    range[3]=Math.max(range[3],at);
  } else if (checks.length<512) checks.push([reset,left,at,at]);
  else conflict(part,reset);
}

function addSample(part,point,privateOnly=false) {
  if (!point.reset || point.at<part.opening?.at || point.at>part.closing?.at) return;
  check(part,point);
  if (point.at===part.opening?.at || point.at===part.closing?.at ||
      part.samples?.some(p=>p.at===point.at)) return;
  if (privateOnly) return remember(part,point);
  const samples=part.samples??=[];
  const pair=samples.filter(p=>p.reset===point.reset);
  if (!pair.length && samples.length>=64 && new Set(samples.map(s=>s.reset)).size>=64) return;
  samples.push(point);
  samples.sort((a,b)=>a.at-b.at);
  if (pair.length===2) {
    const middle=point.at<pair[0].at ? pair[0] : point.at>pair[1].at ? pair[1] : point;
    samples.splice(samples.indexOf(middle),1);
    remember(part,middle);
  }
  if (part.conflicts?.includes(point.reset)) samples.find(p=>p.reset===point.reset).conflict=true;
}

function logShort(target,p,at,until,thread,turn) {
  const started=target.resumedAt??target.startedAt??target.started;
  // At the close timestamp a later line can invalidate an earlier one, never create a new endpoint.
  if (!timestamp(at) || at<started || at>Date.now() ||
      (until && (at>until || (at===until && target.shortLog?.last?.at!==at))) ||
      [p.thread_id,p.threadId,p.session_id,p.sessionId].some(id=>disagree(id,thread)) ||
      [p.turn_id,p.turnId].some(id=>disagree(id,turn)) || p.agentId || p.agent_id) return;
  const value=quota(p.rate_limits??p.rateLimits,300,at);
  if (!value) return;
  const point={at,...value,source:'log'};
  const log=target.shortLog??={};
  addSample(log,point);
  if (!log.last || log.last.at<at) log.last=point;
  else if (log.last.at===at && (log.last.left!==point.left || log.last.reset!==point.reset))
    log.last.conflict=true;
}

function beforeResponse(target,at) {
  const log=target.shortLog;
  if (!log) return;
  delete log.last;
  // Log order disambiguates events that share the same millisecond.
  if (log.samples) log.samples=log.samples.filter(p=>p.at!==at);
}

function ensureShort(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS task_short (
    scope TEXT PRIMARY KEY REFERENCES tasks(scope) ON DELETE CASCADE, revision INTEGER, data TEXT)`);
}

function readShort(db,scope) {
  return db.prepare('SELECT revision,data FROM task_short WHERE scope=?').get(scope);
}

// The owner may initially be anonymous. Bind every part again when the header arrives.
function updateShort(db,row,meta,owner,change,previous) {
  const index=meta.parts?.length??0;
  if (!owner || index>=64) return;
  const prior=readShort(db,row.scope);
  const parts=JSON.parse(prior?.data||'[]');
  if (row.owner) {
    if (row.owner!==owner) return;
    for (const [i,p] of parts.entries()) if (p && p.owner!==owner) parts[i]=null;
  } else if (parts[index] && parts[index].owner!==owner) return;
  for (let i=previous?0:index;i<=index;i++) {
    const priorPart=meta.parts?.[i];
    const started=priorPart ? priorPart.started : meta.segmentAt??row.started;
    if (!timestamp(started) || (priorPart && (!previous[i] || previous[i].end>priorPart.updated))) continue;
    const part=parts[i]?.started===started ? parts[i] : {owner,started};
    const {opening,closing}=part;
    change(part,priorPart && previous[i]);
    if (part.opening && opening!==part.opening) check(part,part.opening);
    if (part.closing && closing!==part.closing) check(part,part.closing);
    if (part.samples && (opening!==part.opening || closing!==part.closing)) {
      part.samples=part.samples.filter(p=>p.at>(part.opening?.at??0) && p.at<(part.closing?.at??Infinity));
      if (!part.samples.length) delete part.samples;
    }
    if (part.opening || part.closing || part.samples) parts[i]=part;
  }
  if (!parts.some(Boolean)) {
    if (prior) db.prepare('DELETE FROM task_short WHERE scope=?').run(row.scope);
    return;
  }
  saveShort(db,row.scope,parts,prior);
}

function saveShort(db,scope,parts,prior) {
  const data=JSON.stringify(parts);
  if (prior?.data!==data) db.prepare(`INSERT INTO task_short VALUES(?,1,?) ON CONFLICT(scope) DO UPDATE
    SET revision=revision+1,data=excluded.data`).run(scope,data);
}

// A delayed hook may belong to an earlier segment. Match by owner, response and token count.
function alignShort(db,row,meta,requests) {
  if (!row.owner || !requests) return;
  const prior=readShort(db,row.scope);
  if (!prior) return;
  const parts=JSON.parse(prior.data);
  const first=parts.find(p=>p?.owner===row.owner && p.closing);
  if (!first) return;
  const delayed=db.prepare('SELECT request,tokens,ts FROM attempts WHERE turn=? AND ts>? ORDER BY ts LIMIT ?')
    .all(row.scope,first.closing.at,maxPoints+1);
  if (!delayed.length || delayed.length>maxPoints) return;
  const byId=new Map(delayed.map(a=>[a.request,a]));
  for (const r of requests) {
    const i=r.segment-1,p=parts[i];
    const start=meta.parts?.[i]?.started??meta.segmentAt??row.started;
    if (p?.owner!==row.owner || !p.closing || p.started!==start ||
        r.anonymous || typeof r.id!=='string' || !r.id ||
        !(r.ts>=(p.opening?.at??start) && r.ts<=p.closing.at)) continue;
    const id=key(['response',r.id]),receipt=byId.get(id);
    if (!receipt || receipt.ts<=p.closing.at || receipt.tokens==null || total(r.usage)!==receipt.tokens) continue;
    (p.late??={})[id]=[r.ts,receipt.tokens];
    byId.delete(id);
  }
  saveShort(db,row.scope,parts,prior);
}

function settleShort(db,row,meta,owner,data) {
  updateShort(db,row,meta,owner,(p,previous)=>{
    const {log,point,lastRequest,end,corrected,ambiguous}=previous??data;
    const start=Math.max(p.started,data.since??0);
    const last=log?.last;
    const validLog=end && last && !last.conflict && lastRequest>=start && last.at>=lastRequest && last.at<=end;
    // After a late response, only the reread can resolve a same-millisecond log endpoint.
    if (corrected && p.closing && (!lastRequest || lastRequest>p.closing.at ||
        (lastRequest===p.closing.at && p.closing.source==='log'))) p.closing=undefined;
    if (point && point.from>=start && point.at>=(lastRequest??0)) p.closing=point;
    else if (validLog && (!p.closing || (p.closing.source==='log' && last.at>p.closing.at))) p.closing=last;
    if (log && lastRequest>=start && (!end || lastRequest<=end)) {
      if (log.conflict || ambiguous) p.conflict=true;
      for (const reset of log.conflicts??[]) conflict(p,reset);
      const until=end??Date.now();
      for (const s of log.samples??[]) if (s.at>=start && s.at<=until) addSample(p,s);
      for (const [reset,left,first,last] of log.checks??[]) {
        if (first>=start && first<=until) addSample(p,{at:first,reset,left},true);
        if (last!==first && last>=start && last<=until) addSample(p,{at:last,reset,left},true);
      }
    }
    if (end && (!previous || !p.ended)) p.ended=end;
  },data.previous);
}

function enrichShort(db,row,stored) {
  if (!row.owner || !row.scope) return;
  if (stored===undefined && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_short'").get())
    stored=readShort(db,row.scope);
  if (!stored) return;
  const parts=JSON.parse(stored.data);
  for (const [i,p] of (row.parts??[row]).entries()) {
    const part=parts[i];
    if (part?.owner!==row.owner || part.started!==p.started) continue;
    row.shortRevision=stored.revision;
    const {owner,started,ended,checks,...samples}=part;
    if (samples.opening || samples.closing || samples.samples) p.shortSamples=samples;
  }
  if (row.parts?.at(-1)?.shortSamples) row.shortSamples=row.parts.at(-1).shortSamples;
}

module.exports={quota,liveShort,addSample,logShort,beforeResponse,ensureShort,updateShort,settleShort,enrichShort,alignShort};
