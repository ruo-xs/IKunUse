'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {handle}=require('../plugins/ikunuse/src/hook.cjs');
const {attempts,history,withDb,ownerKey,key,turnKey}=require('../plugins/ikunuse/src/meter.cjs');
const {sample,enrichTask,tasks}=require('../plugins/ikunuse/src/tasks.cjs');
const {recover}=require('../plugins/ikunuse/src/recover.cjs');
const {features}=require('../plugins/ikunuse/src/features.cjs');

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ikunuse-settlement-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=path.join(root,'ikunuse');
  const event={session_id:'client',turn_id:'turn',transcript_path:path.join(root,'sessions','client.jsonl')};
  const base=Date.now()-1200000;
  let at=0;
  t.mock.method(Date,'now',()=>base+at);
  const tick=n=>at=n;
  const account={userId:'owner',accountId:'workspace',lifetime:1025000};
  const snapshot=(left,lifetime=account.lifetime)=>({...account,lifetime,limits:{
    secondary:{windowDurationMins:10080,usedPercent:100-left,resetsAt:Math.floor(base/1000)+86400}
  }});
  fs.mkdirSync(path.dirname(event.transcript_path));
  const log=(type,payload,offset=at)=>fs.appendFileSync(event.transcript_path,JSON.stringify({
    type,payload,timestamp:new Date(base+offset).toISOString()
  })+'\n');
  log('session_meta',{id:'client',creator_user_id:account.userId,creator_account_id:account.accountId});
  const send=(hook_event_name,extra={},read=async()=>snapshot(76),launch)=>handle({...event,hook_event_name,...extra},dir,read,launch);
  const start=async(left=80)=>{
    log('event_msg',{type:'task_started',turn_id:'turn'});
    await send('UserPromptSubmit');
    await sample(dir,turnKey(event),async()=>snapshot(left));
  };
  const request=(response_id,n,cumulative,offset=at)=>log('token_usage_record',{
    thread_id:'client',turn_id:'turn',response_id,usage:{total_tokens:n},
    turn_token_usage:cumulative==null ? undefined : {total_tokens:cumulative}
  },offset);
  const post=async(response_id,n,cumulative)=>{
    request(response_id,n,cumulative);
    await send('PostModelRequest',{response_id,status:'completed',token_usage:{total_tokens:n}});
  };
  const end=(offset=at)=>log('event_msg',{type:'task_complete',turn_id:'turn'},offset);
  const saved=()=>history(dir,account)[0];
  const row=()=>withDb(dir,db=>{
    const r=db.prepare('SELECT *,startLeft AS opening,endLeft AS closing FROM tasks WHERE scope=?').get(turnKey(event));
    enrichTask(db,r);
    return r;
  });
  return {dir,event,account,snapshot,log,send,tick,base,start,request,post,end,saved,row};
}

test('末次没有轮次累计时补齐稳定响应尾部，不重复计入重放',async t=>{
  const f=fixture(t);
  await f.start();
  f.tick(1000);await f.post('a',5000,5000);
  f.tick(2000);await f.post('b',5000);
  f.request('a',5000,5000,1000);
  f.tick(3000);f.end();await f.send('Stop');
  assert.equal(f.saved().tokens,10000);
  assert.equal(f.saved().observed,1);
  assert.equal(f.saved().shares[0].share,'0.97561%');
  assert.deepEqual(f.row().correction,{base:5000,added:5000,requests:1,lastAt:f.base+2000,closedAt:f.base+3000});
  assert.equal((await recover(f.dir,f.account)).errors,0);
  assert.equal(f.saved().tokens,10000);
});

