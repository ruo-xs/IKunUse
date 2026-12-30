'use strict';
const {count,retention}=require('./meter.cjs');
const {allocate,validPart,consumed,maxPoints,maxParts}=require('./weekly.cjs');

const duration=300*60000;
const fields=(v,names)=>v && typeof v==='object' && !Array.isArray(v) &&
  Object.keys(v).every(k=>names.includes(k));
const current=(at,reset)=>count(reset)>0 && count(reset*1000) &&
  at>=reset*1000-duration && at<reset*1000;
const usable=(s,r)=>s && count(s.at)>0 && s.at>=r.start && s.at<=r.end &&
  Number.isFinite(s.left) && s.left>=0 && s.left<=100 &&
  (s.reset==null || current(s.at,s.reset));

function validShort(short,row) {
  if (!fields(short,['runs']) || !Array.isArray(short.runs) ||
      !short.runs.length || short.runs.length>maxParts || !count(row.tokens) || row.observed===2) return false;
  if ((row.from!=null && short.runs[0]?.start!==row.from) ||
      (row.until!=null && short.runs.at(-1)?.end!==row.until)) return false;
  let previous=0,total=0,points=0,windows=0;
  for (const r of short.runs) {
    if (!fields(r,['start','end','tokens','windows','opening','closing']) ||
        !count(r.start) || !count(r.end) || r.start<previous || r.end<=r.start ||
        count(r.tokens)==null || !Array.isArray(r.windows) ||
        (windows+=r.windows.length)>maxParts) return false;
    for (const k of ['opening','closing']) if (k in r &&
        (!fields(r[k],['at','left','reset']) || !usable(r[k],r))) return false;
    if (r.opening?.at>r.closing?.at) return false;
    let used=0,last=r.opening?.at??r.start,reset=0,continuous=true;
    for (const w of r.windows) {
      if (!validPart(w,w?.tokens,true) || !w.tokens || !current(w.start,w.reset) || w.openFrom<r.start ||
          w.start<last || w.end>(r.closing?.at??r.end) || (used+=w.tokens)>r.tokens ||
          (points+=w.progress.length)>maxPoints || w.reset<=reset) return false;
      if (w.start===r.opening?.at && (w.opening!==r.opening.left || w.reset!==r.opening.reset)) return false;
      if (w.end===r.closing?.at && (w.closing!==r.closing.left || w.reset!==r.closing.reset)) return false;
      if ((r.opening?.reset===w.reset && w.opening>r.opening.left) ||
          (r.closing?.reset===w.reset && w.closing<r.closing.left)) return false;
      if (w.start!==last) continuous=false;
      last=w.end;
      reset=w.reset;
    }
    if (r.windows.length && continuous && last===(r.closing?.at??r.end) && used!==r.tokens) return false;
    previous=r.end;
    total+=r.tokens;
  }
  return total===row.tokens && previous-short.runs[0].start<=retention;
}

// One cumulative curve per running segment. Rounding the boundaries, not
// each difference, keeps every token on just one side of a reset or gap.
function curve(run,points) {
  const start=run.opening?.at??run.start,end=run.closing?.at??run.end;
  if (points[0]?.ts<start || points.at(-1)?.ts>end) return null;
  let sum=0;
  const progress=[];
  for (const p of points) {
    if (count(p.tokens)==null || p.ts===start || (progress.length>=maxPoints && p.ts<end)) {
      sum=-1;
      break;
    }
    sum+=p.tokens;
    if (p.tokens && p.ts<end) progress.push([p.ts,sum]);
  }
  const average=sum!==run.tokens;
  return {tokens:run.tokens,weekly:{start,end,progress:average?[]:progress},average};
}

function slice(c,a,b) {
  const offset=Math.round(consumed(c,a.at));
  const tokens=Math.round(consumed(c,b.at))-offset;
  if (!(tokens>0)) return null;
  const window={start:a.at,end:b.at,reset:a.reset,opening:a.left,closing:b.left,tokens,progress:[]};
  if (c.average) window.average=true;
  for (const [ts,n] of c.weekly.progress)
    if (ts>a.at && ts<b.at && n>offset) window.progress.push([ts,n-offset]);
  if (a.source==='log' || b.source==='log') window.source='log';
  else if (a.source && b.source) window.source='live';
  if (a.from && a.from<=a.at) window.openFrom=a.from;
  if (b.from>=a.at && b.from<=b.at) window.closeFrom=b.from;
  return window;
}

