'use strict';
const {count,retention}=require('./meter.cjs');

// Units are millionths of a percentage point throughout the ledger.
const scale=1e6, maxPoints=512, maxParts=64;
const validLeft=x=>Number.isFinite(x) && x>=0 && x<=100;
const fields=new Set(['start','end','reset','opening','closing','progress','average','source','openFrom','closeFrom']);

function validPart(w,tokens,nested) {
  if (!w || count(tokens)==null || (!nested && !tokens) || !count(w.start) || !count(w.end) || w.start>=w.end ||
      !count(w.reset) || !count(w.reset*1000) || w.end>=w.reset*1000 || w.start<w.reset*1000-retention ||
      !validLeft(w.opening) || !validLeft(w.closing) || w.closing>w.opening ||
      !Array.isArray(w.progress) || w.progress.length>maxPoints ||
      Object.keys(w).some(k=>!fields.has(k) && k!==(nested?'tokens':'parts')) ||
      ('source' in w && !['live','log'].includes(w.source)) ||
      ('average' in w && (w.average!==true || w.progress.length)) ||
      ('openFrom' in w && (!count(w.openFrom) || w.openFrom>w.start || w.openFrom<w.start-retention)) ||
      ('closeFrom' in w && (!count(w.closeFrom) || w.closeFrom>w.end || w.closeFrom<w.start))) return false;
  let t=w.start,n=0;
  for (const p of w.progress) {
    if (!Array.isArray(p) || p.length!==2 || !count(p[0]) || !count(p[1]) ||
        p[0]<=t || p[0]>=w.end || p[1]<=n || p[1]>tokens) return false;
    [t,n]=p;
  }
  return true;
}

function validSegments(parts,limit=maxParts) {
  return Array.isArray(parts) && parts.length>0 && parts.length<=limit &&
    parts.every((p,i)=>Array.isArray(p) && p.length===2 && count(p[0]) && count(p[1]) &&
      p[0]<p[1] && (i===0 || parts[i-1][1]<=p[0])) && parts.at(-1)[1]-parts[0][0]<=retention;
}

function missingRanges(row) {
  const parts=row.segments;
  return validSegments(parts) && parts[0][0]===row.from && parts.at(-1)[1]===row.ts ?
    parts:[[row.from??row.ts,row.ts]];
}

function validWindow(w,tokens) {
  if (!validPart(w,tokens,false)) return false;
  if (!('parts' in w)) return true;
  if (!Array.isArray(w.parts) || w.parts.length<2 || w.parts.length>maxParts || w.progress.length) return false;
  let end=w.start,n=0,points=0;
  for (const p of w.parts) {
    if (!validPart(p,p?.tokens,true) || p.reset!==w.reset || p.start<end) return false;
    end=p.end;
    n+=p.tokens;
    points+=p.progress.length;
  }
  return n===tokens && points<=maxPoints && w.parts[0].start===w.start && end===w.end &&
    w.parts[0].opening===w.opening && w.parts.at(-1).closing===w.closing;
}

function legacyWindow(w) {
  if (!w || w.parts || !validWindow(w,Number.MAX_SAFE_INTEGER) || w.progress.length>16) return null;
  const {start,end,reset,opening,closing,progress}=w;
  return {start,end,reset,opening,closing,progress};
}