test('旧库 tasks-v3 未变文件常规补采纠正一次，保留原始分母、比例、任务和快照',async t=>{
  const f=fixture(t);
  f.tick(1000);f.request('a',5000,5000);
  f.tick(2000);f.request('b',5000);
  f.tick(3000);f.end();
  history(f.dir,f.account,{event:f.event,meter:{tokens:5000}});
  withDb(f.dir,db=>{
    tasks(db);
    const owner=ownerKey(f.account),reset=f.snapshot(80).limits.secondary.resetsAt;
    db.prepare("INSERT INTO tasks VALUES(?,?,?,?,?,?,'done',5000,NULL,NULL,?,80,?,?,76,?)")
      .run(turnKey(f.event),key(['client']),key(['turn']),owner,f.base,Date.now(),owner,reset,f.base,reset);
  });
  features(f.dir,(db,scope,installation)=>{
    const file=f.event.transcript_path, stat=fs.statSync(file);
    db.prepare('INSERT INTO imports VALUES(?,?,?,90)').run(key(['tasks-v3',installation,ownerKey(f.account),file]),stat.size,stat.mtimeMs);
  });
  f.tick(60000);
  const first=await recover(f.dir,f.account);
  assert.equal(first.scanned,1);
  assert.equal(first.history,1);
  assert.equal(f.saved().tokens,10000);
  assert.equal(f.saved().lifetime,1025000);
  assert.equal(f.saved().ts,f.base+3000);
  assert.deepEqual(f.saved().shares.map(s=>s.share),['0.97561%','0.487805%']);
  assert.equal(f.row().tokens,10000);
  assert.equal(f.row().closing,76);
  assert.equal(f.row().correction.base,5000);
  assert.equal((await recover(f.dir,f.account)).unchanged,1);
});

test('匿名、未完成和跨中断的尾部不能推翻已有宿主累计',async t=>{
  const f=fixture(t);
  f.tick(1000);f.request('a',5000,5000);
  history(f.dir,f.account,{event:f.event,meter:{tokens:5000}});
  f.tick(2000);f.request('b',5000);
  await recover(f.dir,f.account);
  assert.equal(f.saved().tokens,5000);
  f.tick(3000);f.log('event_msg',{type:'turn_aborted',turn_id:'turn'});
  f.tick(4000);f.request(null,5000);
  f.tick(5000);f.end();await recover(f.dir,f.account,{force:true});
  assert.equal(f.saved().tokens,5000);
});

test('主线程和代理的 Stop 与 Interrupt 不共用结算',async t=>{
  const f=fixture(t);
  await f.start();
  f.tick(1000);await f.post('a',10000,10000);
  f.tick(2000);f.end();await f.send('Stop');
  const first=f.saved();
  const child=path.join(path.dirname(f.event.transcript_path),'child.jsonl');
  fs.writeFileSync(child,[
    {type:'session_meta',payload:{id:'child',creator_user_id:f.account.userId,creator_account_id:f.account.accountId}},
    {type:'token_usage_record',payload:{thread_id:'child',turn_id:'turn',turn_token_usage:{total_tokens:30000}}}
  ].map(r=>JSON.stringify(r)).join('\n'));
  for(const hook of ['Stop','Interrupt']) await f.send(hook,{thread_id:'child',agent_id:'agent',transcript_path:child});
  assert.deepEqual(f.saved(),first);
  assert.equal(f.row().tokens,10000);
});

test('首个 Stop 先进入但后返回，补采已标 done，仍以首个真实快照结算',async t=>{
  const f=fixture(t);
  await f.start();
  f.tick(1000);await f.post('a',10000,10000);
  f.tick(2000);f.end();
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const first=f.send('Stop',{},async()=>{entered.resolve();await release.promise;return f.snapshot(76)});
  await entered.promise;
  assert.equal((await recover(f.dir,f.account)).errors,0);
  f.tick(2500);await f.send('Stop',{},async()=>f.snapshot(69,1040000));
  f.tick(3000);release.resolve();await first;
  assert.equal(f.saved().lifetime,1025000);
  assert.equal(f.row().closing,76);
  assert.equal(f.row().source,'live');
  assert.equal(f.row().confirmed,true);
});

test('旧快照早于最后一条请求时不能替代终值，迟到重放也不能补填当时分母',async t=>{
  const f=fixture(t);
  await f.start();
  f.tick(1000);f.log('event_msg',{type:'token_count',turn_id:'turn',rate_limits:f.snapshot(80).limits});
  f.tick(2000);await f.post('a',10000,10000);
  f.tick(3000);f.end();await f.send('Stop',{},async()=>({...f.account,lifetime:null}));
  assert.equal(f.row().closing,null);
  f.tick(303000);await f.send('Stop',{},async()=>f.snapshot(71,1040000));
  assert.equal(f.saved().lifetime,null);
  assert.equal(f.row().closing,null);
  assert.equal((await recover(f.dir,f.account)).errors,0);
  assert.equal(f.row().closing,null);
});