function shortFor(row,attempts) {
  const parts=row.parts||[row];
  if (!['done','interrupted'].includes(row.state) || row.observed===2 ||
      !count(row.tokens) || parts.length>maxParts || !parts.some(p=>p.shortSamples)) return null;
  const points=attempts?.all(row.scope,parts)||[],runs=[];
  let i=0;
  for (const p of parts) {
    const r={start:p.started,end:p.updated,tokens:p.tokens,windows:[]};
    runs.push(r);
    const begin=i;
    while (i<points.length && points[i].ts<=r.end) i++;
    const s=p.shortSamples;
    if (!s) continue;
    for (const k of ['opening','closing']) if (usable(s[k],r)) {
      const {at,left,reset}=s[k];
      r[k]={at,left,reset:reset??null};
    }
    if (!r.tokens || s.conflict) continue;
    const c=curve(r,points.slice(begin,i));
    if (!c) continue;
    const readings=[s.opening,...(s.samples||[]),s.closing]
      .filter(x=>usable(x,r) && x.reset && x.at>=c.weekly.start && x.at<=c.weekly.end)
      .sort((a,b)=>a.at-b.at);
    // Never invent either side of a reset. A single sample is not a drop.
    for (let j=0;j<readings.length;) {
      const a=readings[j++];
      let b=a,conflict=a.conflict || s.conflicts?.includes(a.reset);
      while (j<readings.length && readings[j].reset===a.reset) {
        const next=readings[j++];
        if (next.conflict || next.left>b.left || (next.at===b.at && next.left!==b.left)) conflict=true;
        b=next;
      }
      if (!conflict && b.at>a.at && (b.from==null || b.from>=a.at)) {
        const w=slice(c,a,b);
        if (w) r.windows.push(w);
      }
    }
  }
  if (i<points.length) return null;
  const size=runs.reduce((n,r)=>n+r.windows.reduce((cnt,w)=>cnt+w.progress.length,0),0);
  const short=size>maxPoints?compactShort({runs}):{runs};
  return validShort(short,{tokens:row.tokens,from:row.started,until:row.updated})?short:null;
}

function compactShort(short) {
  return {runs:short.runs.map(r=>({...r,windows:r.windows.map(w=>w.progress.length?
    {...w,progress:[],average:true}:w)}))};
}

// Shares on the wire always use the original turn, even if the allocator
// processed a number of disjoint windows for it.
function allocateShort(rows) {
  const shares={},pieces=[],owners=new Map();
  for (const row of rows) {
    const {session,turn,tokens,device,short}=row;
    const id=session+turn;
    if (!short || !validShort(short,{tokens,observed:row.observed})) {
      if (row.observed!==0 || tokens!==0) {
        const earlier=row.segments?.slice(0,-1)??[];
        for (const [from,ts] of earlier) pieces.push({from,ts,observed:2});
        pieces.push({from:row.segments?.at(-1)?.[0]??row.from??row.ts,ts:row.ts,observed:2});
      }
      continue;
    }
    const runs=short.runs,first=runs[0],last=runs.at(-1);
    const share=shares[id]={units:0,device,tokens,start:first.start,end:last.end,
      segments:runs.map(r=>[r.start,r.end]),periods:[]};
    if (row.revision!=null) share.revision=row.revision;
    if (first.opening) Object.assign(share,{opening:first.opening.left,startReset:first.opening.reset});
    if (last.closing) Object.assign(share,{closing:last.closing.left,endReset:last.closing.reset});
    let index=0;
    for (const r of runs) {
      if (!r.tokens) continue;
      let cursor=r.start;
      const gap=end=>{
        if (cursor<end) pieces.push({from:cursor,ts:end,observed:2});
      };
      if (!r.opening || !r.closing || r.windows[0]?.start!==r.opening.at ||
          r.windows.at(-1)?.end!==r.closing.at || r.windows.length!==1) share.partial=true;
      for (const w of r.windows) {
        gap(w.start);
        cursor=w.end;
        const key=id+'#'+index++;
        owners.set(key,share);
        const {tokens,...weekly}=w;
        pieces.push({session:key,turn:'',device,tokens,weekly,observed:row.observed});
      }
      gap(r.end);
    }
    if (!index) share.unavailable=true;
  }
  const computed=allocate(pieces);
  for (const [key,s] of Object.entries(computed.shares)) {
    const share=owners.get(key);
    let period=share.periods.find(p=>p.reset===s.reset);
    if (!period) share.periods.push(period={reset:s.reset,units:0});
    share.units+=s.units;
    period.units+=s.units;
    if (s.partial) share.partial=period.partial=true;
    if (s.average) share.average=period.average=true;
  }
  return {shares,totals:computed.totals};
}

module.exports={shortFor,validShort,allocateShort,compactShort};
