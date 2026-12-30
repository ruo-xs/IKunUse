'use strict';
const {retention,count,key}=require('../plugins/ikunuse/src/meter.cjs');
const {validCorrection,hex}=require('../plugins/ikunuse/src/sync.cjs');
const {validWindow,validSegments}=require('../plugins/ikunuse/src/weekly.cjs');
const {validShort}=require('../plugins/ikunuse/src/short.cjs');

const only=(v,names)=>Object.keys(v).every(k=>names.includes(k));
function validEvidence(r){
  const e=r.evidence;
  if (!e) return e==null;
  if (!only(e,['revision','state','confirmed','window','correction']) ||
      count(e.revision)===null || !['done','partial','interrupted'].includes(e.state) ||
      typeof e.confirmed!=='boolean' || (e.confirmed && r.observed!==0)) return false;
  if (e.window!=null && (r.observed===2 || !validWindow(e.window,r.tokens) ||
      !(e.window.end<=r.until) || (r.from && e.window.start<r.from))) return false;
  return e.correction==null || validCorrection(r,e.correction);
}

function validShortEntry(r){
  return !!r && only(r,['session','turn','tokens','revision','shortRevision','short']) &&
    [r.session,r.turn].every(id=>typeof id==='string' && hex.test(id)) &&
    count(r.tokens)>0 && count(r.revision)!=null && count(r.shortRevision)>0 &&
    (r.short===null || validShort(r.short,r));
}

function createLedger(db,now){
  // Keep the original columns intact for 1.x installations and in-place upgrades.
  db.exec('CREATE TABLE IF NOT EXISTS reports (owner TEXT,session TEXT,turn TEXT,device TEXT,version INTEGER,data TEXT,'+
    'PRIMARY KEY(owner,session,turn,device,version), FOREIGN KEY(owner,session,turn) REFERENCES history(owner,session,turn) ON DELETE CASCADE);'+
    'CREATE TABLE IF NOT EXISTS short_reports (owner TEXT,session TEXT,turn TEXT,device TEXT,revision INTEGER,tokens INTEGER,shortRevision INTEGER,data TEXT,'+
    'PRIMARY KEY(owner,session,turn,device), FOREIGN KEY(owner,session,turn) REFERENCES history(owner,session,turn) ON DELETE CASCADE);'+
    'CREATE TABLE IF NOT EXISTS activity (owner TEXT,session TEXT,turn TEXT,device TEXT,revision INTEGER,ts INTEGER,started INTEGER,phase INTEGER,'+
    'PRIMARY KEY(owner,session,turn,device));'+
    'CREATE TABLE IF NOT EXISTS run_lists (owner TEXT,session TEXT,turn TEXT,device TEXT,revision INTEGER,ts INTEGER,started INTEGER,parts TEXT,'+
    'PRIMARY KEY(owner,session,turn,device));'+
    'CREATE TABLE IF NOT EXISTS segments (owner TEXT,session TEXT,turn TEXT,device TEXT,started INTEGER,ts INTEGER,revision INTEGER,kind TEXT,seen INTEGER,'+
    'PRIMARY KEY(owner,session,turn,device,started))');
  db.prepare('DELETE FROM activity WHERE ts<?').run(now-retention);
  db.prepare('DELETE FROM segments WHERE ts<?').run(now-retention);
  db.prepare('DELETE FROM run_lists WHERE ts<?').run(now-retention);
}

// Compare evidence, never the unrelated revision counters of two mirrors.
function shortRank(short){
  if (!short) return [-1];
  let covered=0,tokens=0,exact=0,points=0,source=0,snapshots=0;
  for (const run of short.runs){
    snapshots+=Number(!!run.opening)+Number(!!run.closing);
    for (const w of run.windows){
      const span=w.end-w.start;
      covered+=span;
      tokens+=w.tokens;
      if (!w.average) exact+=span;
      points+=w.progress.length;
      source+=w.source==='live'?span:w.source==='log'?-span:0;
    }
  }
  return [covered,tokens,exact,points,source,snapshots,key([short])];
}
function betterShort(a,b){
  for (let i=0;i<a.length;i++) if (a[i]!==b[i]) return a[i]>b[i];
  return false;
}