function progressReader(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='attempts'").get()) return;
  const limit=maxPoints+maxParts+1;
  const grouped=source=>({source,read:db.prepare(`SELECT ts, CASE WHEN count(*)=count(tokens) THEN total(tokens) END tokens
    FROM ${source} WHERE turn=? GROUP BY ts ORDER BY ts LIMIT ${limit}`)});
  const original=grouped('attempts');
  let adjusted;
  return {all(scope,parts) {
    const args=[scope];
    let query=original;
    if (parts?.some(p=>p.shortSamples?.late)) {
      const times=Object.assign({},...parts.map(p=>p.shortSamples?.late));
      adjusted??=grouped(`(SELECT a.turn,a.tokens,coalesce(json_extract(j.value,'$[0]'),a.ts) AS ts
        FROM attempts a LEFT JOIN json_each(?) j ON j.key=a.request AND a.tokens=json_extract(j.value,'$[1]'))`);
      query=adjusted;
      args.unshift(JSON.stringify(times));
    }
    const rows=query.read.all(...args);
    // Short windows still need the first and last omitted response in each segment.
    if (parts && rows.length===limit) {
      query.bounds??=db.prepare(`SELECT min(ts) first,max(ts) last FROM ${query.source} WHERE turn=? AND ts>? AND ts<=?`);
      for (const end of [...parts.map(p=>p.updated),Number.MAX_SAFE_INTEGER]) {
        const after=rows.at(-1).ts;
        if (end<=after) continue;
        const {first,last}=query.bounds.get(...args,after,end);
        if (first!=null) rows.push({ts:first,tokens:null});
        if (last!==first) rows.push({ts:last,tokens:null});
      }
    }
    return rows;
  }};
}

// Only interpolate within a running segment. Missing requests force a marked average.
function segment(row,points,nested=false) {
  const w={start:row.sampled,end:row.ended??row.updated,reset:row.startReset,
    opening:row.opening,closing:row.closing,progress:[]};
  for (const k of ['openFrom','closeFrom','source']) if (row[k]!=null) w[k]=row[k];
  if (row.endReset!==w.reset || !validPart(w,row.tokens,nested) ||
      points[0]?.ts<w.start || (w.source==='log' && points.at(-1)?.ts>w.end)) return null;
  let n=0;
  for (const p of points) {
    if (count(p.tokens)==null || p.ts<=w.start || p.ts>w.end) {n=-1;break;}
    n+=p.tokens;
    if (!p.tokens || p.ts===w.end) continue;
    const last=w.progress.at(-1);
    if (last?.[0]===p.ts) last[1]=n;
    else w.progress.push([p.ts,n]);
    if (w.progress.length>maxPoints) return null;
  }
  if (n!==row.tokens || !validPart(w,row.tokens,nested)) {
    w.progress=[];
    w.average=true;
  }
  return w;
}