test('额度使用实际接口采样时间，后续账户查询完成不会改变时序',async t=>{
  const f=fixture(t);
  await f.send('UserPromptSubmit');
  f.tick(2000);
  await sample(f.dir,turnKey(f.event),async()=>({...f.snapshot(80),limitsAt:f.base+1000,queryStarted:f.base+100}));
  f.tick(3000);await f.post('a',10000,10000);
  f.tick(5000);f.end();
  await f.send('Stop',{},async()=>{f.tick(9000);return {...f.snapshot(76),limitsAt:f.base+6000,queryStarted:f.base+5100}});
  const row=f.row();
  assert.equal(row.sampled,f.base+1000);
  assert.equal(row.ended,f.base+6000);
  assert.equal(row.openFrom,f.base+100);
  assert.equal(row.closeFrom,f.base+5100);
});

test('登录快照返回前 attempts 已计数，拒绝晚采；补齐迟到用量递增任务版本',async t=>{
  const f=fixture(t);
  await f.send('UserPromptSubmit');
  f.tick(1000);
  const post={...f.event,hook_event_name:'PostModelRequest',response_id:'first',status:'completed'};
  attempts(post,f.dir);
  f.tick(1500);
  await sample(f.dir,turnKey(f.event),async()=>f.snapshot(78));
  const before=f.row();
  assert.equal(before.sampled,null);
  f.tick(2000);attempts({...post,token_usage:{total_tokens:10}},f.dir);
  assert.ok(f.row().revision>before.revision);
});

test('中断恢复每段独立采样和计算增量，保存每次历史占比',async t=>{
  const f=fixture(t);
  await f.start();
  f.tick(240000);await f.post('a',5000,5000);
  f.tick(300000);await f.send('Interrupt',{},async()=>f.snapshot(79,1005000));
  const revision=f.row().revision;
  f.tick(600000);await f.start(76);
  assert.ok(f.row().revision>revision);
  f.tick(840000);await f.post('b',5000,10000);
  f.tick(900000);f.end();await f.send('Stop',{},async()=>f.snapshot(75,1040000));
  const row=f.row();
  assert.equal(row.started,f.base);
  assert.equal(row.tokens,10000);
  assert.equal(f.saved().shares.length,2);
  assert.deepEqual(row.parts.map(r=>[r.sampled-f.base,r.ended-f.base,r.opening,r.closing,r.tokens]),
    [[0,300000,80,79,5000],[600000,900000,76,75,5000]]);
});

for(const n of [5000,10000])test('2.2 续跑 Stop 只有旧前缀和旧尝试，补齐真实末段才结算 '+n,async t=>{
  const f=fixture(t);
  await f.start();
  f.tick(1000);await f.post('a',5000,5000);
  f.tick(2000);await f.send('Interrupt',{},async()=>f.snapshot(79,1005000));
  const first=f.saved();
  f.tick(4000);await f.start(76);
  const view=()=>require('../plugins/ikunuse/src/dashboard.cjs').dashboard(f.dir,f.account);
  assert.deepEqual(view().rows[0].priorSegments,[[f.base,f.base+2000]]);
  f.tick(6000);f.end();await f.send('Stop');
  function unknown(){
    assert.equal(f.row().tokens,null);
    assert.equal(f.row().missing,true);
    assert.equal(view().rows[0].tokens,null);
    assert.deepEqual(view().weekly.pending,[[f.base,f.base+2000],[f.base+4000,f.base+6000]]);
    assert.deepEqual(f.saved(),first);
  }
  unknown();
  await recover(f.dir,f.account);
  unknown();
  f.tick(8000);f.request('b',n-5000,n,5000);
  assert.equal((await recover(f.dir,f.account)).errors,0);
  assert.equal(f.row().missing,undefined);
  assert.equal(f.row().tokens,n);
  assert.equal(f.row().updated,f.base+6000);
  assert.equal(f.saved().ts,f.base+6000);
  assert.equal(f.saved().lifetime,1025000);
  assert.deepEqual(view().weekly.pending,[]);
});

test('2.2 已有进度的续跑缺终值，补采先于 Stop 也要清除旧任务数',async t=>{
  const f=fixture(t);
  await f.start();
  f.tick(1000);await f.post('old',5000,5000);
  f.tick(2000);await f.send('Interrupt');
  f.tick(3000);await f.start();
  f.tick(5000);f.end();
  await recover(f.dir,f.account);
  assert.equal(f.row().tokens,null);
  assert.equal(f.row().missing,true);
  await f.send('Stop');
  assert.equal(f.row().tokens,null);
  assert.equal(f.saved().tokens,5000);
});

