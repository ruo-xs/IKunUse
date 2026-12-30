'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {tmpdir}=require('node:os');
const {once}=require('node:events');
const {setTimeout:wait}=require('node:timers/promises');
const {frame,overview,createLive}=require('../plugins/ikunuse/src/live.cjs');
const {dashboard}=require('../plugins/ikunuse/src/dashboard.cjs');
const {tasks}=require('../plugins/ikunuse/src/tasks.cjs');
const {retention,withDb,history,ownerKey,key}=require('../plugins/ikunuse/src/meter.cjs');
const {pair,config,sync}=require('../plugins/ikunuse/src/sync.cjs');
const {initialize,server}=require('../scripts/hub.cjs');

const now=Date.now(), started=now-30000;
const account={lifetime:1040000};
const task={session:'S',turn:'T',started,ts:now,state:'active',tokens:12000,revision:4};
const peer=record=>[{id:'A',tasks:[record]}];
const saved={session:'S',turn:'T',ts:now,tokens:10000,lifetime:1025000,device:'A',revision:5};
const ledger={devices:[{id:'A'}],history:[saved],weeklyVersion:1,evidenceVersion:2,
  weekly:{shares:{ST:{start:started,end:now-500,tokens:10000,device:'A',revision:5}},pending:[]}};

test('实时帧按白名单发送本段起点及修订号，不上传本地证据',()=>{
  const seg=started+1000;
  const msg=JSON.parse(frame('owner',{id:'A'},{rows:[
    {...task,segmentStarted:seg,parts:[{id:'private'}],source:'log',correction:{base:5000}},
    {...task,turn:'other',revision:undefined,started:now-retention-1000},
    {...task,state:'pending',turn:'unverified'}
  ]}));
  assert.equal(msg.tasks.length,2);
  assert.deepEqual(msg.tasks[0],{session:'S',turn:'T',started:seg,ts:now,state:'active',tokens:12000,
    revision:4,used:null,capacity:null});
  assert.equal(msg.tasks[1].revision,0);
  assert.equal(msg.tasks[1].started,null);
});

test('较早的高 token 进度不能覆盖已下调的确认终态，同值新段仍可开始',()=>{
  for (const r of [task,{...task,ts:now+100,revision:4},{...task,ts:now-1,revision:0}]) {
    const v=overview('B',ledger,peer(r),account);
    assert.equal(v.active,0);
    assert.equal(v.devices[0].rows[0].share,'0.97561%');
    assert.deepEqual(v.weekly.pending,[]);
  }
  const resumed=overview('B',{...ledger,weekly:{...ledger.weekly,pending:[[now,null]]}},
    peer({...task,revision:6,tokens:saved.tokens,started:now}),account);
  assert.equal(resumed.active,1);
  assert.deepEqual(resumed.weekly.pending,[[now,null]]);
});

test('第二版等待区间以服务器确认为准，重启保留，翻页和无用量终态不制造等待',()=>{
  const page={...ledger,history:[],weekly:{shares:{},pending:[[started,null]]}};
  assert.deepEqual(overview('B',page,[],account).weekly.pending,[[started,null]]);
  page.weekly.pending=[];
  const waiting=new Map([['old',{start:started,ts:now,end:null,device:'A'}]]);
  for (const r of [{...task,state:'done'},{...task,state:'interrupted',tokens:null}]) {
    assert.deepEqual(overview('B',page,peer(r),account,waiting).weekly.pending,[]);
  }
});

test('旧服务提示升级，临时断线不生成结束时间，空中断和确认的下调终态释放等待',()=>{
  const old={devices:[],history:[],weeklyVersion:1,weekly:{shares:{}}},waiting=new Map();
  const view=(r,db=old)=>overview('B',db,r?peer({...r,revision:0}):[],account,waiting);
  assert.equal(view(task).upgradeRequired,true);
  assert.deepEqual(view().weekly.pending,[[started,null]]);
  assert.deepEqual(view({...task,state:'interrupted',ts:now+1,tokens:null}).weekly.pending,[]);
  view(task);
  assert.deepEqual(view(null,{...old,history:[{...saved,revision:0}]}).weekly.pending,[]);
  assert.equal(view({...task,ts:now-1},{...old,history:[{...saved,revision:0}]}).active,0);
  view({...task,ts:now-retention-1,started:now-retention-2});
  assert.deepEqual(view().weekly.pending,[]);
});

