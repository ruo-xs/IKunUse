'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {once}=require('node:events');
const https=require('node:https');
const {randomUUID}=require('node:crypto');
const {initialize,server}=require('../scripts/hub.cjs');
const {key,withDb,history,turnKey,attempts}=require('../plugins/ikunuse/src/meter.cjs');
const {pair,config,sync}=require('../plugins/ikunuse/src/sync.cjs');
const {tasks}=require('../plugins/ikunuse/src/tasks.cjs');

const account={userId:'fixture',accountId:'audit',lifetime:1025000};
const a={id:randomUUID(),name:'A'}, b={id:randomUUID(),name:'B'};
const base=Date.now()-1200000,reset=Math.floor(base/1000)+86400;
const id=s=>key([s])+key(['turn']);
const row=(s,tokens=10000)=>({session:key([s]),turn:key(['turn']),ts:base+900000,tokens,lifetime:1025000,observed:0});
const span=(opening=80,closing=76)=>({start:base,end:base+900000,opening,closing,reset,progress:[]});
const modern=(s,rev=1)=>({...row(s),from:base,until:base+900000,
  evidence:{revision:rev,state:'done',confirmed:true,window:span()}});
const active=(s,revision=1)=>({session:key([s]),turn:key(['turn']),started:base,ts:base+100,state:'active',revision,tokens:12000});

async function setup(t){
  const dir=fs.mkdtempSync(join(tmpdir(),'ikunuse-v2-'));
  const file=initialize(dir,account,'127.0.0.1');
  const cfg=config(file);
  let app;
  async function open(){
    app=server(dir).app;
    app.listen(0,cfg.host);await once(app,'listening');cfg.port=app.address().port;
    fs.writeFileSync(file,JSON.stringify(cfg));
  }
  const close=()=>new Promise(resolve=>{app.closeAllConnections();app.close(resolve);});
  await open();
  t.after(async()=>{await close();fs.rmSync(dir,{force:true,recursive:true});});
  const post=(device,rows=[],signals=[])=>new Promise((resolve,reject)=>{
    const req=https.request({host:cfg.host,port:cfg.port,ca:cfg.ca,method:'POST',path:'/v1/sync',
      headers:{authorization:'Bearer '+cfg.token}},res=>{
      let s='';res.on('data',chunk=>s+=chunk);
      res.on('end',()=>res.statusCode===200?resolve(JSON.parse(s)):reject(Error(String(res.statusCode))));
    });
    req.on('error',reject);req.end(JSON.stringify({owner:cfg.owner,device,rows,signals,filter:'',query:true,evidenceVersion:2}));
  });
  return {dir,file,cfg,post,restart:async()=>{await close();await open();}};
}

test('旧库前缀和旧镜像都不能推翻有证据的修正，独立宿主终值仍优先',async t=>{
  const {dir,cfg,post,restart}=await setup(t);
  const old=row('prefix',5000),corrected=modern('prefix',2);
  corrected.observed=1;
  corrected.evidence.confirmed=false;
  corrected.evidence.correction={base:5000,added:5000,requests:1,lastAt:base+800000,closedAt:old.ts};
  withDb(join(dir,'hub'),db=>{
    db.exec('CREATE TABLE history(owner TEXT,session TEXT,turn TEXT,ts INTEGER,tokens INTEGER,lifetime INTEGER,observed INTEGER,PRIMARY KEY(owner,session,turn));CREATE TABLE origins(owner TEXT,session TEXT,turn TEXT,device TEXT,shared INTEGER,PRIMARY KEY(owner,session,turn))');
    db.prepare('INSERT INTO history VALUES(?,?,?,?,?,?,?)').run(cfg.owner,old.session,old.turn,old.ts,5000,old.lifetime,0);
    db.prepare('INSERT INTO origins VALUES(?,?,?,?,0)').run(cfg.owner,old.session,old.turn,a.id);
  });
  const chosen=await post(a,[corrected]);
  assert.equal(chosen.history[0].tokens,10000);
  assert.equal(chosen.weekly.shares[id('prefix')].units,4000000);
  await restart();
  const replay=await post(b,[old,{...old,evidence:{revision:0,confirmed:false,state:'done'}}]);
  assert.equal(replay.history[0].tokens,10000);
  assert.equal(replay.history.length,1);
  assert.equal(replay.history[0].device,a.id);
  const independent=await post(b,[{...old,tokens:9000}]);
  assert.equal(independent.history[0].tokens,9000);
  const down=await post(a,[{...old,evidence:{state:'done',confirmed:true,revision:3}}]);
  assert.equal(down.history[0].tokens,5000);
  await assert.rejects(post(a,[{...corrected,evidence:{...corrected.evidence,correction:{...corrected.evidence.correction,added:9}}}]),/400/);
});