test('2.2 新请求缺少用量不能把上一段累计当成本次真实同值',async t=>{
  const f=fixture(t);
  await f.start();
  f.tick(1000);await f.post('old',5000,5000);
  f.tick(2000);await f.send('Interrupt');
  f.tick(3000);await f.start();
  f.tick(4000);f.request('unknown',null,null);
  f.tick(5000);f.end();await f.send('Stop');
  assert.equal(f.row().tokens,null);
  assert.equal(f.row().missing,true);
  assert.equal(f.saved().observed,0);
  assert.equal(f.saved().ts,f.base+2000);
});

for(const live of [false,true])test('2.2 仅凭日志补采续跑段无请求，首段钩子 '+live,async t=>{
  const f=fixture(t),event=type=>f.log('event_msg',{type,turn_id:'turn'});
  if (live) await f.start();
  else event('task_started');
  f.tick(1000);f.request('first',10000,10000);
  f.tick(2000);event('turn_aborted');
  if (live) await f.send('Interrupt');
  f.tick(3000);event('task_started');
  f.tick(4000);f.end();
  for(let i=0;i<2;i++){
    assert.equal((await recover(f.dir,f.account,{force:true})).errors,0);
    const view=require('../plugins/ikunuse/src/dashboard.cjs').dashboard(f.dir,f.account);
    assert.equal(view.rows[0].tokens,null);
    assert.equal(view.rows[0].missing,true);
    assert.deepEqual(view.weekly.pending,[[f.base,f.base+2000],[f.base+3000,f.base+4000]]);
    if (live) assert.equal(f.saved().ts,f.base+2000);
  }
});

test('2.2 中断核验超时后重新启动，用本段终点和分母，前段仅保留待核验边界',async t=>{
  const f=fixture(t);
  await f.start();f.tick(1000);await f.post('a',10000,10000);
  f.tick(2000);f.log('event_msg',{type:'turn_aborted',turn_id:'turn'});
  await f.send('Interrupt',{},async()=>({error:'timeout'}));
  assert.equal(f.row().state,'pending');
  f.tick(3000);await f.start();
  assert.equal(f.row().state,'active');
  assert.equal(f.row().tokens,null);
  assert.ok(!f.row().priorSegments);
  assert.ok(f.row().parts[0].boundRevision);
  f.tick(4000);await f.post('b',15000,25000);
  f.tick(5000);f.end();await f.send('Stop');
  assert.equal(f.saved().ts,f.base+5000);
  assert.equal(f.saved().tokens,25000);
  assert.equal(f.saved().lifetime,f.account.lifetime);
});

for (const first of ['cold','active','interrupted','hook','pending']) test('2.2 补采多段离线续跑，前次状态 '+first,async t=>{
  const f=fixture(t),event=type=>f.log('event_msg',{type,turn_id:'turn'});
  if (first==='hook' || first==='pending') await f.start();
  else event('task_started');
  f.tick(1000);f.request('a',10000,10000);
  if (first==='active') await recover(f.dir,f.account);
  f.tick(2000);event('turn_aborted');
  if (first==='interrupted') await recover(f.dir,f.account);
  if (first==='hook') await f.send('Interrupt');
  if (first==='pending') await f.send('Interrupt',{},async()=>({error:'timeout'}));
  f.tick(3000);event('task_started');
  const check=async continued=>{
    const result=await recover(f.dir,f.account,{force:true});
    assert.equal(result.errors,0);
    const view=require('../plugins/ikunuse/src/dashboard.cjs').dashboard(f.dir,f.account);
    const [task]=JSON.parse(require('../plugins/ikunuse/src/live.cjs').frame('owner',{id:'A'},view)).tasks;
    const spans=[[f.base,f.base+2000]];
    if(continued) spans.push([f.base+3000,f.base+5000]);
    const started=f.base+(continued?6000:3000);
    assert.deepEqual(view.weekly.pending,[...spans,[started,null]]);
    assert.equal(task.started,started);
    assert.equal(task.state,'active');
    if(first==='pending'){
      if(!continued) assert.equal(task.tokens,null);
      spans.shift();
    }
    assert.deepEqual(task.priorSegments??[],spans);
  };
  if(['cold','hook','pending'].includes(first)) await check(false);
  f.tick(4000);f.request('b',10000,20000);
  f.tick(5000);event('turn_aborted');
  f.tick(6000);event('task_started');
  await check(true);
  await check(true);
  f.tick(7000);f.end();
  if (first!=='pending') {
    await recover(f.dir,f.account);
    assert.equal(f.row().missing,true);
    assert.equal(f.row().tokens,null);
  }
});

