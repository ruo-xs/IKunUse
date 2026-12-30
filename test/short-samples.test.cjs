'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {handle}=require('../plugins/ikunuse/src/hook.cjs');
const {history,turnKey,ownerKey,key,withDb}=require('../plugins/ikunuse/src/meter.cjs');
const {sample,quota,enrichTask,observeShort,tasks}=require('../plugins/ikunuse/src/tasks.cjs');
const {windowFor,progressReader}=require('../plugins/ikunuse/src/weekly.cjs');
const {shortFor}=require('../plugins/ikunuse/src/short.cjs');
const {addSample}=require('../plugins/ikunuse/src/short-samples.cjs');
const {dashboard}=require('../plugins/ikunuse/src/dashboard.cjs');
const {features}=require('../plugins/ikunuse/src/features.cjs');
const {recover}=require('../plugins/ikunuse/src/recover.cjs');

const base=1800000000000, reset=base/1000+3600;
const account={userId:'test-user',accountId:'test-workspace',lifetime:1040000};
const short=(left,at=reset)=>({window_minutes:300,used_percent:100-left,resets_at:at});
const week=left=>({windowDurationMins:10080,usedPercent:100-left,resetsAt:reset+86400});
const snapshot=(s,w)=>({...account,limits:{primary:s,secondary:w}});

function fixture(t,anonymous=false) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'ikunuse-short-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const dir=path.join(home,'ikunuse'), file=path.join(home,'sessions','thread.jsonl');
  const event={session_id:'thread',turn_id:'turn',transcript_path:file};
  const scope=turnKey(event);
  fs.mkdirSync(path.dirname(file));
  let time=0;
  t.mock.method(Date,'now',()=>base+time);
  const tick=n=>time=n;
  const log=(type,payload,at=time)=>{
    fs.appendFileSync(file,JSON.stringify({type,payload,timestamp:new Date(base+at).toISOString()})+'\n');
    fs.utimesSync(file,new Date(base+time),new Date(base+time));
  };
  const header=(a=account)=>log('session_meta',{id:'thread',creator_user_id:a.userId,creator_account_id:a.accountId});
  if (!anonymous) header();
  const message=(type,extra={},at)=>log('event_msg',{turn_id:'turn',type,...extra},at);
  const limit=(s,at,extra={})=>message('token_count',{rate_limits:{primary:s},...extra},at);
  const request=(id,n,total=n,at)=>log('token_usage_record',{thread_id:'thread',turn_id:'turn',response_id:id,
    usage:{total_tokens:n},turn_token_usage:{total_tokens:total}},at);
  const send=(hook_event_name,a=account,extra={},launch)=>
    handle({...event,hook_event_name,...extra},dir,typeof a==='function'?a:async()=>a,launch);
  const start=async a=>{
    message('task_started');
    let id;
    await send('UserPromptSubmit',account,{},(_,__,key)=>{id=key});
    assert.ok(id);
    await sample(dir,scope,async()=>a,id);
  };
  const post=async(id,n,total=n)=>{
    request(id,n,total);
    await send('PostModelRequest',account,{response_id:id,status:'completed',token_usage:{total_tokens:n}});
  };
  const observe=(s,from=time,at=time,a=account)=>observeShort(dir,{
    ...a,limits:{primary:s},queryStarted:base+from,limitsAt:base+at
  });
  const row=()=>withDb(dir,db=>enrichTask(db,db.prepare(
    'SELECT *,startLeft AS opening,endLeft AS closing FROM tasks WHERE scope=?').get(scope)));
  const underlying=()=>withDb(dir,db=>Object.fromEntries(['tasks','attempts','task_meta'].map(table=>
    [table,db.prepare('SELECT * FROM '+table).all()])));
  return {dir,file,scope,header,tick,log,message,limit,request,send,start,post,observe,row,underlying};
}