function windowFor(row,attempts) {
  if (!['done','interrupted'].includes(row.state) || row.observed===2) return null;
  const points=attempts?.all(row.scope) || [];
  if (row.parts==null) return segment(row,points);
  if (!Array.isArray(row.parts) || row.parts.length<2 || row.parts.length>maxParts) return null;
  const parts=[];
  let index=0;
  for (const p of row.parts) {
    const first=index;
    while (index<points.length && points[index].ts<=(p.ended??p.updated)) index++;
    const part=segment(p,points.slice(first,index),true);
    if (!part) return null;
    parts.push({...part,tokens:p.tokens});
  }
  if (index<points.length) return null;
  const first=parts[0],last=parts.at(-1);
  const w={start:first.start,end:last.end,reset:first.reset,opening:first.opening,closing:last.closing,progress:[],parts};
  if (parts.some(p=>p.average)) w.average=true;
  if (parts.some(p=>p.source==='log')) w.source='log';
  else if (parts.every(p=>p.source==='live')) w.source='live';
  return validWindow(w,row.tokens) ? w : null;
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

// Compare samples pairwise. Never merge nearby short jobs or chain the tolerance.
function flagConflicts(events) {
  const past=[];
  for (const e of events) {
    e.conflict=e.values.size>1 || e.resets.size>1;
    const samples=[];
    for (const kind of ['start','end']) for (const {id,weekly:w} of e[kind]) {
      const from=(kind==='start'?w.openFrom:w.closeFrom)??e.time;
      const left=Math.round((kind==='start'?w.opening:w.closing)*scale);
      const since=kind==='end' ? Math.min(from,e.time-2000) : from;
      for (let i=past.length-1;i>=0 && past[i].event.time>=since;i--) {
        const p=past[i];
        if (id===p.id || p.left===left) continue;
        const concurrent=kind==='end' && p.kind==='end' && w.start<p.event.time;
        if (concurrent || from<p.event.time) e.conflict=p.event.conflict=true;
      }
      samples.push({id,kind,event:e,left});
    }
    past.push(...samples);
  }
}

function distribute(drop,weights,shares) {
  const sum=weights.reduce((n,w)=>n+w.weight,0);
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

function allocate(rows) {
  const shares={}, totals=[], intervals=[], windows=[];
  for (const r of rows) {
    if (r.observed===0 && r.tokens===0) continue;
    if (r.observed===2 || !validWindow(r.weekly,r.tokens)) {
      for (const [start,end] of missingRanges(r)) intervals.push({start,end});
      continue;
    }
    windows.push(r);
  }
  // Anchor near-identical reset timestamps to one low-water mark, independently of upload order.
  windows.sort((a,b)=>a.weekly.reset-b.weekly.reset || (a.session+a.turn).localeCompare(b.session+b.turn));
  const periods=new Map();
  let reset;
  for (const r of windows) {
    const w=r.weekly,id=r.session+r.turn;
    if (!reset || w.reset-reset>5) {
      reset=w.reset;
      periods.set(reset,new Map());
    }
    const events=periods.get(reset);
    const share=shares[id]={units:0,device:r.device,tokens:r.tokens,start:w.start,end:w.end,reset};
    if (w.parts) share.segments=w.parts.map(p=>[p.start,p.end]);
    for (const part of w.parts || [w]) {
      intervals.push({reset,start:part.start,end:part.end});
      if (part.average) share.average=true;
      const active={id,tokens:part.tokens??r.tokens,weekly:part};
      for (const [time,left,kind] of [[part.start,part.opening,'start'],[part.end,part.closing,'end']]) {
        if (!events.has(time)) events.set(time,{time,values:new Set(),resets:new Set(),start:[],end:[]});
        const event=events.get(time);
        event.values.add(Math.round(left*scale));
        event.resets.add(part.reset);
        event[kind].push(active);
      }
    }
  }
  for (const [reset,map] of periods) {
    const active=new Map();
    const summary={reset,drop:0,unassigned:0};
    totals.push(summary);
    const events=[...map.values()].sort((a,b)=>a.time-b.time);
    flagConflicts(events);
    const unknown=intervals.filter(w=>w.reset!==reset && w.end>=events[0].time && w.start<=events.at(-1).time)
      .sort((a,b)=>a.start-b.start || a.end-b.end);
    let previous,lowest,uncertain=false,index=0,blockedUntil=0;
    for (const e of events) {
      const t=e.time,left=Math.min(...e.values);
      const conflict=e.conflict || left>lowest;
      if (conflict) for (const r of [...e.start,...e.end]) shares[r.id].partial=true;
      const drop=Math.max(0,(lowest??Math.max(...e.values))-left);
      summary.drop+=drop;
      while (index<unknown.length && (unknown[index].start<t || unknown[index].end===t))
        blockedUntil=Math.max(blockedUntil,unknown[index++].end);
      if (drop) {
        const weights=[];
        if (!conflict && !uncertain && blockedUntil<=previous) {
          for (const [id,r] of active) {
            // A still-active turn closing above this balance contradicts this drop.
            if (!e.resets.has(r.weekly.reset) || Math.round(r.weekly.closing*scale)>left) {
              weights.length=0;
              break;
            }
            const weight=consumed(r,t)-consumed(r,previous);
            if (weight>0) weights.push({id,weight});
          }
        }
        if (weights.length) {
          distribute(drop,weights,shares);
          if (weights.length>1 && weights.some(w=>active.get(w.id).weekly.average))
            for (const {id} of weights) shares[id].average=true;
        } else {
          summary.unassigned+=drop;
          for (const id of active.keys()) shares[id].partial=true;
        }
      }
      for (const r of e.end) active.delete(r.id);
      for (const r of e.start) active.set(r.id,r);
      previous=t;
      uncertain=conflict;
      lowest=Math.min(lowest??left,left);
    }
  }
  return {shares,totals};
}
module.exports={progressReader,windowFor,validWindow,legacyWindow,allocate,
  validPart,validSegments,missingRanges,consumed,maxPoints,maxParts};