for (const tail of [null,0,5000]) test('2.2 续跑时只收到 Stop，须使用新段证据与终点 '+tail,async t=>{
  const f=fixture(t),event=type=>f.log('event_msg',{type,turn_id:'turn'});
  await f.start();f.tick(1000);f.request('first',10000,10000);
  f.tick(2000);event('turn_aborted');
  await f.send('Interrupt',{},async()=>f.snapshot(79,1005000));
  f.tick(3000);event('task_started');
  if(tail!=null){f.tick(4000);f.request('next',tail,10000+tail);}
  f.tick(5000);f.end();await f.send('Stop');
  assert.equal(f.row().tokens,tail===null?null:10000+tail);
  assert.equal(f.saved().ts,f.base+(tail===null?2000:5000));
  assert.equal(f.saved().lifetime,tail===null?1005000:f.account.lifetime);
});

for (const sample of ['none','request','post','recover']) test('2.2 缺样中断与空中断分开 '+sample,async t=>{
  const f=fixture(t);
  if(sample==='recover') f.log('event_msg',{type:'task_started',turn_id:'turn'});
  else await f.start();
  f.tick(1000);
  if(sample==='post') await f.send('PostModelRequest',{response_id:'response',status:'completed'});
  if(sample==='request'||sample==='recover') f.request('response',null,null);
  f.tick(2000);f.log('event_msg',{type:'turn_aborted',turn_id:'turn'});
  if(sample==='recover') await recover(f.dir,f.account);
  else await f.send('Interrupt');
  const view=require('../plugins/ikunuse/src/dashboard.cjs').dashboard(f.dir,f.account);
  const [task]=JSON.parse(require('../plugins/ikunuse/src/live.cjs').frame('owner',{id:'A'},view)).tasks;
  assert.equal(f.saved(),undefined);
  assert.deepEqual(view.weekly.pending,sample==='none'?[]:[[f.base,f.base+2000]]);
  assert.equal(task.missing,sample==='none'?undefined:true);
});

test('2.2 中断钩子丢失、续跑启动钩子晚到，按日志分段',async t=>{
  const f=fixture(t),event=type=>f.log('event_msg',{type,turn_id:'turn'});
  event('task_started');
  f.tick(1000);f.request('a',10000,10000);
  f.tick(2000);event('turn_aborted');
  f.tick(3000);event('task_started');
  f.tick(3010);await f.send('UserPromptSubmit');
  f.tick(5000);f.end();await f.send('Stop');
  const view=require('../plugins/ikunuse/src/dashboard.cjs').dashboard(f.dir,f.account);
  assert.equal(f.saved(),undefined);
  assert.equal(view.rows[0].missing,true);
  assert.deepEqual(view.weekly.pending,[[f.base,f.base+2000],[f.base+3000,f.base+5000]]);
});

test('2.2 漏中断钩子时补采保留同账户真实首段余额',async t=>{
  const f=fixture(t);
  await f.start(80);f.tick(1000);await f.post('first',5000,5000);
  const prior=f.row();
  f.tick(2000);f.log('event_msg',{type:'turn_aborted',turn_id:'turn'});
  f.tick(3000);f.log('event_msg',{type:'task_started',turn_id:'turn'});
  await recover(f.dir,f.account);
  const [part]=f.row().parts;
  for (const name of ['opening','sampled','startReset','openFrom']) assert.equal(part[name],prior[name]);
});

for(const conflict of [true,false]) test('2.2 续跑前段未经核验时，旧响应或空响应不暴露用量，冲突 '+conflict,async t=>{
  const f=fixture(t);
  await f.start();f.tick(1000);await f.post('first',5000,5000);
  f.tick(2000);f.log('event_msg',{type:'turn_aborted',turn_id:'turn'});
  await f.send('Interrupt',{},async()=>conflict?{...f.account,userId:'other'}:{error:'timeout'});
  f.tick(3000);f.log('event_msg',{type:'task_started',turn_id:'turn'});
  await recover(f.dir,f.account);
  const check=()=>{
    assert.equal(f.row().tokens,null);
    assert.equal(Boolean(f.row().parts[0].boundRevision),!conflict);
    const view=require('../plugins/ikunuse/src/dashboard.cjs').dashboard(f.dir,f.account);
    const [task]=JSON.parse(require('../plugins/ikunuse/src/live.cjs').frame('owner',{id:'A'},view)).tasks;
    assert.equal(task.tokens,null);
    assert.equal(task.priorSegments,undefined);
  };
  check();
  f.tick(4000);await f.send('PostModelRequest',{status:'completed',response_id:'first',token_usage:{total_tokens:5000}});
  check();
  f.tick(5000);await f.send('PostModelRequest',{status:'completed',response_id:'second'});
  check();
  f.tick(6000);await f.post('third',2000,7000);
  assert.equal(f.row().tokens,7000);
});