test('主次窗口按时长识别，保留零值，拒绝过期、非数值和重复冲突',()=>{
  const limits={primary:week(76),secondary:short(0)};
  assert.deepEqual(quota(limits,300,base),{left:0,reset});
  assert.deepEqual(quota(limits,10080,base),{left:76,reset:reset+86400});
  assert.deepEqual(quota({primary:short(52,null)},300,base),{left:52,reset:null});
  assert.equal(quota(limits,300,reset*1000),null);
  const first=short(52);
  for (const invalid of [short(-1),short(101),{...first,used_percent:'48'},{...first,usedPercent:14},
                         {...first,resets_at:'bad'},{...first,windowDurationMins:10080}])
    assert.equal(quota({primary:invalid},300,base),null);
  assert.deepEqual(quota({primary:first,secondary:first},300,base),{left:52,reset});
  for (const secondary of [short(51),short(52,reset+1)])
    assert.equal(quota({primary:first,secondary},300,base),null);
});

test('相同钩子输入下双额度与 30 次真实刷新均不改变基础版本、周窗口或历史分母',async t=>{
  async function run(enabled,refresh) {
    const f=fixture(t);
    await f.start(snapshot(enabled?short(60):null,week(80)));
    const before=f.underlying();
    if (refresh) {
      for (let i=1;i<=30;i++) {f.tick(i*1000);f.observe(short(60-i/10));}
      const r=f.row();
      assert.equal(r.shortSamples.samples.length,2);
      f.observe(short(57));
      assert.equal(f.row().shortRevision,r.shortRevision);
      assert.deepEqual(f.underlying(),before);
    }
    f.tick(35000);await f.post('a',10000);
    f.tick(40000);f.message('task_complete');
    await f.send('Stop',snapshot(enabled?short(52):null,week(75)));
    const r=f.row();
    if (enabled) {
      assert.equal(r.shortSamples.opening.left,60);
      assert.equal(r.shortSamples.closing.left,52);
    } else assert.equal(r.shortRevision,undefined);
    return {tables:f.underlying(),history:history(f.dir,account),
      weekly:withDb(f.dir,db=>windowFor(r,progressReader(db)))};
  }
  const reference=await run(false,false);
  assert.equal(reference.history[0].shares[0].share,'0.961538%');
  assert.equal(reference.weekly.closing,75);
  assert.deepEqual(await run(true,false),reference);
  assert.deepEqual(await run(true,true),reference);
});

test('只有短额度时每段独立采样，重复预请求、同量 Stop 及跨段查询不能改写边界',async t=>{
  const f=fixture(t);
  await f.start(snapshot(short(60)));
  f.tick(100);await sample(f.dir,f.scope,async()=>snapshot(short(59)));
  f.tick(1000);await f.post('a',100);
  f.tick(2000);f.message('turn_aborted');await f.send('Interrupt',snapshot(short(56)));
  f.tick(3000);await f.start(snapshot(short(53)));
  f.tick(4000);f.observe(short(51),2200);
  f.tick(5000);await f.post('b',200,300);
  f.tick(6000);f.message('task_complete');await f.send('Stop',snapshot(short(0)));
  const row=f.row();
  assert.equal(row.opening,null);
  assert.equal(row.closing,null);
  assert.deepEqual(row.parts.map(p=>[p.tokens,p.shortSamples.opening.left,p.shortSamples.closing.left]),
    [[100,60,56],[200,53,0]]);
  assert.equal(row.shortSamples.samples,undefined);
  f.tick(9000);f.observe(short(39));await f.send('Stop',{...snapshot(short(23)),lifetime:1500000});
  assert.deepEqual(f.row(),row);
  assert.equal(history(f.dir,account)[0].lifetime,account.lifetime);
});

test('跨重置日志可提供期间边界，最后响应之后的日志才可作真实轮末值',async t=>{
  const f=fixture(t);
  await f.start(snapshot(short(60)));
  f.tick(3598000);await f.post('a',100);
  f.limit(short(58),3599000);
  f.limit(short(99,reset+18000),3601000);
  f.tick(3602000);await f.post('b',300,400);
  f.limit(short(96,reset+18000),3603000);
  f.tick(3604000);f.message('task_complete');
  await f.send('Stop',snapshot(null,week(79)));
  const row=f.row();
  assert.equal(row.shortSamples.closing.source,'log');
  assert.equal(row.shortSamples.closing.left,96);
  assert.equal(row.closing,79);
  const value=withDb(f.dir,db=>shortFor(row,progressReader(db)));
  assert.deepEqual(value.runs[0].windows.map(w=>[w.opening,w.closing,w.tokens]),[[60,58,175],[99,96,75]]);
});