test('完整窗口和镜像窗口的到达顺序不改变分摊，首报设备保持',async t=>{
  const {post}=await setup(t);
  for(const [i,name] of ['mirror-first','full-first'].entries()){
    const full=modern(name);
    const mirror={...row(name),from:base,until:full.until+1000,ts:full.ts+1000};
    const weak={...row(name),from:base,until:full.until-1000,observed:1,
      weekly:{...span(80,79),end:full.until-1000}};
    await post(a,i?[full]:[weak,mirror]);
    const out=await post(b,i?[weak,mirror]:[full]);
    const s=out.weekly.shares[id(name)];
    assert.ok(s);
    assert.equal(s.end,full.until);
    assert.equal(s.device,a.id);
    assert.equal(s.units,i?2000000:4000000);
    assert.equal(out.evidenceVersion,2);
    assert.equal(out.weeklyVersion,1);
  }
});

test('设备失联和服务重启不终结活动，过期帧与空中断不能回退新段',async t=>{
  const {post,restart}=await setup(t);
  await post(b,[],[active('slow')]);
  await restart();
  const first=await post(a,[modern('fast')]);
  assert.deepEqual(first.weekly.pending,[[base,null]]);
  const final=await post(b,[modern('slow',2)]);
  assert.deepEqual(final.weekly.pending,[]);
  const stale=await post(b,[],[active('slow')]);
  assert.deepEqual(stale.weekly.pending,[]);
  const resumed={...active('slow',3),ts:base+990000,started:base+980000};
  const empty={...resumed,state:'interrupted',tokens:null};
  await post(b,[],[resumed]);
  assert.deepEqual((await post(b,[],[{...empty,revision:2}])).weekly.pending,[[resumed.started,null]]);
  assert.deepEqual((await post(b,[],[{...empty,revision:4}])).weekly.pending,[]);
  assert.deepEqual((await post(b,[],[resumed])).weekly.pending,[]);
});

test('已入账但周快照缺失的任务退出 100 条显示页后仍已确认',async t=>{
  const {post}=await setup(t);
  const old={...row('old'),from:base,until:base+900000};
  await post(b,[old]);
  const rows=Array.from({length:100},(_,i)=>({...row('s'+i),ts:old.ts+i+1}));
  await post(a,rows);
  const out=await post(b,[],[{...active('old',0),state:'done',ts:old.ts,tokens:10000}]);
  assert.equal(out.history.length,100);
  assert.ok(!out.history.some(r=>r.session===old.session));
  assert.deepEqual(out.weekly.pending,[]);
});

function task(dir,s,tokens,opening,closing,begin,finish){
  const event={session_id:s,turn_id:'turn'};
  history(dir,account,{event,meter:{tokens}});
  withDb(dir,db=>{
    tasks(db);
    db.prepare('UPDATE history SET ts=? WHERE session=?').run(finish,key([s]));
    db.prepare("INSERT INTO tasks(scope,session,turn,owner,started,updated,state,tokens,startOwner,startLeft,startReset,sampled,endLeft,endReset) SELECT ?,session,turn,owner,?,?,'done',tokens,owner,?,?,?,?,? FROM history WHERE session=?")
      .run(turnKey(event),begin,finish,opening,reset,begin,closing,reset,key([s]));
  });
  return event;
}

