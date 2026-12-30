'use strict';
const {retention,count,key}=require('../plugins/ikunuse/src/meter.cjs');
const {validCorrection}=require('../plugins/ikunuse/src/sync.cjs');
const {validWindow}=require('../plugins/ikunuse/src/weekly.cjs');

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

function createLedger(db,now){
  // Keep the original columns intact for 1.x installations and in-place upgrades.
  db.exec('CREATE TABLE IF NOT EXISTS reports (owner TEXT,session TEXT,turn TEXT,device TEXT,version INTEGER,data TEXT,'+
    'PRIMARY KEY(owner,session,turn,device,version), FOREIGN KEY(owner,session,turn) REFERENCES history(owner,session,turn) ON DELETE CASCADE);'+
    'CREATE TABLE IF NOT EXISTS activity (owner TEXT,session TEXT,turn TEXT,device TEXT,revision INTEGER,ts INTEGER,started INTEGER,phase INTEGER,'+
    'PRIMARY KEY(owner,session,turn,device))');
  db.prepare('DELETE FROM activity WHERE ts<?').run(now-retention);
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
    const put=v=>{
      v.id=key([v]);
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
    if (i!==-1){
      const old=rows[i];
      if (candidate.revision<old.revision) return;
      // An end marker can reach the log before the final response. A proven
      // tail may repair only this installation's exact, earlier settlement.
      const repair=candidate.revision>old.revision && candidate.ts===old.ts &&
        candidate.correction?.base===old.tokens && candidate.correction.lastAt<=old.ts;
      if (old.observed===0 && candidate.observed!==0 && old.state==='done' && !repair) return;
      if (candidate.revision===old.revision){
        // Unversioned clients may deliver a replay after an authoritative correction.
        candidate.id=key([candidate]);
        if (candidate.id===old.id) return;
        const better=bestCount(candidate,old)<0;
        const compatible=old.tokens===candidate.tokens;
        if (!compatible && !better) return;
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
    put(candidate);
    const superseded=new Set(rows.filter(v=>v.correction).map(v=>v.correction.base));
    const best=rows.filter(v=>v.confirmed || v.observed!==0 || !superseded.has(v.tokens)).sort(bestCount)[0];
    const match=rows.filter(v=>v.tokens===best.tokens).sort(bestWindow)[0];
    update.run(best.ts,best.tokens,best.lifetime,best.observed,...k);
    week.run(...k,best.tokens,match.from??null,match.window?JSON.stringify(match.window):null,match.device,match.until||0);
    return true;
  };
}

// States increase from open to awaiting the HTTPS receipt, then settled.
// A later revision may open another interval with exactly the same token count.
const OPEN=0, AWAITING=1, SETTLED=2;
function lifecycle(db,owner,now){
  const get=db.prepare('SELECT revision,ts,started,phase FROM activity WHERE owner=? AND session=? AND turn=? AND device=?');
  const has=db.prepare('SELECT h.ts,o.device FROM history h JOIN origins o USING(owner,session,turn) WHERE h.owner=? AND h.session=? AND h.turn=?');
  const settleMirrors=db.prepare('UPDATE activity SET phase=2 WHERE owner=? AND session=? AND turn=? AND device<>? AND phase<2 AND ts<=?');
  const put=db.prepare('INSERT OR REPLACE INTO activity VALUES(?,?,?,?,?,?,?,?)');
  function record(device,r,receipt=false,changed=false){
    const ts=receipt?Math.max(r.ts,r.until||0):r.ts;
    const revision=receipt?r.evidence?.revision||0:r.revision||0;
    if (ts<now-retention || ts>now+300000) return;
    const k=[owner,r.session,r.turn];
    const prior=get.get(...k,device);
    let phase=receipt?SETTLED:r.state==='active'?OPEN:r.tokens==null?SETTLED:AWAITING;
    if (!receipt) {
      const old=has.get(...k);
      if (old?.ts>=ts && (!revision || (old.device!==device && !prior))) phase=SETTLED;
    }
    if (prior){
      if (prior.revision>revision) return;
      if (prior.revision===revision){
        if (revision && phase<prior.phase) return;
        if (!revision && ts<prior.ts) return;
        if (ts===prior.ts && phase<=prior.phase) return;
      }
    }
    if (receipt && changed) settleMirrors.run(...k,device,ts);
    const start=r.started??r.from??prior?.started??ts;
    put.run(...k,device,revision,ts,start,phase);
  }
  function pending(){
    const rows=db.prepare('SELECT started,ts,phase FROM activity WHERE owner=? AND phase<2 ORDER BY started').all(owner);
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
  return {record,pending,visible};
}
module.exports={validEvidence,createLedger,writer,lifecycle};