test('补采迟到日志只改短修订，不接收同毫秒在先的快照、异主日志或结算后的读数',async t=>{
  const f=fixture(t);
  await f.start(snapshot(short(60),week(80)));
  f.tick(1000);f.limit(short(58));await f.post('a',100);
  f.tick(2000);f.message('task_complete');
  await f.send('Stop',snapshot(null,week(79)));
  const original=f.row(),before=f.underlying(),saved=history(f.dir,account);
  assert.equal(original.shortSamples.closing,undefined);
  f.tick(3600001);
  f.limit(short(47),1500,{turn_id:'other'});
  f.limit(short(43),1600,{thread_id:'other'});
  f.limit(short(53),1700,{thread_id:'thread'});
  f.limit(short(20),2500);
  await recover(f.dir,{...account,accountId:'another'});
  assert.equal(f.row().shortRevision,original.shortRevision);
  assert.equal((await recover(f.dir,account)).errors,0);
  const row=f.row();
  assert.ok(row.shortRevision>original.shortRevision);
  assert.deepEqual(row.shortSamples.closing,{at:base+1700,reset,left:53,source:'log'});
  await recover(f.dir,account,{force:true});
  assert.deepEqual(f.row(),row);
  assert.deepEqual(f.underlying(),before);
  assert.deepEqual(history(f.dir,account),saved);
});

test('过期后的历史日志按原时刻补采，保留原始范围，不补造开端和分母，随任务清理',async t=>{
  const f=fixture(t);
  f.message('task_started');f.limit(short(60),500);
  f.request('a',100,100,1000);f.limit(short(58),1500);
  f.message('task_complete',{},2000);
  f.tick(6*3600000);
  assert.equal((await recover(f.dir,account)).history,1);
  const r=f.row();
  assert.equal(r.shortSamples.opening,undefined);
  assert.equal(r.shortSamples.samples[0].at,base+500);
  assert.equal(r.shortSamples.closing.at,base+1500);
  assert.equal(history(f.dir,account)[0].lifetime,null);
  assert.equal((await recover(f.dir,account)).unchanged,1);
  withDb(f.dir,db=>{
    tasks(db,base+3000);
    assert.equal(db.prepare('SELECT count(*) n FROM task_short').get().n,0);
  });
});

test('已由 2.0 缓存的原始日志只补短证据一次，不回填起点或改变基础修订',async t=>{
  const f=fixture(t);
  await f.start(snapshot(null,week(80)));
  f.tick(1000);await f.post('a',100);
  f.tick(2000);f.message('task_complete');await f.send('Stop',snapshot(null,week(78)));
  const before=f.underlying();
  f.limit(short(56),1500);
  withDb(f.dir,db=>{
    db.exec('DROP TABLE task_short');
    assert.equal(enrichTask(db,db.prepare('SELECT * FROM tasks').get()).shortSamples,undefined);
  });
  features(f.dir,(db,scope,installation)=>{
    const stat=fs.statSync(f.file);
    db.prepare('INSERT INTO imports VALUES(?,?,?,90)').run(
      key(['tasks-v4',installation,ownerKey(account),f.file]),stat.size,stat.mtimeMs);
  });
  assert.equal((await recover(f.dir,account)).scanned,1);
  assert.equal(f.row().shortSamples.closing.left,56);
  assert.equal(f.row().shortSamples.opening,undefined);
  assert.deepEqual(f.underlying(),before);
  assert.equal((await recover(f.dir,account)).unchanged,1);
});