test('迟到的响应进度单独触发补传，未来结束时间未被吞掉',async t=>{
  const {dir,file}=await setup(t);
  const local=join(dir,'dev');
  await pair(local,account,file);
  const event=task(local,'fast',10000,80,75,base,base+900000);
  task(local,'slow',30000,79,76,base+300000,base+600000);
  const query=()=>sync(local,account,{manual:true});
  const post=(i,n,at)=>{
    t.mock.method(Date,'now',()=>at);
    try{attempts({...event,hook_event_name:'PostModelRequest',status:'completed',response_id:'r'+i,
      token_usage:n===null?null:{total_tokens:n}},local);}finally{Date.now.mock.restore();}
  };
  post(1,2000,base+300000);post(2,null,base+600000);post(3,5000,base+900000);
  assert.equal((await query()).weekly.shares[id('fast')].units,2300000);
  assert.equal((await query()).accepted,0);
  post(2,3000,base+930000);
  const corrected=await query();
  assert.equal(corrected.accepted,1);
  assert.equal(corrected.weekly.shares[id('fast')].units,2272727);
  const now=Date.now();
  withDb(local,db=>db.prepare('UPDATE tasks SET updated=? WHERE session=?').run(now+360000,key(['fast'])));
  assert.equal((await query()).future,1);
  t.mock.method(Date,'now',()=>now+370000);
  assert.equal((await query()).accepted,1);
  assert.equal((await query()).accepted,0);
});

test('单端普通大估算不能覆盖独立的完整宿主终值，旧活动镜像不冻结同一轮',async t=>{
  const {post}=await setup(t);
  await post(b,[],[active('same',2)]);
  const original=modern('same',3);
  const first=await post(a,[original]);
  assert.deepEqual(first.weekly.pending,[]);
  const estimate={...original,tokens:20000,observed:1,
    evidence:{...original.evidence,confirmed:false,revision:4}};
  const out=await post(a,[estimate]);
  assert.equal(out.history[0].tokens,10000);
  assert.equal(out.history[0].observed,0);
  assert.deepEqual((await post(b,[],[active('same',2)])).weekly.pending,[]);
});

test('同轮中断的弱估算先到，完整周终点仍获胜，旧修订不能覆盖新终点',async t=>{
  const {post}=await setup(t);
  const old=modern('quality',1),good=modern('quality',2);
  old.observed=1;
  old.evidence={revision:1,confirmed:false,state:'interrupted',window:span(80,79)};
  await post(a,[old]);
  await post(b,[good]);
  const out=await post(b,[old]);
  assert.equal(out.weekly.shares[id('quality')].units,4000000);
  assert.equal(out.history[0].observed,0);
  assert.equal(out.history[0].device,a.id);
  assert.deepEqual(out.weekly.pending,[]);
});


