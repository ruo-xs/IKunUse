'use strict';
const { statSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const { readAccount } = require('./account.cjs');
const { defaultDir, ownerKey, withDb, cutoff, history, issue, percent, retention } = require('./meter.cjs');
const { tasks, quota } = require('./tasks.cjs');
const { createLive } = require('./live.cjs');
const { progressReader,windowFor,allocate } = require('./weekly.cjs');
const { clientPath } = require('./sync.cjs');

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
  const rows=new Map();
  const details=withDb(dir,db=>{
    tasks(db,cutoff(dir));
    const data=db.prepare(`SELECT scope,session,turn,started,updated,state,tokens,used,capacity,
      CASE WHEN owner=startOwner THEN startLeft END AS opening,
      CASE WHEN owner=startOwner THEN startReset END AS startReset,
      sampled,endLeft AS closing,endReset FROM tasks WHERE owner=? AND updated>=?`).all(owner,cutoff(dir));
    // An in-flight request can finish between the attempts write and the task update.
    if (data.some(r=>r.state==='active') && db.prepare("SELECT 1 FROM sqlite_master WHERE name='attempts'").get()) {
      const newest=db.prepare('SELECT tokens,ts FROM attempts WHERE turn=? AND tokens IS NOT NULL ORDER BY ts DESC LIMIT 1');
      const sum=db.prepare('SELECT sum(tokens) AS n FROM attempts WHERE turn=?');
      for (const r of data) if (r.state==='active') {
        const last=newest.get(r.scope);
        if (last && last.ts>r.updated) {
          r.used=last.tokens;
          r.tokens=Math.max(r.tokens??0,sum.get(r.scope).n);
          r.updated=last.ts;
        }
      }
    }
    if (localOnly) {
      const attempts=progressReader(db);
      for (const r of data) if (r.sampled>=Date.now()-retention) r.weekly=windowFor(r,attempts);
    }
    return data;
  });
  const week=quota(account.limits);
  let current=week, at=checked;
  for (const r of details) {
    delete r.scope;
    if (r.opening!=null && r.sampled>at) {current={left:r.opening,reset:r.startReset};at=r.sampled;}
    if (r.closing!=null && r.updated>at) {current={left:r.closing,reset:r.endReset};at=r.updated;}
    if (r.state==='active' && Date.now()-r.updated>1800000) r.state='unfinished';
    r.ts=r.updated;
    rows.set(r.session+r.turn,r);
  }
  for (const h of history(dir,account,null,-1)) {
    const id=h.session+h.turn;
    const r=rows.get(id) || {session:h.session,turn:h.turn,state:'done'};
    if (['pending','active','unfinished'].includes(r.state)) {
      if (h.ts<=r.updated) continue;
      r.state='done';
    }
    if (r.tokens!==h.tokens) delete r.weekly;
    r.tokens=h.tokens;
    r.ts=Math.max(r.updated||0,h.ts);
    r.share=h.shares.find(s=>s.shareTokens===h.tokens)?.share || percent(h.tokens,h.lifetime);
    r.observed=h.observed;
    r.previous=h.shares.filter(s=>s.shareTokens!==h.tokens);
    rows.set(id,r);
  }
  for (const r of rows.values()) {
    if (r.state==='active') r.share=percent(r.tokens,account.lifetime);
    const end=r.state==='active' && at>=r.sampled ? current : {left:r.closing,reset:r.endReset};
    if (r.opening!=null && end?.left!=null && r.startReset && end.reset===r.startReset &&
        r.opening>=end.left && r.sampled<=r.startReset*1000 && (r.state==='active'?at:r.updated)<=r.startReset*1000)
      r.delta=Number((r.opening-end.left).toFixed(6));
  }
  const result={week:current,short:quota(account.limits,300),checked:at,rows:[...rows.values()].sort((a,b)=>b.ts-a.ts)};
  if (localOnly) {
    const settled=result.rows.filter(r=>['done','interrupted','partial'].includes(r.state) && r.ts>=Date.now()-retention);
    for (const r of settled) {
      r.from=r.started;
      if (r.observed==null || r.observed===2) r.weekly=null;
    }
    result.weekly=allocate(settled);
    for (const r of result.rows) {delete r.weekly;delete r.from;}
  }
  return result;
}

// The desktop owns this process. No local HTTP server or listening socket.
function serve() {
  const dir=defaultDir();
  let account,checked,busy=false,mtime,previous='',view,network;
  const publish=()=>{
    if (!view) return;
    const json=JSON.stringify(network?{...view,network}:view);
    if (json!==previous && !process.argv.includes('--relay')) { process.stdout.write(json+'\n');previous=json; }
  };
  const live=createLive(dir,value=>{network=value;publish();});
  function emit(value) {
    view=value;
    if (value.error) live.close();
    publish();
  }
  function tick(force=false) {
    if (!account) return;
    try {
      const path=join(dir,'meter.sqlite');
      const stamp=statSync(path,{throwIfNoEntry:false})?.mtimeMs;
      if (!force && stamp===mtime && !view?.rows.some(r=>r.state==='active' && Date.now()-r.updated>1800000)) return;
      emit(dashboard(dir,account,checked));
      mtime=stamp;
    } catch(e) { issue(dir,'desktop',e);emit({error:'暂时无法读取用量库',rows:[]});mtime=null; }
  }
  async function refresh() {
    if (busy) return;
    busy=true;
    try {
      const previousOwner=ownerKey(account);
      account=await refreshAccount(dir,readAccount,()=>{
        account=null;
        emit({error:'正在重试账户查询',rows:[]});
      });
      if (ownerKey(account)!==previousOwner) live.close();
      checked=Date.now();
      tick(true);
    }
    finally { busy=false; }
  }
  if (!process.argv.includes('--relay'))
    createInterface({input:process.stdin}).on('line',()=>refresh()).on('close',()=>process.exit(0));
  setInterval(tick,1000);
  setInterval(()=>{if (view) live.update(account,view);},2000);
  setInterval(refresh,60000);
  refresh();
}
if (require.main===module) serve();
module.exports={dashboard,refreshAccount};
