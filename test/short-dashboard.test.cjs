'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync,writeFileSync}=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {track,sample,observeShort}=require('../plugins/ikunuse/src/tasks.cjs');
const {dashboard}=require('../plugins/ikunuse/src/dashboard.cjs');
const {turnKey,attempts,key}=require('../plugins/ikunuse/src/meter.cjs');
const {handle}=require('../plugins/ikunuse/src/hook.cjs');
const {snapshot}=require('../plugins/ikunuse/src/account.cjs');
const {accountText,report}=require('../plugins/ikunuse/src/report.cjs');
const {frame}=require('../plugins/ikunuse/src/live.cjs');

const start=1800000000000,reset=start/1000+3600;
const account={userId:'fixture',accountId:'workspace',lifetime:1040000};
const read=(left,week=null)=>({...account,queryStarted:Date.now(),limitsAt:Date.now(),limits:{
  primary:{windowDurationMins:300,usedPercent:100-left,resetsAt:reset},
  secondary:week===null?null:{window_minutes:10080,used_percent:100-week,resets_at:reset+86400}}});
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'ikunuse-short-view-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let now=start;
  t.mock.method(Date,'now',()=>now);
  const event=session=>({session_id:session,turn_id:'turn'});
  const begin=async(session,a)=>{
    const e=event(session);
    track(dir,{...e,hook_event_name:'UserPromptSubmit'},account);
    await sample(dir,turnKey(e),async()=>a);
  };
  const stop=(session,tokens,a)=>{
    const e=event(session);
    attempts({...e,hook_event_name:'PostModelRequest',response_id:session,token_usage:{total_tokens:tokens}},dir);
    track(dir,{...e,hook_event_name:'Stop'},{...account,tokens,observed:false,confirmed:true},a);
  };
  return {dir,begin,stop,advance:ms=>{now+=ms;},view:a=>dashboard(dir,a)};
}

test('套餐切换只改变本机显示，保留同一轮的双额度、占比和同步数据',async t=>{
  const f=fixture(t);
  await f.begin('A',read(60,80));
  f.advance(7000);
  f.stop('A',10000,read(52,76));
  const a=read(52,76);
  const {quotaLayout, ...original}=f.view(a);
  assert.equal(quotaLayout,'auto');
  assert.ok(original.fiveHour.shares[original.rows[0].session+original.rows[0].turn]);
  const send=view=>frame('owner',{id:'device'},view);
  for (const plan of ['pro','ProLite','pro_lite','PRO-LITE',' Pro Lite ']) {
    const login=snapshot({account:{...account,type:'chatgpt',planType:plan}},{rateLimits:a.limits});
    const user={...a,plan:login.plan};
    const view=f.view(user);
    assert.deepEqual(view,{...original,quotaLayout:'week'});
    assert.equal(send(view),send(original));
    assert.match(accountText(user),/周额度/);
    assert.doesNotMatch(accountText(user),/5小时/);
    assert.doesNotMatch(report({...account,tokens:100,limits:a.limits},{...user,limits:null}),/5小时/);
  }
  const plus=snapshot({account:{...account,type:'chatgpt'}},{rate_limits:{plan_type:'PLUS'}});
  assert.deepEqual(f.view({...a,plan:plus.plan}),{...original,quotaLayout:'dual'});
  assert.equal(f.view(plus).quotaLayout,'dual');
  assert.match(accountText(plus),/5小时额度 —.*周额度 —/);
  assert.match(accountText({...read(0,76),plan:'plus'}),/5小时额度已用 100%.*周额度已用 24%/);
  assert.deepEqual(f.view({...a,plan:'business'}),{...original,quotaLayout:'auto'});
});

test('仅 5 小时的账号显示当轮起止、耗尽与历史估算，下一周期不滥用旧额度',async t=>{
  const f=fixture(t);
  const stale=read(25);
  await f.begin('only',stale);
  assert.deepEqual(f.view(stale).fiveHour.pending,[[start,null]]);
  f.advance(7000);
  f.stop('only',10000,read(0));
  const view=f.view(stale), r=view.rows[0];
  assert.deepEqual(view.fiveHour.pending,[]);
  assert.equal(view.short.left,0);
  assert.equal(view.week,null);
  assert.deepEqual([r.shortOpening,r.shortClosing,r.shortStartReset,r.shortEndReset],[25,0,reset,reset]);
  assert.equal(r.share,'0.961538%');
  assert.equal(view.fiveHour.shares[r.session+r.turn].units,25000000);
  assert.equal(view.weekly.totals.length,0);
  f.advance(5*3600000);
  const later=f.view(account);
  assert.equal(later.short,null);
  assert.equal(later.fiveHour.shares[r.session+r.turn].units,25000000);
  assert.deepEqual(f.view({...account,accountId:'elsewhere'}).rows,[]);
  assert.ok(!JSON.stringify(view).includes('shortSamples'));
});

test('独立会话同一时刻结束只记两轮，短额度、周额度和账户累计分别有自己的分母',async t=>{
  const f=fixture(t);
  await f.begin('A',read(60,80));
  await f.begin('B',read(60,80));
  f.advance(120000);
  f.stop('B',30000,read(52,76));
  f.stop('A',10000,read(52,76));
  const view=f.view(read(52,76));
  assert.equal(view.rows.length,2);
  for (const [s,ratio,units] of [['A','0.961538%',1],['B','2.884615%',3]]) {
    const r=view.rows.find(r=>r.session===key([s]));
    assert.equal(r.share,ratio);
    assert.equal(view.weekly.shares[r.session+r.turn].units,units*1e6);
    assert.equal(view.fiveHour.shares[r.session+r.turn].units,2*units*1e6);
  }
});