for (const pause of [true,false]) test(pause?'双端真实中断再继续，暂停期间 B 的 3 点只归 B':'过早的日志额度不作终值，A 缺快照时不把全额转嫁给 B',async t=>{
  const {dir,file}=await setup(t);
  const {handle}=require('../plugins/ikunuse/src/hook.cjs');
  const {sample}=require('../plugins/ikunuse/src/tasks.cjs');
  let clock=base;
  t.mock.method(Date,'now',()=>clock);
  const at=minutes=>clock=base+minutes*60000;
  const snapshot=left=>left==null?account:{...account,limits:{secondary:{windowDurationMins:10080,usedPercent:100-left,resetsAt:reset}}};
  async function client(session_id){
    const folder=join(dir,session_id);
    await pair(folder,account,file);
    const event={session_id,turn_id:'turn',transcript_path:join(folder,'events.jsonl')};
    const log=(type,payload)=>fs.appendFileSync(event.transcript_path,JSON.stringify({type,payload,timestamp:new Date(clock).toISOString()})+'\n');
    const msg=(type,extra={})=>log('event_msg',{type,turn_id:'turn',...extra});
    log('session_meta',{id:session_id,creator_user_id:account.userId,creator_account_id:account.accountId});
    const send=(hook_event_name,extra={},left)=>handle({...event,hook_event_name,...extra},folder,async()=>snapshot(left));
    return {
      async start(left){
        msg('task_started');
        await send('UserPromptSubmit');
        await sample(folder,turnKey(event),async()=>snapshot(left));
      },
      stale:()=>msg('token_count',{rate_limits:snapshot(80).limits}),
      async post(n,total){
        const response_id='r'+total,usage={total_tokens:n};
        log('token_usage_record',{response_id,thread_id:session_id,turn_id:'turn',usage,turn_token_usage:{total_tokens:total}});
        await send('PostModelRequest',{response_id,token_usage:usage,status:'completed'});
      },
      async finish(left,interrupted=false){
        msg(interrupted?'turn_aborted':'task_complete');
        await send(interrupted?'Interrupt':'Stop',{},left);
      },
      query:()=>sync(folder,account,{manual:true})
    };
  }
  const A=await client('one'),B=await client('two');
  await A.start(80);
  if(pause){
    at(4);await A.post(5000,5000);at(5);await A.finish(79,true);await A.query();
    at(6);await B.start(79);at(8);await B.post(30000,30000);at(9);await B.finish(76);
    at(10);await A.start(76);at(14);await A.post(5000,10000);at(15);await A.finish(75);
  }else{
    at(2);A.stale();at(5);await B.start(80);at(8);await B.post(15000,15000);
    at(9);await A.post(10000,10000);at(10);await A.finish(null);
    at(14);await B.post(15000,30000);at(15);await B.finish(75);
  }
  const report=await B.query(),{shares,totals}=report.weekly;
  assert.equal(report.history.length,2);
  assert.equal(shares[id('two')].units,pause?3000000:0);
  assert.equal(totals[0].unassigned,pause?0:5000000);
  if (pause) {
    assert.equal(shares[id('one')].units,2000000);
    assert.deepEqual(shares[id('one')].segments,[[base,base+300000],[base+600000,base+900000]]);
  } else assert.equal(shares[id('one')],undefined);
});

test('仅收到 Stop 时沿用日志开始时间，缺少起点也能上传修正且不阻塞同批任务',async t=>{
  const {dir,file}=await setup(t);
  const folder=join(dir,'only-stop');
  await pair(folder,account,file);
  const {handle}=require('../plugins/ikunuse/src/hook.cjs');
  const log=(time,type,payload)=>JSON.stringify({type,payload,timestamp:new Date(base+time).toISOString()});
  for(const [session_id,started] of [['with-start',true],['without-start',false]]){
    const transcript_path=join(folder,session_id+'.jsonl');
    const turn_id='turn';
    const record={thread_id:session_id,turn_id,usage:{total_tokens:5000}};
    fs.writeFileSync(transcript_path,[
      log(0,'session_meta',{id:session_id,creator_user_id:account.userId,creator_account_id:account.accountId}),
      started?log(1,'event_msg',{type:'task_started',turn_id}):'',
      log(100,'token_usage_record',{...record,response_id:'first',turn_token_usage:record.usage}),
      log(200,'token_usage_record',{...record,response_id:'last'}),
      log(300,'event_msg',{type:'task_complete',turn_id})
    ].join('\n'));
    await handle({session_id,turn_id,transcript_path,hook_event_name:'Stop'},folder,async()=>account);
    const start=withDb(folder,db=>db.prepare('SELECT started FROM tasks WHERE session=?').get(key([session_id])).started);
    assert.equal(start,started?base+1:null);
  }
  const out=await sync(folder,account,{manual:true});
  assert.deepEqual(out.history.map(h=>h.tokens),[10000,10000]);
});