test('2.2 终点没有任何用量时，待核验补齐不能回填今天的账户分母',async t=>{
  const f=fixture(t);
  await f.start();
  f.tick(5000);f.end();await f.send('Stop',{},async()=>({error:'timeout'}));
  f.tick(7000);await f.send('Stop');
  assert.equal(f.row().tokens,null);
  assert.equal(f.row().updated,f.base+5000);
  assert.equal(f.saved(),undefined);
  f.tick(9000);f.request('x',2000,2000,4000);
  await f.send('Stop');
  assert.equal(f.saved().tokens,2000);
  assert.equal(f.saved().ts,f.base+5000);
  assert.equal(f.saved().lifetime,null);
});

test('迟写在原结束前完成的新请求重新匹配当时分母和周快照',async t=>{
  const f=fixture(t);
  await f.start();
  f.tick(1000);await f.post('a',5000,5000);
  f.tick(3000);f.end();await f.send('Stop');
  f.tick(8000);f.request('b',5000,10000,2000);
  assert.equal((await recover(f.dir,f.account)).errors,0);
  assert.equal(f.saved().tokens,10000);
  assert.equal(f.saved().lifetime,1025000);
  assert.equal(f.saved().shares.length,2);
  assert.equal(f.row().tokens,10000);
  assert.equal(f.row().closing,76);
});

test('已核验的尾部请求先到达，补采不能将完整用量降回旧日志的前缀',async t=>{
  const f=fixture(t);
  await f.start();
  f.tick(1000);await f.post('a',5000,5000);
  f.tick(2000);await f.send('PostModelRequest',{response_id:'b',status:'completed',token_usage:{total_tokens:5000}});
  f.tick(3000);f.end();await f.send('Stop');
  assert.equal(f.saved().tokens,10000);
  await recover(f.dir,f.account);
  assert.equal(f.saved().tokens,10000);
  assert.equal(f.saved().lifetime,1025000);
  assert.equal(f.row().tokens,10000);
});

test('同一轮旧版只有历史记录时重放结束钩子不会补填分母',async t=>{
  const f=fixture(t);
  f.tick(1000);f.request('a',5000,5000);
  f.tick(2000);f.end();
  history(f.dir,{...f.account,lifetime:null},{event:f.event,meter:{tokens:5000}});
  f.tick(300000);await f.send('Stop');
  assert.equal(f.saved().lifetime,null);
  assert.equal(f.row().closing,null);
});

test('提交时采样失败可在首个模型请求前重试，只有 Pre 时也能核验用户',async t=>{
  const f=fixture(t);
  const launches=[];
  const pre=()=>f.send('PreModelRequest',{},undefined,(dir,scope,id)=>launches.push(id));
  await pre();
  await sample(f.dir,turnKey(f.event),async()=>({error:'timeout'}),launches[0]);
  f.tick(100);await pre();
  assert.equal(launches.length,2);
  await sample(f.dir,turnKey(f.event),async()=>f.snapshot(79),launches[1]);
  assert.equal(f.row().opening,79);
  assert.equal(f.row().owner,ownerKey(f.account));
});

test('中断查询尚在返回途中时已续跑，旧空终态不能覆盖运行进度',async t=>{
  const f=fixture(t);
  await f.start();
  f.tick(1000);
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const interrupted=f.send('Interrupt',{},async()=>{entered.resolve();await release.promise;return f.snapshot(80)});
  await entered.promise;
  f.tick(2000);await f.send('PreModelRequest');
  f.tick(3000);await f.post('next',5000,5000);
  f.tick(3500);release.resolve();await interrupted;
  assert.equal(f.row().state,'active');
  assert.equal(f.row().tokens,5000);
  f.tick(4000);f.end();await f.send('Stop');
  assert.equal(f.saved().tokens,5000);
});

