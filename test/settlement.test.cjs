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