function shortWriter(db,owner,device,now){
  const where=' WHERE owner=? AND session=? AND turn=? AND device=?';
  const report=db.prepare('SELECT r.data,a.phase FROM reports r JOIN activity a USING(owner,session,turn,device)'+where+' AND r.version=2');
  const prior=db.prepare('SELECT revision,tokens,shortRevision,data FROM short_reports'+where);
  const put=db.prepare('INSERT OR REPLACE INTO short_reports VALUES(?,?,?,?,?,?,?,?)');
  return ({session,turn,revision,tokens,shortRevision,short})=>{
    const k=[owner,session,turn,device],accepted=report.get(...k);
    const base=accepted && JSON.parse(accepted.data);
    if (short?.runs.at(-1).end>now+300000) return 'future';
    if (short?.runs[0].start<now-retention) return 'expired';
    if (!base || accepted.phase!==SETTLED ||
        base.revision!==revision || base.tokens!==tokens || base.state==='partial' ||
        !base.from || !base.until || (short && !validShort(short,base))) return 'unmatched';
    if (base.from<now-retention) return 'expired';
    if (base.until>now+300000 || base.ts>now+300000) return 'future';
    const old=prior.get(...k);
    if (old?.revision===revision && old.tokens===tokens){
      if (old.shortRevision>shortRevision) return 'stale';
      if (old.shortRevision===shortRevision){
        const prev=JSON.parse(old.data);
        if (key([prev])===key([short])) return 'ok';
        if (!betterShort(shortRank(short),shortRank(prev))) return 'stale';
      }
    }
    // A null correction keeps its revision, so an older replay cannot resurrect it.
    put.run(...k,revision,tokens,shortRevision,short?JSON.stringify(short):null);
    return 'ok';
  };
}

function selectShorts(db,owner,turns,now){
  const candidates=db.prepare(`SELECT s.session,s.turn,s.revision,s.data,r.data AS base,
      json_extract(first.data,'$.revision') AS originRevision
    FROM short_reports s JOIN reports r USING(owner,session,turn,device)
    JOIN activity a USING(owner,session,turn,device) JOIN history h USING(owner,session,turn)
    JOIN origins o USING(owner,session,turn)
    LEFT JOIN reports first ON first.owner=s.owner AND first.session=s.session AND first.turn=s.turn
      AND first.device=o.device AND first.version=2
    WHERE s.owner=? AND r.version=2 AND s.data IS NOT NULL AND a.phase=2
      AND h.tokens=s.tokens`);
  const winners=new Map();
  // Stream mirror evidence instead of materializing every mirror's progress.
  for (const c of candidates.iterate(owner)){
    const base=JSON.parse(c.base),short=JSON.parse(c.data);
    if (base.revision!==c.revision || !base.from || base.from<now-retention || !base.until ||
        base.until>now+300000 || base.ts>now+300000 ||
        base.state==='partial' || !validShort(short,base)) continue;
    const id=c.session+c.turn,rank=shortRank(short),prev=winners.get(id);
    if (!prev || betterShort(rank,prev.rank)) winners.set(id,{short,rank,revision:c.originRevision??0});
  }
  return turns.map(r=>{
    const winner=winners.get(r.session+r.turn);
    return winner?{...r,short:winner.short,revision:winner.revision}:r;
  });
}

// The first reporter gets device credit. Rank token evidence and compatible
// quota windows separately, so an incomplete mirror cannot hide a real sample.
const quality=r=>r.confirmed ? 0 : r.observed===0 ? 1 : r.correction ? 2 : r.observed+2;
const precision=w=>w.parts ? w.parts.reduce((n,p)=>n+p.progress.length,0) : w.progress.length;
function bestCount(a,b){
  return quality(a)-quality(b) || b.tokens-a.tokens ||
    Number(b.lifetime!=null)-Number(a.lifetime!=null) || a.ts-b.ts || a.id.localeCompare(b.id);
}
function bestWindow(a,b){
  const x=a.window,y=b.window;
  if (!!x!==!!y) return x?-1:1;
  if (!x) return Number(!!b.from)-Number(!!a.from) || (b.until||0)-(a.until||0) || a.id.localeCompare(b.id);
  return Number(a.state!=='done')-Number(b.state!=='done') ||
    Number(x.source==='log')-Number(y.source==='log') || quality(a)-quality(b) ||
    Number(!!x.average)-Number(!!y.average) || y.end-x.end ||
    precision(y)-precision(x) || a.id.localeCompare(b.id);
}