test('匿名采样异主绑定、查询越界、迟到首采及无时间中途刷新均不生效',async t=>{
  const f=fixture(t,true);
  await f.start({...snapshot(short(73)),accountId:'another'});
  assert.equal(f.row().shortSamples,undefined);
  f.header();
  f.tick(100);await f.send('PreModelRequest');
  assert.equal(f.row().shortRevision,undefined);
  await sample(f.dir,f.scope,async()=>({...snapshot(short(67)),queryStarted:base-1,limitsAt:base+50}));
  f.tick(1000);await f.post('a',100);
  f.tick(1100);await sample(f.dir,f.scope,async()=>snapshot(short(64)));
  observeShort(f.dir,snapshot(short(65)));
  f.observe(short(52),1000,2000);
  f.observe(short(52),1100,1090);
  f.observe(short(52),1050,1090,{...account,accountId:'another'});
  f.observe(short(52),1050,1090,{...account,mismatch:true});
  assert.equal(f.row().shortSamples,undefined);
  f.tick(2000);f.message('task_complete');await f.send('Stop',snapshot(short(61)));
  assert.equal(f.row().shortSamples.opening,undefined);
  assert.equal(f.row().shortSamples.closing.left,61);
});

test('仍在运行的日志只追加短读数时，不改写任务或推进原修订',async t=>{
  const f=fixture(t);
  f.message('task_started');
  f.request('a',100,100,1000);
  f.tick(1500);await recover(f.dir,account);
  const before=f.underlying();
  f.tick(2000);f.limit(short(52));
  assert.equal((await recover(f.dir,account)).incomplete,1);
  assert.equal(f.row().shortSamples.samples[0].left,52);
  assert.equal(f.row().shortSamples.closing,undefined);
  assert.deepEqual(f.underlying(),before);
});

test('同轮补采按已封存的各段绑定迟到日志，暂停期的读数不参与',async t=>{
  const f=fixture(t);
  await f.start(snapshot(short(70)));
  f.tick(1000);await f.post('a',100);
  f.tick(2000);f.message('turn_aborted');await f.send('Interrupt');
  f.limit(short(64),1500);
  f.tick(3000);f.limit(short(59));
  f.tick(5000);await f.start(snapshot(short(58)));
  f.tick(6000);await f.post('b',100,200);
  f.tick(7000);f.message('task_complete');await f.send('Stop');
  f.limit(short(52),6500);
  const before=f.underlying();
  await recover(f.dir,account);
  assert.deepEqual(f.row().parts.map(p=>[p.shortSamples.opening.left,p.shortSamples.closing?.left,p.shortSamples.samples]),
    [[70,64,undefined],[58,52,undefined]]);
  assert.deepEqual(f.underlying(),before);
});

test('缩减每期中间读数仍保留回升冲突，重复查询不改短版本',async t=>{
  const f=fixture(t);
  await f.start(snapshot(short(80)));
  for (const [i,n] of [70,60,65,55].entries()) {f.tick((i+1)*1000);f.observe(short(n));}
  const r=f.row();
  assert.deepEqual(r.shortSamples.samples.map(p=>p.left),[70,55]);
  assert.ok(r.shortSamples.samples[0].conflict);
  f.observe(short(55));
  assert.equal(f.row().shortRevision,r.shortRevision);
  f.tick(5000);await f.post('a',100);
  f.tick(6000);f.message('task_complete');await f.send('Stop',snapshot(short(50)));
  assert.deepEqual(shortFor(f.row()).runs[0].windows,[]);
});

test('迟写的真实响应晚于已存终点，补采撤销旧终点，保留真实开端',async t=>{
  const f=fixture(t);
  await f.start(snapshot(short(60)));
  f.tick(1000);await f.post('a',100);
  f.tick(3000);f.message('task_complete');
  await f.send('Stop',{...snapshot(short(58)),queryStarted:base+1100,limitsAt:base+1500});
  const first=f.row();
  assert.equal(first.shortSamples.closing.at,base+1500);
  f.tick(5000);f.request('b',100,200,2000);
  await recover(f.dir,account);
  const row=f.row();
  assert.equal(row.tokens,200);
  assert.ok(row.shortRevision>first.shortRevision);
  assert.deepEqual(row.shortSamples.opening,first.shortSamples.opening);
  assert.equal(row.shortSamples.closing,undefined);
});

