'use strict';
const {count,retention}=require('./meter.cjs');

// Use millionths of a percentage point. Never sum overlapping per-turn deltas.
const scale=1e6;
const validLeft=x=>Number.isFinite(x) && x>=0 && x<=100;
function validWindow(w,tokens) {
  if (!w || !count(w.start) || !count(w.end) || w.start>=w.end || !count(w.reset) ||
      w.end>=w.reset*1000 || w.start<w.reset*1000-retention ||
      !validLeft(w.opening) || !validLeft(w.closing) || w.closing>w.opening ||
      !count(tokens) || !Array.isArray(w.progress) || w.progress.length>16) return false;
  let t=w.start,n=0;
  for (const p of w.progress) {
    if (!Array.isArray(p) || p.length!==2 || !count(p[0]) || !count(p[1]) ||
        p[0]<=t || p[0]>=w.end || p[1]<=n || p[1]>tokens) return false;
    [t,n]=p;
  }
  return true;
}

function progressReader(db) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='attempts'").get())
    return db.prepare('SELECT ts,tokens FROM attempts WHERE turn=? ORDER BY ts,rowid');
}

// Only transmit bounded cumulative progress, never request IDs or message contents.
function windowFor(row,attempts) {
  const w={start:row.sampled,end:row.updated,reset:row.startReset,
    opening:row.opening,closing:row.closing,progress:[]};
  if (row.endReset!==w.reset || !['done','interrupted'].includes(row.state) ||
      row.observed===2 || !validWindow(w,row.tokens)) return null;
  const points=attempts?.all(row.scope) || [];
  let n=0;
  const step=Math.ceil(points.length/16);
  for (const [i,p] of points.entries()) {
    if (p.tokens==null || p.ts<=w.start || p.ts>w.end) {n=-1;break;}
    n+=p.tokens;
    if (((i+1)%step===0 || i===points.length-1) && p.ts<w.end) w.progress.push([p.ts,n]);
  }
  // A missing or conflicting request stream falls back to the verified turn average.
  if (n!==row.tokens || !validWindow(w,row.tokens)) w.progress=[];
  return w;
}

function consumed(r,time) {
  const w=r.weekly;
  let start=w.start,base=0;
  for (const [t,n] of w.progress) {
    if (time<=t) return base+(n-base)*(time-start)/(t-start);
    start=t;
    base=n;
  }
  return base+(r.tokens-base)*(time-start)/(w.end-start);
}

function allocate(rows) {
  const periods=new Map(), shares={}, totals=[];
  const intervals=[];
  for (const r of rows) {
    if (r.observed===0 && r.tokens===0) continue;
    const w=r.weekly;
    if (!validWindow(w,r.tokens)) {
      intervals.push({start:r.from??r.ts,end:r.ts});
      continue;
    }
    intervals.push(w);
    if (!periods.has(w.reset)) periods.set(w.reset,new Map());
    const events=periods.get(w.reset);
    for (const [time,left,kind] of [[w.start,w.opening,'start'],[w.end,w.closing,'end']]) {
      if (!events.has(time)) events.set(time,{values:new Set(),start:[],end:[]});
      const event=events.get(time);
      event.values.add(Math.round(left*scale));
      event[kind].push(r);
    }
  }
  for (const [reset,events] of periods) {
    const active=new Map();
    const summary={reset,drop:0,unassigned:0};
    totals.push(summary);
    const times=[...events.keys()].sort((a,b)=>a-b);
    // Overlapping windows with contradictory resets cannot both own the same drop.
    const unknown=intervals.filter(w=>w.reset!==reset && w.end>=times[0] && w.start<=times.at(-1))
      .sort((a,b)=>a.start-b.start || a.end-b.end);
    let previous,lowest,uncertain=false,index=0,blockedUntil=0;
    for (const t of times) {
      const e=events.get(t);
      const left=Math.min(...e.values);
      const conflict=e.values.size>1 || left>lowest;
      const drop=Math.max(0,(lowest??left)-left);
      summary.drop+=drop;
      while (index<unknown.length && (unknown[index].start<t || unknown[index].end===t))
        blockedUntil=Math.max(blockedUntil,unknown[index++].end);
      if (drop) {
        const weights=[];
        if (!conflict && !uncertain && blockedUntil<=previous) {
          for (const [id,r] of active) {
            const weight=consumed(r,t)-consumed(r,previous);
            if (weight>0) weights.push({id,weight});
          }
        }
        const sum=weights.reduce((n,w)=>n+w.weight,0);
        if (!sum) {
          summary.unassigned+=drop;
          for (const id of active.keys()) shares[id].partial=true;
        } else {
          let remaining=drop;
          for (const item of weights) {
            const exact=drop*item.weight/sum;
            const whole=Math.floor(exact);
            shares[item.id].units+=whole;
            remaining-=whole;
            item.remainder=exact-whole;
          }
          weights.sort((a,b)=>b.remainder-a.remainder || a.id.localeCompare(b.id));
          for (let i=0;i<remaining;i++) shares[weights[i].id].units++;
        }
      }
      for (const r of e.end) active.delete(r.session+r.turn);
      for (const r of e.start) {
        const id=r.session+r.turn;
        active.set(id,r);
        shares[id]={units:0,device:r.device,tokens:r.tokens,start:t,end:r.weekly.end,reset};
      }
      previous=t;
      uncertain=conflict;
      lowest=Math.min(lowest??left,left);
    }
  }
  return {shares,totals};
}
module.exports={progressReader,windowFor,validWindow,allocate};