test('本机未核验和失去进度的重叠任务保留未知区间，明确空中断不阻塞',t=>{
  const dir=fs.mkdtempSync(path.join(tmpdir(),'ikunuse-view-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const user={userId:'test-user',accountId:'test-account',lifetime:1000000,limitsAt:now-10000};
  const owner=ownerKey(user),reset=Math.floor(now/1000)+86400,session=key(['session']);
  const id=session+key(['paid']);
  history(dir,user,{event:{session_id:'session',turn_id:'paid'},meter:{tokens:10000}});
  withDb(dir,db=>{
    tasks(db);
    db.prepare(`INSERT INTO tasks(scope,session,turn,owner,started,updated,state,tokens,
      startOwner,startLeft,startReset,sampled,endLeft,endReset)
      VALUES('x',?,?,?,?,?,'done',10000,?,80,?,?,76,?)`)
      .run(session,key(['paid']),owner,started,now,owner,reset,started,reset);
    db.prepare("INSERT INTO tasks(scope,session,turn,owner,started,updated,state,tokens) VALUES('y',?,?,?,?,?,'pending',500)")
      .run(session,key(['unknown']),owner,started+1000,now-1000);
    db.prepare("UPDATE task_meta SET data=? WHERE scope='x'").run(JSON.stringify({lifetime:123456789,private:'task-private'}));
  });
  const result=()=>dashboard(dir,user,now+5000);
  assert.equal(result().weekly.shares[id].units,0);
  assert.equal(result().weekly.shares[id].partial,true);
  assert.equal(result().checked,now);
  assert.doesNotMatch(JSON.stringify(result()),/123456789|task-private/);
  const update=(state,start,updated,tokens)=>withDb(dir,db=>
    db.prepare("UPDATE tasks SET state=?,started=?,updated=?,tokens=? WHERE scope='y'").run(state,start,updated,tokens));
  update('active',now-2400000,now-2000000,500);
  assert.equal(result().weekly.shares[id].units,0);
  update('interrupted',started+1000,now-1000,null);
  assert.equal(result().weekly.shares[id].units,4000000);
});

test('中断续跑整轮明细保留首段起点，实时播报使用最新段，起点缺失不借用后段',t=>{
  const dir=fs.mkdtempSync(path.join(tmpdir(),'ikunuse-segments-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const user={userId:'test',accountId:'work',lifetime:1040000,limitsAt:now-50000};
  const owner=ownerKey(user),reset=Math.floor(now/1000)+86400;
  const first={started,sampled:started,updated:now-20000,ended:now-20000,
    opening:80,closing:79,startReset:reset,endReset:reset,tokens:5000};
  const segmentAt=now-10000;
  history(dir,user,{event:{session_id:'outer',turn_id:'main'},meter:{tokens:10000}});
  withDb(dir,db=>{
    tasks(db);
    db.prepare(`INSERT INTO tasks(scope,session,turn,owner,started,updated,state,tokens,
      startOwner,startLeft,startReset,sampled,endLeft,endReset)
      VALUES('x',?,?,?,?,?,'done',10000,?,76,?,?,75,?)`)
      .run(key(['outer']),key(['main']),owner,started,now,owner,reset,segmentAt,reset);
  });
  function current(opening) {
    const meta={base:5000,segmentAt,parts:[{...first,opening}]};
    withDb(dir,db=>db.prepare("UPDATE task_meta SET data=? WHERE scope='x'").run(JSON.stringify(meta)));
    return dashboard(dir,user);
  }
  const result=current(80), [r]=result.rows;
  assert.equal(r.opening,80);
  assert.equal(r.closing,75);
  assert.equal(r.delta,5);
  assert.equal(r.segmentCount,2);
  assert.equal(result.weekly.shares[r.session+r.turn].units,2000000);
  assert.equal(JSON.parse(frame(owner,{id:'A'},result)).tasks[0].started,segmentAt);
  assert.equal(current(null).rows[0].opening,null);
  assert.equal(r.parts,undefined);
  t.mock.method(Date,'now',()=>now+retention+1000);
  const archived=current(80);
  assert.equal(archived.rows[0].opening,80);
  assert.equal(archived.weekly.shares[r.session+r.turn],undefined);
});

test('WSS 掉线、账户重试和双方重启后仍等待，接受下调并拒绝旧中断关闭新段',async t=>{
  const dir=fs.mkdtempSync(path.join(tmpdir(),'ikunuse-live-'));
  const a=path.join(dir,'a'),b=path.join(dir,'b');
  const user={userId:'test-user',accountId:'test-workspace',lifetime:1025000};
  const host='127.0.0.1',file=initialize(dir,user,host);
  let app,port=0,left,right,ca,cb;
  const open=async()=>{
    app=server(dir).app;
    app.listen(port,host);
    await once(app,'listening');
    port=app.address().port;
  };
  async function close(){
    ca?.close();cb?.close();
    if (app?.listening) await new Promise(resolve=>{app.closeAllConnections();app.close(resolve);});
  }
  t.after(async()=>{await close();fs.rmSync(dir,{recursive:true,force:true});});
  async function until(check){
    const deadline=Date.now()+6000;
    while (!check() && Date.now()<deadline) await wait(40);
    assert.ok(check(),check.toString());
  }
  await open();
  fs.writeFileSync(file,JSON.stringify({...config(file),port}));
  await Promise.all([pair(a,user,file),pair(b,user,file)]);
  const start=now-90000, end=now-10000, reset=Math.floor(now/1000)+86400;
  function settle(client,session,tokens,from){
    history(client,user,{event:{session_id:session,turn_id:'turn'},meter:{tokens}});
    const owner=ownerKey(user);
    withDb(client,db=>{
      tasks(db);
      db.prepare(`INSERT INTO tasks(scope,session,turn,owner,started,updated,state,tokens,
        startOwner,startLeft,startReset,sampled,endLeft,endReset)
        VALUES('x',?,?,?,?,?,'done',?,?,80,?,?,76,?)`)
        .run(key([session]),key(['turn']),owner,from,end,tokens,owner,reset,from,reset);
    });
    return sync(client,user,{manual:true});
  }
  const observe=()=>createLive(a,v=>{left=v;});
  const broadcast=()=>createLive(b,v=>{right=v;});
  const empty={rows:[]}, running={...task,session:key(['B']),turn:key(['turn']),started,
    ts:started+1000,tokens:12000,revision:1};
  await settle(a,'A',10000,start);
  ca=observe();cb=broadcast();
  ca.update(user,empty);cb.update(user,{rows:[running]});
  await until(()=>left?.active===1 && right?.online===2);
  assert.deepEqual(left.weekly.pending,[[started,null]]);
  cb.close();
  await until(()=>left?.online===1);
  assert.deepEqual(left.weekly.pending,[[started,null]]);
  ca.suspend();
  assert.equal(left,null);
  await wait(350);
  ca.update(user,empty);
  await until(()=>left?.online===1);
  assert.deepEqual(left.weekly.pending,[[started,null]]);
  await close();
  await open();
  ca=observe();ca.update(user,empty);
  await until(()=>left?.online===1);
  assert.deepEqual(left.weekly.pending,[[started,null]]);
  await settle(b,'B',10000,started);
  await until(()=>left?.weekly?.pending.length===0);
  assert.equal(Object.values(left.weekly.shares).reduce((sum,s)=>sum+s.units,0),4000000);
  cb=broadcast();cb.update(user,{rows:[running]});
  await until(()=>left?.online===2);
  assert.equal(left.active,0);
  assert.equal(left.devices.find(d=>!d.local).rows[0].share,'0.97561%');
  const resume={...running,started:end+1000,ts:end+2000,revision:2,tokens:10000};
  async function transmit(r){
    await wait(350);
    const previous=left;
    cb.update(user,{rows:[r]});
    await until(()=>left!==previous && left?.online===2);
  }
  await transmit(resume);
  assert.equal(left.active,1);
  assert.deepEqual(left.weekly.pending,[[resume.started,null]]);
  const abandoned={...resume,ts:end+3000,revision:1,state:'interrupted',tokens:null};
  await transmit(abandoned);
  assert.deepEqual(left.weekly.pending,[[resume.started,null]]);
  await transmit({...abandoned,revision:3});
  assert.deepEqual(left.weekly.pending,[]);
});