test('同一读取不重复入库，同一时刻互相矛盾的日志不能生成可信降幅',async t=>{
  const f=fixture(t);
  await f.start(snapshot(short(60)));
  const original=f.row();
  f.observe(short(60));
  assert.equal(f.row().shortRevision,original.shortRevision);
  f.tick(1000);await f.post('a',100);
  f.tick(1500);f.limit(short(58));f.limit(short(54));
  f.tick(2000);f.message('task_complete');await f.send('Stop');
  const row=f.row();
  assert.equal(row.shortSamples.closing,undefined);
  assert.deepEqual(shortFor(row).runs[0].windows,[]);
});

test('结算查询进行中拒绝缓存刷新，缺重置的真实起止可查但不分摊',async t=>{
  const f=fixture(t);
  await f.start(snapshot(short(60,null)));
  f.tick(1000);await f.post('a',100);
  f.tick(2000);f.message('task_complete');
  const first=f.row(),entered=Promise.withResolvers(),release=Promise.withResolvers();
  const stop=f.send('Stop',async()=>{entered.resolve();return release.promise});
  await entered.promise;
  f.tick(2200);f.observe(short(53));
  release.resolve(snapshot(short(0,null)));await stop;
  const row=f.row();
  assert.equal(row.shortRevision,first.shortRevision+1);
  assert.equal(row.shortSamples.samples,undefined);
  const view=dashboard(f.dir,account),r=view.rows[0];
  assert.deepEqual([r.shortOpening,r.shortClosing,r.shortStartReset,r.shortEndReset],[60,0,null,null]);
  assert.equal(view.fiveHour.shares[r.session+r.turn].unavailable,true);
  assert.doesNotMatch(JSON.stringify(view),/task_short|shortSamples|test-user|test-workspace/);
});

test('同响应重放不使已确认的最后一条日志失效',async t=>{
  const f=fixture(t);
  await f.start(snapshot(short(60)));
  f.tick(1000);await f.post('a',100);
  f.tick(1500);f.limit(short(58));
  f.request('a',100,100,1000);
  f.tick(2000);f.message('task_complete');await f.send('Stop');
  const row=f.row();
  assert.equal(row.shortSamples.closing?.left,58);
  await recover(f.dir,account);
  assert.equal(f.row().shortRevision,row.shortRevision);
});

test('日志与实时边界同毫秒时保留一致读数，冲突的周期不估算',async t=>{
  for (const endpoint of ['opening','closing','refresh','same']) {
    const f=fixture(t);
    await f.start(snapshot(short(60)));
    f.limit(short(endpoint==='opening'?45:60));
    f.tick(1000);await f.post('a',100);
    f.tick(2000);
    if (endpoint==='refresh') f.observe(short(55));
    f.limit(short(endpoint==='closing'?54:52));
    f.message('task_complete');await f.send('Stop',snapshot(short(52)));
    const r=f.row();
    assert.equal(shortFor(r).runs[0].windows.length,endpoint==='same'?1:0,endpoint);
    assert.equal(r.shortSamples.opening.left,60);
    assert.equal(r.shortSamples.closing.left,52);
  }
});

test('上一段的起始查询回调不能使用续跑段的令牌或覆盖新段起点',async t=>{
  const f=fixture(t);
  const ids=[];
  const launch=(_,__,id)=>ids.push(id);
  f.message('task_started');await f.send('UserPromptSubmit',account,{},launch);
  f.tick(100);await f.post('a',100);
  f.tick(500);f.message('turn_aborted');await f.send('Interrupt',snapshot(short(57)));
  f.tick(1000);f.message('task_started');await f.send('PreModelRequest',account,{},launch);
  assert.equal(ids.length,2);
  await sample(f.dir,f.scope,async()=>snapshot(short(60)),ids[0]);
  assert.equal(f.row().shortSamples,undefined);
  await sample(f.dir,f.scope,async()=>snapshot(short(50)),ids[1]);
  assert.equal(f.row().shortSamples.opening.left,50);
  assert.equal(f.row().parts[0].shortSamples.closing.left,57);
});