test('旧设备时钟偏快的低修订不能结束另一台设备的同轮新运行段',async t=>{
  const {post}=await setup(t);
  const newer=modern('stale',4);
  await post(b,[newer]);
  const start=base+910000;
  const running={...active('stale',8),started:start,ts:start+1};
  await post(a,[],[running]);
  const stale={...modern('stale',2),ts:base+970000,until:base+970000};
  const report=await post(b,[stale]);
  assert.deepEqual(report.weekly.pending,[[start,null]]);
});

for(const completed of [true,false]) test('补齐稳定前缀后同步修正并清理旧回执，首次结束标记'+(completed?'已到':'未到'),async t=>{
  const {dir,file}=await setup(t),local=join(dir,'ikunuse');
  const {handle}=require('../plugins/ikunuse/src/hook.cjs');
  const {recover}=require('../plugins/ikunuse/src/recover.cjs');
  await pair(local,account,file);
  const session_id='delay',turn_id='turn',transcript_path=join(dir,'sessions','delay.jsonl');
  fs.mkdirSync(join(dir,'sessions'));
  fs.writeFileSync(join(local,'storage.json'),JSON.stringify({retentionDays:1}));
  withDb(local,db=>{
    db.exec('CREATE TABLE receipts(target TEXT,session TEXT,turn TEXT,ts INTEGER,tokens INTEGER,lifetime INTEGER,observed INTEGER,PRIMARY KEY(target,session,turn))');
    db.prepare('INSERT INTO receipts VALUES(?,?,?,?,?,?,?)').run('v1','s','t',base-2*86400000,5000,1025000,0);
  });
  const log=(time,type,payload)=>fs.appendFileSync(transcript_path,JSON.stringify({type,payload,timestamp:new Date(base+time).toISOString()})+'\n');
  log(0,'session_meta',{id:session_id,creator_user_id:account.userId,creator_account_id:account.accountId});
  log(1,'event_msg',{type:'task_started',turn_id});
  const record={thread_id:session_id,turn_id,usage:{total_tokens:5000}};
  log(100,'token_usage_record',{...record,response_id:'first',turn_token_usage:record.usage});
  if (completed) log(300,'event_msg',{type:'task_complete',turn_id});
  await handle({session_id,turn_id,transcript_path,hook_event_name:'Stop'},local,async()=>account);
  const query=()=>sync(local,account,{manual:true});
  assert.equal((await query()).history[0].tokens,5000);
  log(200,'token_usage_record',{...record,response_id:'last'});
  if (!completed) log(300,'event_msg',{type:'task_complete',turn_id});
  await recover(local,account);
  assert.equal(history(local,account)[0].tokens,10000);
  assert.equal((await query()).history[0].tokens,10000);
  assert.equal((await query()).accepted,0);
  assert.equal(withDb(local,db=>db.prepare('SELECT count(*) n FROM receipts').get().n),0);
});

test('修正只替代本设备同一次结算，不覆盖独立完整终值或不同时间的账目',async t=>{
  const {post}=await setup(t);
  const first=modern('protected',1);
  first.tokens=5000;
  const correction=modern('protected',2);
  correction.observed=1;
  correction.evidence.confirmed=false;
  correction.evidence.correction={base:5000,added:5000,requests:1,lastAt:base+800000,closedAt:first.ts};
  await post(a,[first]);
  assert.equal((await post(a,[{...correction,ts:first.ts+200}])).history[0].tokens,5000);
  assert.equal((await post(b,[correction])).history[0].tokens,5000);
  assert.equal((await post(a,[{...correction,evidence:{...correction.evidence,revision:3}}])).history[0].tokens,10000);
  assert.equal((await post(b,[{...first,evidence:{...first.evidence,revision:4}}])).history[0].tokens,5000);
});
