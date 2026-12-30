'use strict';
const { statSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const { readAccount } = require('./account.cjs');
const { quotaLayout, accountShares } = require('./report.cjs');
const { sessionNames,indexStamp } = require('./session-names.cjs');
const { defaultDir, ownerKey, withDb, cutoff, history, issue, percent, retention } = require('./meter.cjs');
const { tasks, quota, enrichTask, observeShort } = require('./tasks.cjs');
const { createLive } = require('./live.cjs');
const { progressReader,windowFor,allocate } = require('./weekly.cjs');
const { shortFor,allocateShort }=require('./short.cjs');
const { clientPath,pairing,shortPending,ignoredRows } = require('./sync.cjs');

function accountProblem(a) {
  if (a.mismatch) return ['CONFLICT','账户信息冲突'];
  if (ownerKey(a)) return null;
  if (a.error?.includes('超时')) return ['TIMEOUT','账户查询超时',true];
  if (a.error==='请使用 ChatGPT 账号登录 Codex') return ['NO_LOGIN','请登录 Codex'];
  if (a.error==='未找到 Codex CLI' || a.error==='Codex CLI 启动失败') return ['NO_CLI','CLI 不可用'];
  if (['账户连接中断','登录身份查询失败','备用身份查询失败','账户查询失败'].includes(a.error))
    return ['CONNECTION','账户查询失败',true];
  if (a.error) return ['IDENTITY','登录状态待确认'];
  return a.userId ? ['NO_WORKSPACE','缺少工作区 ID'] : ['NO_USER','缺少用户 ID'];
}

async function refreshAccount(dir,read=readAccount,onRetry=()=>{}) {
  for (let attempt=0; ; attempt++) {
    let a;
    try { a=await read(); } catch { a={error:'账户查询失败'}; }
    const problem=accountProblem(a);
    if (!problem) return a;
    issue(dir,'desktop-account',{code:problem[0]});
    if (attempt || !problem[2]) return a;
    onRetry();
  }
}

function dashboard(dir, account, checked=Date.now()) {
  const problem=accountProblem(account);
  if (problem) return {error:problem[1],rows:[]};
  const owner=ownerKey(account);
  const localOnly=!statSync(clientPath(dir),{throwIfNoEntry:false});
  const now=Date.now(), recent=now-retention, since=cutoff(dir);
  let short=quota(account.limits,300,now),shortAt=account.limitsAt??checked,cfg;
  if (!localOnly) {
    // A broken pairing is reported by the live client, never as a local allocation.
    try {cfg=pairing(dir,account);} catch {}
  }
  const rows=new Map();
  const details=withDb(dir,db=>{
    tasks(db,since);
    const data=db.prepare(`SELECT scope,session,turn,started,updated,state,tokens,used,capacity,
      CASE WHEN owner=startOwner THEN startLeft END AS opening,
      CASE WHEN owner=startOwner THEN startReset END AS startReset,
      sampled,endLeft AS closing,endReset,coalesce(m.revision,0) revision,m.data AS meta,
      s.revision shortRev,s.data shortData
      FROM tasks LEFT JOIN task_meta m USING(scope) LEFT JOIN task_short s USING(scope)
      WHERE owner=? AND updated>=?`).all(owner,since);
    // An in-flight request can finish between the attempts write and the task update.
    if (data.some(r=>r.state==='active') && db.prepare("SELECT 1 FROM sqlite_master WHERE name='attempts'").get()) {
      const newest=db.prepare('SELECT ts FROM attempts WHERE turn=? AND tokens IS NOT NULL ORDER BY ts DESC LIMIT 1');
      const sum=db.prepare('SELECT sum(tokens) AS n FROM attempts WHERE turn=?');
      for (const r of data) if (r.state==='active') {
        if (r.meta && JSON.parse(r.meta).parts?.at(-1)?.pending) continue;
        const last=newest.get(r.scope);
        if (last && last.ts>r.updated) {
          // Only track() has checked compaction, the current model and the response ID.
          r.tokens=Math.max(r.tokens??0,sum.get(r.scope).n);
          r.updated=last.ts;
        }
      }
    }
    const attempts=localOnly && progressReader(db);
    const ignored=cfg && ignoredRows(db,cfg);
    for (const r of data) {
      // The local worker needs the evidence. Keep the full segments out of its UI output.
      const stored={revision:r.revision,data:r.meta,
        short:r.shortData?{revision:r.shortRev,data:r.shortData}:null};
      delete r.meta;
      delete r.shortData;
      delete r.shortRev;
      const evidence=enrichTask(db,{...r,owner},stored);
      if (evidence.missing || (r.state==='done' && r.tokens==null)) {
        r.missing=true;
        r.tokens=null;
      }
      if (evidence.priorSegments) r.priorSegments=evidence.priorSegments;
      if (ignored?.has(r.session+r.turn)) r.baseIgnored=true;
      r.ended=evidence.ended;
      const opening=(evidence.parts?.[0]??evidence).shortSamples?.opening;
      const closing=evidence.shortSamples?.closing;
      if (opening) Object.assign(r,{shortOpening:opening.left,shortStartReset:opening.reset});
      if (closing) Object.assign(r,{shortClosing:closing.left,shortEndReset:closing.reset});
      for (const s of [evidence.shortSamples?.opening,closing]) {
        if (s?.at>shortAt && s.at<=now && (!s.reset || s.reset*1000>now)) {
          short={left:s.left,reset:s.reset};
          shortAt=s.at;
        }
      }
      if (evidence.shortRevision && r.started>=recent && r.updated>=recent && !r.missing && !r.baseIgnored) {
        if (localOnly) r.short=shortFor(evidence,attempts);
        else if (cfg && shortPending(db,cfg,evidence,ignored)) r.shortPending=true;
      }
      if (evidence.parts?.length) {
        r.segmentStarted=evidence.parts.at(-1).started;
        r.segmentCount=evidence.parts.length;
        if (evidence.parts.every(p=>p.started>0 && p.started<=p.updated))
          r.segments=evidence.parts.map(p=>[p.started,p.updated]);
        r.firstSegment=evidence.parts[0];
      }
      if (localOnly && r.sampled>=recent) r.weekly=windowFor(evidence,attempts);
    }
    return data;
  });
  const week=quota(account.limits);
  let current=week, at=account.limitsAt??checked;
  for (const r of details) {
    delete r.scope;
    if (r.opening!=null && r.sampled>at) {current={left:r.opening,reset:r.startReset};at=r.sampled;}
    if (r.closing!=null && r.ended>at) {current={left:r.closing,reset:r.endReset};at=r.ended;}
    // Display the full turn after comparing the most recent segment's actual sample.
    if (r.firstSegment) {
      const {opening,startReset,sampled}=r.firstSegment;
      Object.assign(r,{opening:opening??null,startReset,sampled});
      delete r.firstSegment;
    }
    if (r.state==='active' && now-r.updated>1800000) r.state='unfinished';
    r.ts=r.updated;
    rows.set(r.session+r.turn,r);
  }
  for (const h of history(dir,account,null,-1)) {
    const id=h.session+h.turn;
    const r=rows.get(id) || {session:h.session,turn:h.turn,state:'done'};
    if (r.missing || r.state==='pending') continue;
    if (['active','unfinished'].includes(r.state)) {
      if (h.ts<=r.updated) continue;
      r.state='done';
    }
    if (r.tokens!==h.tokens) {delete r.weekly;delete r.short;}
    if (h.observed===2 || r.tokens!==h.tokens || h.ts<recent || r.started>h.ts) delete r.shortPending;
    r.tokens=h.tokens;
    r.ts=Math.max(r.updated||0,h.ts);
    Object.assign(r,accountShares(h));
    r.observed=h.observed;
    rows.set(id,r);
  }
  for (const r of rows.values()) {
    if (r.state==='active') r.share=percent(r.tokens,account.lifetime);
    const end=r.state==='active' && at>=r.sampled ? current : {left:r.closing,reset:r.endReset};
    if (r.opening!=null && end?.left!=null && r.startReset && end.reset===r.startReset &&
        r.opening>=end.left && r.sampled<=r.startReset*1000 && (r.state==='active'?at:r.ended??r.updated)<=r.startReset*1000)
      r.delta=Number((r.opening-end.left).toFixed(6));
  }
  const result={quotaLayout:quotaLayout(account.plan),week:current,short,checked:Math.max(at,shortAt),
    rows:[...rows.values()].sort((a,b)=>b.ts-a.ts)};
  if (localOnly) {
    const turns=[],pending=[];
    for (const r of result.rows) {
      if (r.ts>=recent && !(r.state==='interrupted' && r.tokens==null && !r.missing)) {
        const open=['active','unfinished'].includes(r.state);
        const unresolved=open || r.state==='pending' || r.missing;
        const ts=open?Math.max(now,r.ts):r.ts;
        const eligible=!unresolved && r.observed!=null && r.observed!==2;
        const from=unresolved?r.segmentStarted??r.started:r.started;
        if (unresolved) {
          for (const [lo,hi] of r.segments?.slice(0,-1)||[]) {
            pending.push([lo,hi]);
            turns.push({from:lo,ts:hi,observed:2});
          }
          pending.push([from??r.ts,open?null:r.ts]);
        }
        turns.push({...r,ts,from,segments:unresolved?undefined:r.segments,
          weekly:eligible?r.weekly:null,short:eligible?r.short:null});
      }
      delete r.weekly;
      delete r.short;
    }
    result.weekly={...allocate(turns),pending};
    if (short || turns.some(r=>r.short)) result.fiveHour={...allocateShort(turns),pending};
  }
  return result;
}

// The desktop owns this process. No local HTTP server or listening socket.
function serve() {
  const dir=defaultDir();
  const relay=process.argv.includes('--relay');
  let account,lastOwner,checked,busy=false,mtime,previous='',view,network,names,nameRevision,accountGeneration=0;
  const publish=()=>{
    if (!view || relay) return;
    // Titles are only added to the local desktop pipe, never to live.update().
    const json=JSON.stringify({...view,accountGeneration,sessionNames:names,network:network||undefined});
    if (json!==previous) { process.stdout.write(json+'\n');previous=json; }
  };
  const live=createLive(dir,value=>{network=value;publish();});
  function clearAccount(temporary) {
    // Closing a live connection synchronously publishes its cleared network state.
    view=network=names=nameRevision=mtime=undefined;
    previous='';
    accountGeneration++;
    if (temporary) live.suspend();
    else live.close();
  }
  function emit(value,index) {
    if (value.error) clearAccount(!account?.mismatch);
    view=value;
    if (!relay) {
      const sessions=[...new Set(value.rows.map(r=>r.session))].sort();
      const revision=JSON.stringify([index,ownerKey(account),sessions]);
      if (revision!==nameRevision) {
        names=sessionNames(dir,value.rows);
        nameRevision=revision;
      }
    }
    publish();
  }
  function tick(force=false) {
    if (!account) return;
    try {
      const path=join(dir,'meter.sqlite');
      const index=relay?null:indexStamp(dir);
      const stamp=statSync(path,{throwIfNoEntry:false})?.mtimeMs+':'+index;
      if (!force && stamp===mtime && !view?.rows.some(r=>r.state==='active' && Date.now()-r.updated>1800000)) return;
      // Retry a temporarily unreadable index even if its timestamp did not change.
      if (force) nameRevision=undefined;
      emit(dashboard(dir,account,checked),index);
      mtime=stamp;
    } catch(e) { issue(dir,'desktop',e);emit({error:'暂时无法读取用量库',rows:[]});mtime=null; }
  }
  async function refresh() {
    if (busy) return;
    busy=true;
    try {
      account=await refreshAccount(dir,readAccount,()=>{
        account=null;
        emit({error:'正在重试账户查询',rows:[]});
      });
      const owner=ownerKey(account);
      if (!accountProblem(account) && (owner!==lastOwner || view?.error)) {
        clearAccount(owner===lastOwner);
        lastOwner=owner;
      }
      checked=Date.now();
      if (!accountProblem(account) && quota(account.limits,300,checked)) {
        try {observeShort(dir,account);} catch(e) {issue(dir,'short-sample',e);}
      }
      tick(true);
    }
    finally { busy=false; }
  }
  if (!relay)
    createInterface({input:process.stdin}).on('line',()=>refresh()).on('close',()=>process.exit(0));
  setInterval(tick,1000);
  setInterval(()=>{if (view) live.update(account,view);},2000);
  setInterval(refresh,60000);
  refresh();
}
if (require.main===module) serve();
module.exports={dashboard,refreshAccount};