function sameEnd(a,b){
  return a.ts===b.ts && (a.until??a.ts)===(b.until??b.ts);
}
function writer(db,owner,now){
  const where=' WHERE owner=? AND session=? AND turn=?';
  const original=db.prepare('SELECT h.tokens,h.ts,h.lifetime,h.observed,o.device,w.started AS "from",w.updated AS until,w.window FROM history h JOIN origins o USING(owner,session,turn) LEFT JOIN weekly w ON w.owner=h.owner AND w.session=h.session AND w.turn=h.turn AND w.tokens=h.tokens WHERE h.owner=? AND h.session=? AND h.turn=?');
  const versions=db.prepare('SELECT device,version,data FROM reports'+where);
  const insert=db.prepare('INSERT OR IGNORE INTO history VALUES(?,?,?,?,?,?,?)');
  const save=db.prepare('INSERT OR REPLACE INTO reports VALUES(?,?,?,?,?,?)');
  const update=db.prepare('UPDATE history SET ts=?,tokens=?,lifetime=?,observed=?'+where);
  const week=db.prepare('INSERT OR REPLACE INTO weekly VALUES(?,?,?,?,?,?,?,?)');
  const origin=db.prepare('INSERT INTO origins VALUES(?,?,?,?,0) ON CONFLICT(owner,session,turn) DO UPDATE SET shared=1 WHERE origins.device<>excluded.device');
  return (device,r)=>{
    const k=[owner,r.session,r.turn];
    const e=r.evidence,version=e?2:1;
    const rows=versions.all(...k).map(v=>({...JSON.parse(v.data),device:v.device,version:v.version}));
    const put=(v,old)=>{
      v.id=key([v]);
      // Only transport fields belong in the replay ID. Keep same-end timing across corrections.
      if (old && v.version===2 && sameEnd(v,old)) {
        if (!v.from && (old.knownFrom || old.from)) v.knownFrom=old.knownFrom??old.from;
        if (old.segments && old.from===v.from && old.tokens===v.tokens) v.segments=old.segments;
      }
      save.run(...k,v.device,v.version,JSON.stringify(v));
      rows.push(v);
    };
    if (!rows.length){
      const prior=original.get(...k);
      if (prior) put({...prior,window:JSON.parse(prior.window),state:'done',version:0,revision:0});
      else insert.run(...k,r.ts,r.tokens,r.lifetime,r.observed);
    }
    origin.run(...k,device);
    const window=e?e.window:r.weekly;
    const candidate={device,version,tokens:r.tokens,lifetime:r.lifetime,observed:r.observed,ts:r.ts,
      from:r.from,until:r.until,window:window?.start>=now-retention?window:null,
      state:e?.state||'done',revision:e?.revision||0,confirmed:e?.confirmed,correction:e?.correction};
    const i=rows.findIndex(v=>v.device===device && v.version===version);
    const old=rows[i];
    if (old){
      if (candidate.revision<old.revision) return 'stale';
      // An end marker can reach the log before the final response. A proven
      // tail may repair only this installation's exact, earlier settlement.
      const repair=candidate.revision>old.revision && candidate.ts===old.ts &&
        candidate.correction?.base===old.tokens && candidate.correction.lastAt<=old.ts;
      if (old.observed===0 && candidate.observed!==0 && old.state==='done' && !repair) {
        return version===2 && (candidate.from??null)===(old.from??null) && sameEnd(candidate,old) &&
          candidate.state==='done' ? 'ignored':'stale';
      }
      if (candidate.revision===old.revision){
        // Unversioned clients may deliver a replay after an authoritative correction.
        candidate.id=key([candidate]);
        if (candidate.id===old.id) return 'duplicate';
        const better=bestCount(candidate,old)<0;
        const compatible=old.tokens===candidate.tokens;
        if (!compatible && !better) return 'stale';
        if (compatible){
          const bounds=bestWindow(candidate,old)<0?candidate:old;
          Object.assign(candidate,{from:bounds.from,until:bounds.until,window:bounds.window,
            state:bounds.state,ts:Math.min(old.ts,candidate.ts),lifetime:old.lifetime??candidate.lifetime});
          if (!better) Object.assign(candidate,{confirmed:old.confirmed,observed:old.observed,correction:old.correction});
        }
        delete candidate.id;
      }
      rows.splice(i,1);
    }
    put(candidate,old);
    const superseded=new Set(rows.filter(v=>v.correction).map(v=>v.correction.base));
    const best=rows.filter(v=>v.confirmed || v.observed!==0 || !superseded.has(v.tokens)).sort(bestCount)[0];
    const match=rows.filter(v=>v.tokens===best.tokens).sort(bestWindow)[0];
    update.run(best.ts,best.tokens,best.lifetime,best.observed,...k);
    week.run(...k,best.tokens,match.from??null,match.window?JSON.stringify(match.window):null,match.device,match.until||0);
    return 'accepted';
  };
}