test('迟到日志与原日志终点同毫秒冲突，仅撤销当期估算，重复补采不改修订',async t=>{
  for (const end of [3000,2000]) {
    const f=fixture(t);
    await f.start(snapshot(short(95)));
    f.tick(1000);await f.post('a',100);
    f.tick(2000);f.limit(short(90));
    f.tick(end);f.message('task_complete');await f.send('Stop');
    const first=f.row(),before=f.underlying();
    assert.equal(shortFor(first).runs[0].windows.length,1);
    f.limit(short(80),2000);
    await recover(f.dir,account);
    const r=f.row();
    assert.deepEqual(shortFor(r).runs[0].windows,[],String(end));
    assert.equal(r.shortSamples.closing.left,90);
    assert.ok(r.shortRevision>first.shortRevision);
    await recover(f.dir,account,{force:true});
    assert.equal(f.row().shortRevision,r.shortRevision);
    assert.deepEqual(f.underlying(),before);
  }
});

test('乱序到达的余额回升可与已压缩中点比对，真实刷新和日志各自及相互补入均有效',async t=>{
  for (const source of ['live','log','live-log','log-live']) {
    const f=fixture(t);
    await f.start(snapshot(short(70)));
    f.tick(4500);
    for (const [at,left] of [[1000,60],[2000,50],[4000,40]]) {
      if (source.startsWith('log')) f.limit(short(left),at);
      else f.observe(short(left),at,at);
    }
    if (source.endsWith('log')) f.limit(short(55),3000);
    await f.post('a',100);
    if (source.endsWith('live')) f.observe(short(55),3000,3000);
    f.tick(5000);f.message('task_complete');await f.send('Stop',snapshot(short(35)));
    const r=f.row();
    assert.deepEqual(r.shortSamples.samples.map(s=>s.left),[60,40]);
    assert.ok(r.shortSamples.samples[0].conflict,source);
    assert.deepEqual(shortFor(r).runs[0].windows,[],source);
    assert.equal(r.shortSamples.checks,undefined);
    assert.doesNotMatch(JSON.stringify([shortFor(r),dashboard(f.dir,account)]),/"checks"/);
  }
});

test('日志首条与实时开端重合或略早，后续余额回升不能被起点裁剪抹掉',async t=>{
  for (const delay of [0,1000]) {
    const f=fixture(t);
    f.message('task_started');await f.send('UserPromptSubmit');
    f.limit(short(60));
    f.tick(delay);await sample(f.dir,f.scope,async()=>snapshot(short(60)));
    f.limit(short(50),20000);f.limit(short(54),30000);
    f.tick(35000);await f.post('a',100);
    f.tick(45000);f.message('task_complete');await f.send('Stop',snapshot(short(52)));
    assert.deepEqual(shortFor(f.row()).runs[0].windows,[],String(delay));
  }
});

test('同毫秒的两个重置时间只阻止相关周期，其他周期仍可估算',async t=>{
  const f=fixture(t);
  await f.start(snapshot(short(60)));
  f.tick(1000);f.observe(short(58));f.observe(short(58,reset+5));
  const next=reset+18000;
  f.tick(3601000);f.observe(short(99,next));
  f.tick(3602000);await f.post('a',10000);
  f.tick(3603000);f.message('task_complete');await f.send('Stop',snapshot(short(96,next)));
  const r=f.row();
  assert.deepEqual(shortFor(r).runs[0].windows.map(w=>w.reset),[next]);
  assert.deepEqual(r.shortSamples.conflicts,[reset,reset+5]);
});

test('中点校验只留不同余额的时间范围，超过 512 个余额保守标记该期冲突',()=>{
  const part={};
  const append=(i,left)=>addSample(part,{at:base+i,reset,left,source:'live'});
  for (let i=1;i<=600;i++) append(i,100);
  assert.deepEqual(part.checks,[[reset,100,base+2,base+599]]);
  for (let i=1;i<=513;i++) append(600+i,100-i/10);
  assert.equal(part.checks.length,512);
  assert.ok(part.samples[0].conflict);
  assert.deepEqual(part.conflicts,[reset]);
});