test('同毫秒先到的日志额度不能充当后一条请求的轮末值',async t=>{
  const f=fixture(t);
  await f.start();
  f.tick(1000);
  f.log('event_msg',{type:'token_count',turn_id:'turn',rate_limits:f.snapshot(80).limits});
  await f.post('a',5000,5000);
  f.tick(2000);f.end();await f.send('Stop',{},async()=>f.account);
  assert.equal(f.row().closing,null);
});

test('迟写请求发生在累计采样之后，即使早于入库也不可借用早到分母',async t=>{
  const f=fixture(t);
  await f.start();
  f.tick(1000);await f.post('a',5000,5000);
  f.tick(3000);f.end();
  await f.send('Stop',{},async()=>({...f.snapshot(76),lifetimeAt:f.base+1500}));
  f.request('b',5000,10000,2000);
  await recover(f.dir,f.account,{force:true});
  assert.equal(f.saved().tokens,10000);
  assert.equal(f.saved().lifetime,null);
  assert.equal(f.saved().shares[0].shareTokens,5000);
});


for (const [lifetime,share] of [[null,null],[2000000,'0.5%'],[1000000,'1%']])
test('同轮续跑累计未变时历史占比只按当前轮末分母显示 '+lifetime,async t=>{
  const f=fixture(t);
  await f.start();
  f.tick(1000);await f.post('a',10000,10000);
  f.tick(2000);await f.send('Interrupt',{},async()=>f.snapshot(79,1000000));
  f.tick(3000);await f.start();
  f.tick(4000);await f.post('b',0,10000);
  f.tick(5000);f.end();
  await f.send('Stop',{},async()=>f.snapshot(75,lifetime));
  const h=f.saved();
  assert.equal(h.lifetime,lifetime);
  const {historyShare}=require('../plugins/ikunuse/src/report.cjs');
  const previous=share==='1%'?[]:['原轮末占账户累计 1%（按 10,000 token）'];
  assert.equal(historyShare(h),[...(share?['占账户累计 '+share]:[]),...previous].join(' · '));
  const row=require('../plugins/ikunuse/src/dashboard.cjs').dashboard(f.dir,f.account).rows[0];
  assert.equal(row.share,share);
  assert.deepEqual(row.previous.map(s=>[s.shareTokens,s.share]),previous.length?[[10000,'1%']]:[]);
});

test('中断后直接重放同值 Stop 保留真实终点与原始比例',async t=>{
  const f=fixture(t);
  await f.start();
  f.tick(1000);await f.post('a',5000,5000);
  f.tick(2000);await f.send('Interrupt',{},async()=>f.snapshot(79,1005000));
  f.tick(4000);await f.send('Stop',{},async()=>f.snapshot(76,1040000));
  const row=f.row();
  assert.equal(row.state,'done');
  assert.equal(row.closing,79);
  assert.equal(row.ended,f.base+2000);
  assert.equal(f.saved().lifetime,1005000);
});

test('完整补采先于首个真实 Stop，仍接收同轮的原始账户快照',async t=>{
  const f=fixture(t);
  await f.start();
  f.tick(1000);await f.post('a',10000,10000);
  f.tick(2000);f.end();
  await recover(f.dir,f.account);
  assert.equal(f.row().closing,null);
  f.tick(2500);await f.send('Stop');
  assert.equal(f.row().closing,76);
  assert.equal(f.saved().lifetime,1025000);
  f.tick(5000);await f.send('Stop',{},async()=>f.snapshot(70,1040000));
  assert.equal(f.row().closing,76);
  assert.equal(f.saved().lifetime,1025000);
});

test('首次身份查询超时，五分钟后只补核验，保留原结束时间与未知余额',async t=>{
  const f=fixture(t);
  await f.start();
  f.tick(1000);await f.post('a',10000,10000);
  f.tick(2000);f.end();
  await f.send('Stop',{},async()=>({error:'timeout'}));
  assert.equal(f.row().state,'pending');
  f.tick(302000);await f.send('Stop',{},async()=>f.snapshot(60,1040000));
  assert.equal(f.row().state,'done');
  assert.equal(f.row().updated,f.base+2000);
  assert.equal(f.saved().ts,f.base+2000);
  assert.equal(f.saved().lifetime,null);
  assert.equal(f.row().closing,null);
});