// States increase from open to awaiting the HTTPS receipt, then settled.
// A later revision may open another interval with exactly the same token count.
const OPEN=0, AWAITING=1, SETTLED=2;
function lifecycle(db,owner,now){
  const get=db.prepare('SELECT revision,ts,started,phase FROM activity WHERE owner=? AND session=? AND turn=? AND device=?');
  const has=db.prepare(`SELECT max(h.ts,coalesce(w.updated,0)) ts,o.device FROM history h JOIN origins o USING(owner,session,turn)
    LEFT JOIN weekly w USING(owner,session,turn) WHERE h.owner=? AND h.session=? AND h.turn=?`);
  // Keep the accepted endpoint on a mirrored open run, so a later report can match its own start.
  const settleMirrors=db.prepare(`UPDATE activity SET phase=2,ts=CASE WHEN phase=0 THEN ? ELSE ts END
    WHERE owner=? AND session=? AND turn=? AND device<>? AND phase<2 AND ts<=?`);
  const put=db.prepare('INSERT OR REPLACE INTO activity VALUES(?,?,?,?,?,?,?,?)');
  const turn=' WHERE owner=? AND session=? AND turn=?',where=turn+' AND device=?';
  const covered=db.prepare(`SELECT 1 FROM reports${turn} AND version=2
    AND coalesce(json_extract(data,'$.from'),json_extract(data,'$.knownFrom'))<=?
    AND coalesce(json_extract(data,'$.until'),json_extract(data,'$.ts'))>=?`);
  const byEnd=db.prepare(`SELECT min(started) started FROM segments${where}
    AND kind<>'inferred' AND ts=? AND revision<=? HAVING count(*)=1`);
  // Retain a matched start without changing the client's original report or short eligibility.
  const rememberStart=db.prepare(`UPDATE reports SET data=json_set(data,'$.knownFrom',?)${where}
    AND version=2 AND json_extract(data,'$.from') IS NULL AND json_extract(data,'$.knownFrom') IS NULL
    AND max(json_extract(data,'$.ts'),coalesce(json_extract(data,'$.until'),0))=?
    AND json_extract(data,'$.revision')>=? RETURNING json_extract(data,'$.revision') revision`);
  const retain=db.prepare(`INSERT INTO segments VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT DO UPDATE SET ts=excluded.ts,revision=max(revision,excluded.revision),kind=excluded.kind
    WHERE kind='inferred' AND excluded.kind<>'inferred' AND excluded.ts BETWEEN seen AND ts`);
  const narrow=db.prepare(`UPDATE segments SET ts=?,revision=?,kind=?${where}
    AND started=? AND kind='inferred' AND revision<=? AND ? BETWEEN seen AND ts`);
  const bounded=db.prepare(`SELECT 1 FROM segments${where} AND started=? AND ts=? AND revision=? AND kind='unknown'`);
  const empty=db.prepare(`DELETE FROM segments${where} AND started=? AND kind='inferred'
    AND revision<=? AND ? BETWEEN seen AND ts`);
  // Old reports may omit the start. Retire only an unambiguous, matching weak signal.
  const dismiss=db.prepare(`DELETE FROM segments WHERE rowid=(SELECT min(rowid) FROM segments${where}
    AND kind='waiting' AND started>=? AND ts=? AND revision=? HAVING count(*)=1)`);
  // A verified log end can precede the hook's timeout boundary for the same run.
  const release=db.prepare(`DELETE FROM segments${turn} AND started>=? AND (device<>? OR revision<=?)
    AND (ts<=? OR (seen<=? AND (kind='inferred' OR (kind='unknown' AND device=? AND revision<?))))`);
  function applyReceipt([owner,session,turn,device],from,ts,revision) {
    release.run(owner,session,turn,from,device,revision,ts,ts,device,revision);
  }
  function lateStart(id,from,ts,revision) {
    if (!from || from>=ts) return false;
    const saved=rememberStart.get(from,...id,ts,revision);
    if (!saved) return false;
    applyReceipt(id,from,ts,saved.revision);
    return true;
  }
  // Pending intervals can be a filtered subset. Only a complete list proves a pause.
  const keepList=db.prepare(`INSERT INTO run_lists VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET
    revision=excluded.revision,ts=excluded.ts,started=excluded.started,parts=excluded.parts
    WHERE excluded.revision>revision OR (excluded.revision=revision AND excluded.ts>ts)`);
  const runs=db.prepare(`SELECT parts FROM run_lists${where} AND started=? AND ts<=? AND revision<=?`);
  const saveRuns=db.prepare(`UPDATE reports SET data=json_set(data,'$.segments',json(?))${where}
    AND version=2 AND json_extract(data,'$.revision')=? AND json_extract(data,'$.tokens')=?
    AND json_extract(data,'$.from')=? AND json_extract(data,'$.until')=?`);
  // A missing quota window must not turn a known pause into running time.
  function rememberRuns(id,r,prior,receipt,revision,ts) {
    if (receipt && (!prior || prior.phase===SETTLED || prior.revision>revision || prior.ts>ts)) return;
    const start=receipt?prior.started:r.started;
    if (!start || start>=ts || (receipt && !(r.from<start))) return;
    const previous=receipt?JSON.parse(runs.get(...id,start,ts,revision)?.parts??'null'):r.priorSegments;
    if (!previous?.length) return;
    const parts=[...previous,[start,ts]];
    if (validSegments(parts)) saveRuns.run(JSON.stringify(parts),...id,revision,r.tokens,parts[0][0],ts);
  }
  function record(device,r,decision){
    const receipt=!!decision;
    let ts=receipt?Math.max(r.ts,r.until||0):r.ts;
    const revision=receipt?r.evidence?.revision||0:r.revision||0;
    if (decision==='stale' || ts<now-retention || ts>now+300000) return;
    const k=[owner,r.session,r.turn];
    const id=[...k,device],prior=get.get(...id);
    const matching=prior && prior.started<ts && prior.revision<=revision &&
      (prior.ts===ts || (prior.phase===OPEN && prior.ts<=ts));
    let start=r.started??r.from??(matching ? prior.started:null);
    if (receipt && !start && decision!=='ignored') start=byEnd.get(...id,ts,revision)?.started;
    start??=ts;
    const missing=r.tokens===null && (r.state==='done' || r.missing);
    let phase=receipt?SETTLED:r.state==='active'?OPEN:r.tokens==null && !missing?SETTLED:AWAITING;
    // An older segment can finish after we have already observed the next start.
    const complete=!receipt && r.priorSegments && !r.priorIncomplete;
    if (complete) keepList.run(...id,revision,ts,start,JSON.stringify(r.priorSegments));
    if (decision==='accepted' || (complete && r.state!=='active' && r.tokens!=null))
      rememberRuns(id,r,prior,receipt,revision,ts);
    if (decision==='ignored') dismiss.run(...id,r.from??0,ts,revision);
    else if (receipt && (start<ts || r.from)) {
      if (!r.from) rememberStart.get(start,...id,ts,revision);
      applyReceipt(id,start,ts,revision);
    }
    if (decision==='ignored' && prior && (prior.started<start || prior.ts>ts ||
        (prior.phase===OPEN && prior.started!==start))) return;
    if (!receipt) {
      for (const [lo,hi] of r.priorSegments||[]) {
        if (lo>=now-retention && !covered.get(...k,lo,hi) && !lateStart(id,lo,hi,0))
          retain.run(...id,lo,hi,0,'waiting',lo);
      }
      if (phase===AWAITING && r.started) lateStart(id,r.started,ts,revision);
      if (phase===AWAITING) narrow.run(ts,revision,missing?'unknown':'waiting',...id,start,revision,ts);
      if (phase===SETTLED && r.started) empty.run(...id,start,revision,ts);
      if (prior && start<prior.started && ts<=prior.started) return;
      const old=has.get(...k);
      if (old?.ts>=ts && (!revision || (old.device!==device && (!prior || covered.get(...k,start,ts))))) {
        if (phase===OPEN) ts=old.ts;
        phase=SETTLED;
      }
    }
    if (prior){
      if (prior.revision>revision) return;
      if (prior.revision===revision){
        // A 2.1 hub marked a done/null signal as settled even without a report.
        const reopen=missing && prior.phase===SETTLED && ts===prior.ts && start===prior.started &&
          !covered.get(...k,start,ts);
        if (revision && phase<prior.phase && !reopen) return;
        if (!revision && ts<prior.ts) return;
        if (ts===prior.ts && phase<=prior.phase && !reopen) return;
      }
    }
    if (!receipt && prior && prior.phase!==SETTLED && prior.started<start && prior.ts<=start) {
      const open=prior.phase===OPEN;
      retain.run(...id,prior.started,open?start:prior.ts,prior.revision,open?'inferred':'waiting',prior.ts);
    }
    if (decision==='accepted') settleMirrors.run(ts,...k,device,ts);
    if (missing && phase===AWAITING && start<ts) retain.run(...id,start,ts,revision,'unknown',start);
    put.run(...id,revision,ts,start,phase);
  }
  function bound(device,r){
    if (!r || !only(r,['session','turn','started','ts','revision']) ||
        ![r.session,r.turn].every(v=>typeof v==='string' && hex.test(v)) ||
        !count(r.started) || !count(r.ts) || !count(r.revision) ||
        r.ts<r.started || r.started<now-retention || r.ts>now+300000) return 'invalid';
    const {started,ts,revision}=r,id=[owner,r.session,r.turn,device],prior=get.get(...id);
    if (bounded.get(...id,started,ts,revision)) return 'ok';
    if (narrow.run(ts,revision,'unknown',...id,started,revision,ts).changes) return 'ok';
    if (prior?.started!==started || prior.revision>revision || prior.ts>ts) return 'unmatched';
    if (prior.phase!==OPEN)
      return prior.phase===AWAITING && prior.ts===ts && prior.revision===revision?'ok':'unmatched';
    put.run(...id,revision,ts,started,AWAITING);
    retain.run(...id,started,ts,revision,'unknown',prior.ts);
    return 'ok';
  }
  function unknown(){
    return db.prepare("SELECT started AS 'from',ts,2 observed FROM segments WHERE owner=? AND kind='unknown'").all(owner);
  }
  function pending(){
    const rows=db.prepare('SELECT started,ts,phase FROM activity WHERE owner=? AND phase<2 '+
      'UNION ALL SELECT started,ts,1 FROM segments WHERE owner=? ORDER BY started').all(owner,owner);
    const intervals=[];
    for(const {started,ts,phase} of rows){
      const prev=intervals.at(-1);
      if (prev && prev[1]===null) break;
      if (prev && started<=prev[1]) prev[1]=phase?Math.max(prev[1],ts):null;
      else intervals.push([started,phase?ts:null]);
    }
    // Keep pathological queues bounded without silently releasing later intervals.
    if (intervals.length>4096) intervals.splice(4095,Infinity,[intervals[4095][0],null]);
    return intervals;
  }
  function visible(device,r){
    const saved=get.get(owner,r.session,r.turn,device);
    if (!saved) return true;
    if (saved.revision>(r.revision||0) || (r.state==='active' && saved.ts>r.ts && !r.revision)) return false;
    return r.state!=='active' || saved.phase===OPEN;
  }
  return {record,bound,unknown,pending,visible};
}
module.exports={validEvidence,validShortEntry,createLedger,writer,shortWriter,selectShorts,lifecycle};