test('迟到请求与终点同毫秒时只承认响应之后的日志或真实实时终点',async t=>{
  for (const source of ['before','after','live']) {
    const f=fixture(t);
    await f.start(snapshot(short(60)));
    f.tick(5000);await f.post('a',100);
    f.tick(6000);f.limit(short(55));
    f.tick(10000);f.message('task_complete');
    await f.send('Stop',source==='live'?{...snapshot(short(55)),queryStarted:base+5100,limitsAt:base+6000}:account);
    assert.equal(shortFor(f.row()).runs[0].windows[0].closing,55);
    f.request('b',100,200,6000);
    if (source==='after') f.limit(short(52),6000);
    await recover(f.dir,account);
    const row=f.row();
    assert.equal(row.tokens,200);
    assert.equal(row.shortSamples.closing?.left,source==='before'?undefined:source==='after'?52:55,source);
    assert.equal(shortFor(row).runs[0].windows.length,source==='before'?0:1,source);
  }
});

test('完全早于实际运行段的旧额度不影响段内可信读数',async t=>{
  const f=fixture(t);
  await f.start(snapshot(short(100)));
  f.limit(short(70),-2000);f.limit(short(80),-1000);
  f.tick(5000);await f.post('a',100);
  f.tick(6000);f.limit(short(60));
  f.tick(10000);f.message('task_complete');await f.send('Stop');
  const row=f.row();
  assert.deepEqual(shortFor(row).runs[0].windows.map(w=>[w.opening,w.closing]),[[100,60]]);
  await recover(f.dir,account);
  assert.equal(f.row().shortRevision,row.shortRevision);
});

for (const replay of ['首段钩子','暂停期日志']) test('续跑后补发'+replay+'仍按原运行段计算',async t=>{
  const f=fixture(t);
  await f.start(snapshot(short(90)));
  f.tick(1000);
  if (replay==='首段钩子') f.request('a',100);
  else await f.post('a',100);
  f.tick(2000);f.message('turn_aborted');await f.send('Interrupt',snapshot(short(85)));
  f.tick(5000);await f.start(snapshot(short(80)));
  if (replay==='暂停期日志') {f.limit(short(70),3000);f.limit(short(75),4000);}
  f.tick(6000);await f.post('b',100,200);
  f.tick(9000);f.message('task_complete');await f.send('Stop',snapshot(short(75)));
  f.tick(11000);
  if (replay==='首段钩子')
    await f.send('PostModelRequest',account,{response_id:'a',status:'completed',token_usage:{total_tokens:100}});
  const check=()=>{
    const row=f.row();
    const data=withDb(f.dir,db=>shortFor(row,progressReader(db)));
    assert.deepEqual(data?.runs.map(r=>r.windows.map(w=>w.opening-w.closing)),[[5],[5]]);
  };
  check();
  await recover(f.dir,account,{force:true});
  check();
});

test('本机已有真实起止时，单独补齐响应用量即可校对晚到钩子',async t=>{
  const f=fixture(t);
  await f.start(snapshot(short(60)));
  f.tick(5000);
  f.log('token_usage_record',{thread_id:'thread',turn_id:'turn',response_id:'a',turn_token_usage:{total_tokens:100}});
  f.tick(10000);f.message('task_complete');await f.send('Stop',snapshot(short(55)));
  f.tick(20000);await f.send('PostModelRequest',account,{response_id:'a',status:'completed',token_usage:{total_tokens:100}});
  const get=()=>withDb(f.dir,db=>shortFor(f.row(),progressReader(db)));
  assert.equal(get(),null);
  f.tick(21000);f.request('a',100,100,5000);
  await recover(f.dir,account,{force:true});
  assert.equal(get()?.runs[0].windows[0].closing,55);
  const revision=f.row().shortRevision;
  await recover(f.dir,account,{force:true});
  assert.equal(f.row().shortRevision,revision);
});