test('5 小时重置前后来自桌面刷新的独立读数不污染同一周，查询结果不越过暂停段',async t=>{
  const f=fixture(t);
  const next=reset+18000;
  const after=left=>{
    const a=read(left,75);
    a.limits.primary.resetsAt=next;
    return a;
  };
  await f.begin('long',read(60,80));
  f.advance(1200000);
  observeShort(f.dir,read(58,78));
  f.advance(3000000);
  observeShort(f.dir,after(99));
  f.advance(600000);
  f.stop('long',10000,after(96));
  const view=f.view(after(96));
  const r=view.rows[0],id=r.session+r.turn;
  assert.deepEqual([r.shortOpening,r.shortClosing,r.shortStartReset,r.shortEndReset],[60,96,reset,next]);
  assert.equal(view.weekly.shares[id].units,5000000);
  assert.equal(view.fiveHour.shares[id].units,5000000);
  assert.equal(view.fiveHour.shares[id].partial,true);
  assert.deepEqual(view.fiveHour.shares[id].periods.map(p=>[p.reset,p.units]),[[reset,2000000],[next,3000000]]);
  assert.equal(r.share,'0.961538%');
});

test('周额度独享的账户不产生短份额，当前快照冲突或过期不显示短余额',async t=>{
  const f=fixture(t);
  const onlyWeek={...read(60,80),limits:{primary:read(60,80).limits.secondary}};
  await f.begin('week',onlyWeek);
  f.advance(10000);
  f.stop('week',10000,{...account,limitsAt:Date.now(),limits:{primary:read(60,78).limits.secondary}});
  const view=f.view(onlyWeek),id=view.rows[0].session+view.rows[0].turn;
  assert.equal(view.weekly.shares[id].units,2000000);
  assert.equal(view.short,null);
  assert.equal(view.fiveHour,undefined);
  assert.equal(view.rows[0].shortOpening,undefined);
  const conflict=read(60);
  conflict.limits.secondary=read(58).limits.primary;
  assert.equal(f.view(conflict).short,null);
  f.advance(3600000);
  assert.equal(f.view(read(50)).short,null);
});

test('晚到的 Post 仅在同段日志吻合请求标识和用量时采用真实完成时间',async t=>{
  for (const late of ['before-stop','after-stop','different-request','different-count']) {
    const f=fixture(t);
    const event={session_id:'late',turn_id:'turn',transcript_path:join(f.dir,'late.jsonl')};
    await f.begin('late',read(60));
    const line=(n,type,payload)=>JSON.stringify({timestamp:new Date(start+n).toISOString(),type,payload});
    writeFileSync(event.transcript_path,[
      line(0,'session_meta',{id:'late',creator_user_id:account.userId,creator_account_id:account.accountId}),
      line(0,'event_msg',{type:'task_started',turn_id:'turn'}),
      line(5000,'token_usage_record',{thread_id:'late',turn_id:'turn',response_id:'a',
        usage:{total_tokens:100},turn_token_usage:{total_tokens:100}}),
      line(6000,'event_msg',{type:'token_count',turn_id:'turn',rate_limits:read(55).limits}),
      line(10000,'event_msg',{type:'task_complete',turn_id:'turn'})
    ].join('\n'));
    const post=()=>handle({...event,hook_event_name:'PostModelRequest',status:'completed',
      response_id:late==='different-request'?'b':'a',token_usage:{total_tokens:late==='different-count'?99:100}},f.dir);
    f.advance(7000);
    if (late!=='after-stop') await post();
    f.advance(3000);
    await handle({...event,hook_event_name:'Stop'},f.dir,async()=>late==='after-stop'?read(55):account);
    if (late==='after-stop') { f.advance(10000);await post(); }
    const view=f.view(account),r=view.rows[0],s=view.fiveHour?.shares[r.session+r.turn];
    if (late.startsWith('different')) assert.ok(!s || s.unavailable,late);
    else assert.equal(s?.units,5000000,late);
    assert.ok(!JSON.stringify(view).includes('late.jsonl'));
  }
});

test('没有短读数的任务中断再继续，已知的暂停期不阻挡另一轮的短估算',async t=>{
  const f=fixture(t),event={session_id:'A',turn_id:'turn'};
  await f.begin('A',account);
  f.advance(10000);
  track(f.dir,{...event,hook_event_name:'Interrupt'},{...account,tokens:100,confirmed:true},account);
  f.advance(2000);await f.begin('B',read(62));
  f.advance(6000);f.stop('B',100,read(60));
  f.advance(2000);await f.begin('A',account);
  f.advance(10000);f.stop('A',200,account);
  const view=f.view(read(60));
  const a=view.rows.find(r=>r.session===key(['A'])),b=view.rows.find(r=>r.session===key(['B']));
  assert.deepEqual(a.segments,[[start,start+10000],[start+20000,start+30000]]);
  assert.equal(view.fiveHour.shares[b.session+b.turn].units,2000000);
});
