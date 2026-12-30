'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const https=require('node:https');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {once}=require('node:events');
const {setTimeout:wait}=require('node:timers/promises');
const {initialize,server}=require('../scripts/hub.cjs');
const {config,pair,sync,shortPending}=require('../plugins/ikunuse/src/sync.cjs');
const {key,percent,withDb,retention,ensureHistory}=require('../plugins/ikunuse/src/meter.cjs');
const {createLive,overview,frame}=require('../plugins/ikunuse/src/live.cjs');
const {tasks,enrichTask}=require('../plugins/ikunuse/src/tasks.cjs');
const {updateShort}=require('../plugins/ikunuse/src/short-samples.cjs');

const account={userId:'local-short',accountId:'local-workspace',lifetime:1040000};
const a={id:'11111111-1111-4111-a111-111111111111',name:'A'};
const b={id:'22222222-2222-4222-a222-222222222222',name:'B'};
const start=1800000000000,end=start+90000,reset=1800012000;
function row(origin=a,name='same'){
  const A=origin===a;
  return {session:key([name]),turn:key(['turn']),from:start,until:end,ts:end,tokens:10000,
    lifetime:A?1025000:1040000,observed:0,evidence:{revision:A?6:9,state:'done',confirmed:true,
      window:{start,end,reset:1800600000,opening:80,closing:A?76:75,progress:[]}}};
}
function entry(r,shortRevision=1,closing=52){
  const {session,turn,tokens,evidence:{revision}}=r;
  const window={start,end,reset,opening:60,closing,tokens,progress:[]};
  return {session,turn,tokens,revision,shortRevision,short:{runs:[{start,end,tokens,windows:[window]}]}};
}
async function setup(t){
  const dir=fs.mkdtempSync(join(tmpdir(),'ikunuse-short-'));
  const file=initialize(dir,account,'127.0.0.1'),cfg=config(file);
  let app,port=0,now=end;
  const clients=[];
  t.mock.method(Date,'now',()=>now);
  async function open(){
    app=server(dir).app;
    app.listen(port,cfg.host);
    await once(app,'listening');
    cfg.port=port=app.address().port;
    fs.writeFileSync(file,JSON.stringify(cfg));
  }
  const close=()=>new Promise(resolve=>{app.closeAllConnections();app.close(resolve);});
  await open();
  t.after(async()=>{for(const client of clients) client.close();await close();fs.rmSync(dir,{force:true,recursive:true});});
  function post(device,rows=[],shorts,signals=[],filter='',extra={}){
    return new Promise((resolve,reject)=>{
      const req=https.request({host:cfg.host,port,ca:cfg.ca,path:'/v1/sync',method:'POST',
        headers:{authorization:'Bearer '+cfg.token}},res=>{
        const chunks=[];
        res.on('data',c=>chunks.push(c));
        res.on('end',()=>{
          const buf=Buffer.concat(chunks);
          if (res.statusCode!==200) return reject(Error(String(res.statusCode)));
          if (buf.length>1024*1024) return reject(Error('oversized'));
          resolve(JSON.parse(buf));
        });
      });
      req.on('error',reject);
      req.end(JSON.stringify({owner:cfg.owner,device,rows,signals,filter,query:true,evidenceVersion:2,
        shortVersion:shorts?1:undefined,shorts,...extra}));
    });
  }
  function intercept(f){
    app.prependListener('request',(req,res)=>{
      const chunks=[];
      req.on('data',c=>chunks.push(c));
      const send=res.end.bind(res);
      res.end=body=>f(JSON.parse(Buffer.concat(chunks)),JSON.parse(body),out=>send(JSON.stringify(out)));
    });
  }
  return {dir,file,cfg,post,intercept,clients,now:t=>now=t,restart:async()=>{await close();await open();}};
}

// 2.2 lifecycle regressions use the same TLS endpoint as the clients.
function marker(r,state,revision,started,ts,tokens=null) {
  return {session:r.session,turn:r.turn,state,revision,started,ts,tokens};
}
function historyPair(name,origin=a,tokens=10000,finish=end) {
  const r=row(origin,name);
  r.evidence.window.closing=75;
  r.tokens=tokens;
  const s=entry(r,1,55),run=s.short.runs[0];
  run.opening={at:start,left:60,reset};
  r.until=r.ts=r.evidence.window.end=run.end=run.windows[0].end=finish;
  run.closing={at:finish,left:55,reset};
  return {r,s,id:r.session+r.turn};
}

test('2.2 正常结束缺用量时两个窗口留空，补齐后按 1:3 结算，重放不重复',async t=>{
  const {post,restart}=await setup(t);
  const A=historyPair('A'),B=historyPair('B',b,30000);
  await post(b,[],[],[marker(B.r,'active',1,start,start+10)]);
  await post(a,[A.r],[A.s]);
  const missing=marker(B.r,'done',2,start,end);
  const check=out=>{
    assert.equal(out.history.length,1);
    for (const w of [out.weekly,out.fiveHour]) {
      assert.deepEqual(w.pending,[[start,end]]);
      assert.equal(w.shares[A.id].units,0);
      assert.equal(w.totals[0].unassigned,5000000);
    }
  };
  check(await post(b,[],[],[missing]));
  await restart();
  check(await post(a));
  for (let i=0;i<2;i++) {
    const out=await post(b,[B.r],[B.s],[missing]);
    assert.equal(out.history.length,2);
    for (const w of [out.weekly,out.fiveHour]) {
      assert.deepEqual(w.pending,[]);
      assert.equal(w.shares[A.id].units,1250000);
      assert.equal(w.shares[B.id].units,3750000);
      assert.equal(w.totals[0].unassigned,0);
    }
  }
});

test('2.2 待核验终点仅收窄同一设备的匹配启动，不含用量，早结束不拖累后续任务',async t=>{
  const {post}=await setup(t);
  const {r,s,id}=historyPair('A'),B=historyPair('B',b);
  const lo=start-30000,hi=start-10000;
  const bound={session:B.r.session,turn:B.r.turn,started:lo,ts:hi,revision:3};
  const send=(d,o={})=>post(d,[],[],[],'',{bounds:[{...bound,...o}]});
  assert.deepEqual((await send(b)).weekly.pending,[]);
  await post(b,[],[],[marker(B.r,'active',2,lo,lo+1)]);
  for (const [dev,bad] of [[a,{}],[b,{started:lo+1}],[b,{revision:1}],[b,{ts:lo-1}],[b,{tokens:30000}],[b,{ts:end+300001}]]) {
    assert.deepEqual((await send(dev,bad)).weekly.pending,[[lo,null]]);
  }
  for(let i=0;i<2;i++) {
    const out=await send(b);
    assert.deepEqual(out.boundStatuses,['ok']);
    assert.deepEqual(out.weekly.pending,[[lo,hi]]);
    assert.deepEqual(out.fiveHour.pending,[[lo,hi]]);
    assert.equal(out.history.length,0);
  }
  const out=await post(a,[r],[s]);
  for (const w of [out.weekly,out.fiveHour]) assert.equal(w.shares[id].units,5000000);
});

test('2.2 核验超时的终点晚于补采的日志终点，实际结算释放同段',async t=>{
  const {post,now}=await setup(t),{r,s}=historyPair('delayed',b);
  now(end+10);
  const bound={session:r.session,turn:r.turn,started:start,ts:end+10,revision:3};
  await post(b,[],[],[marker(r,'active',2,start,start+1)]);
  const limited=await post(b,[],[],[],'',{bounds:[bound]});
  assert.deepEqual(limited.weekly.pending,[[start,end+10]]);
  const out=await post(b,[r],[s]);
  assert.deepEqual(out.decisions,['accepted']);
  for(const win of [out.weekly,out.fiveHour])assert.deepEqual(win.pending,[]);
});

for(const order of ['normal','late','offline','ack-first']) test('2.2 分段等待与已确认首段重连不复活 '+order,async t=>{
  const {post,restart,now}=await setup(t);
  const A=historyPair('A'),B=historyPair('B',b,30000);
  const begin=marker(A.r,'active',1,start,start+100);
  const stop=marker(A.r,'interrupted',5,start,end,10000);
  const resume=marker(A.r,'active',8,end+20000,end+20200,10000);
  if(order!=='offline') await post(a,[],[],[begin]);
  if(order==='normal') await post(a,[],[],[stop]);
  if(order==='offline'||order==='ack-first') resume.priorSegments=[[start,end]];
  if(order==='ack-first') await post(a,[A.r],[A.s]);
  now(end+30000);
  await post(a,[],[],[resume]);
  if(order==='late') await post(a,[],[],[stop]);
  await restart();
  const initial=await post(b,[B.r],[B.s]);
  const open=[[end+20000,null]];
  for(const w of [initial.weekly,initial.fiveHour])
    assert.deepEqual(w.pending,order==='ack-first'?open:[[start,end],...open]);
  await post(a,[A.r],[A.s]);
  const out=await post(a,[],[],[stop,resume]);
  for(const w of [out.weekly,out.fiveHour]) assert.deepEqual(w.pending,open);
});

for(const signalFirst of [false,true])test('2.2 拒绝的弱重报不破坏原修订的短证据，活动帧先到 '+signalFirst,async t=>{
  const {post,restart}=await setup(t);
  const {r,s,id}=historyPair('strong');
  await post(a,[r],[s]);
  const weak={...r,tokens:20000,observed:1,evidence:{...r.evidence,revision:7,confirmed:false}};
  const signal=marker(weak,'done',7,start,end,weak.tokens);
  if(signalFirst) await post(a,[],[],[signal]);
  const reply=await post(a,[weak],[entry(weak)]);
  assert.deepEqual(reply.decisions,['ignored']);
  assert.deepEqual(reply.shortStatuses,['unmatched']);
  await restart();
  const out=await post(a,[],[s],[signal]);
  assert.equal(out.history[0].tokens,10000);
  assert.equal(out.history[0].revision,6);
  assert.deepEqual(out.shortStatuses,['ok']);
  for(const w of [out.weekly,out.fiveHour]){
    assert.deepEqual(w.pending,[]);
    assert.equal(w.shares[id].units,5000000);
  }
  const newer={...r,tokens:9000,evidence:{...r.evidence,revision:8}};
  assert.equal((await post(a,[newer],[entry(newer)])).history[0].tokens,9000);
});

for(const first of [a,b]) test('A6/B9 首报 '+first.name+'，短补传、乱序、重启不改变分母与周结果',async t=>{
  const {post,restart,dir}=await setup(t);
  const second=first===a?b:a,A=row(a),B=row(b),k=A.session+A.turn;
  const before=await post(a,[],[entry(A)]);
  assert.deepEqual(before.history,[]);
  assert.deepEqual(before.shortStatuses,['unmatched']);
  await post(first,[row(first)],first===b?[entry(B)]:undefined);
  const base=await post(second,[row(second)]);
  function check(out){
    const [h]=out.history;
    assert.equal(out.history.length,1);
    assert.equal(h.lifetime,1040000);
    assert.equal(percent(h.tokens,h.lifetime),'0.961538%');
    assert.equal(h.device,first.id);
    assert.equal(h.revision,row(first).evidence.revision);
    assert.equal(out.weekly.shares[k].units,5000000);
    assert.equal(out.weekly.shares[k].opening,80);
    assert.equal(out.weekly.shares[k].closing,75);
    assert.deepEqual(out.weekly,base.weekly);
  }
  check(base);
  const snapshot=()=>withDb(join(dir,'hub'),db=>['reports','activity','history','weekly','origins']
    .map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()));
  const old=snapshot();
  const shorts=[entry(B,2,53)];
  const corrected=await post(b,[],shorts);
  assert.equal(corrected.digest,key([[],[]]));
  assert.equal(corrected.shortVersion,1);
  assert.equal(corrected.shortDigest,key([shorts]));
  assert.deepEqual(corrected.shortStatuses,['ok']);
  await restart();
  for(const out of [corrected,await post(b,[],[entry(B)]),await post(a,[A]),await post(b,[B])]){
    check(out);
    const s=out.fiveHour.shares[k];
    assert.equal(s.units,7000000);
    assert.equal(s.device,first.id);
    assert.equal(s.revision,row(first).evidence.revision);
  }
  assert.deepEqual(snapshot(),old);
});

test('短候选按来源绑定，撤销和真实续跑使旧证据失效，补传不结束其他设备的活动',async t=>{
  const {post}=await setup(t);
  const r=row(),k=r.session+r.turn,s=entry(r);
  const wrong=await post(a,[r],[{...s,tokens:12000,short:null},{...s,revision:5},s]);
  assert.deepEqual(wrong.shortStatuses,['unmatched','unmatched','ok']);
  assert.deepEqual((await post(b,[],[s])).shortStatuses,['unmatched']);
  const signal={session:r.session,turn:r.turn,started:end+1,ts:end+100,state:'active',revision:10,tokens:10000};
  await post(b,[],undefined,[signal]);
  const withdrawn=await post(a,[],[{...s,short:null,shortRevision:2}]);
  assert.equal(withdrawn.fiveHour.shares[k],undefined);
  assert.deepEqual(withdrawn.fiveHour.pending,[[end+1,null]]);
  assert.equal((await post(a,[],[s])).fiveHour.shares[k],undefined);
  assert.equal((await post(a,[],[entry(r,3)])).fiveHour.shares[k].units,8000000);
  const resume=await post(a,[],undefined,[{...signal,revision:7}]);
  assert.equal(resume.fiveHour.shares[k],undefined);
  const next={...r,evidence:{...r.evidence,revision:8}};
  assert.equal((await post(a,[next],[s])).fiveHour.shares[k],undefined);
  assert.equal((await post(a,[],[entry(next)])).fiveHour.shares[k].units,8000000);
  const lower={...r,tokens:5000,evidence:{...r.evidence,revision:9}};
  assert.equal((await post(a,[lower])).fiveHour.shares[k],undefined);
});

test('同版正反序保留高精度，跨设备不比较短修订，首报设备续跑时仍显示它已接纳的基础修订',async t=>{
  const {post,restart}=await setup(t);
  const A=row(a),B=row(b),k=A.session+A.turn;
  const precise=entry(B,1,51),rough=entry(B,1,53),other=entry(A,100,54);
  precise.short.runs[0].windows[0].progress=[[start+20000,1000]];
  rough.short.runs[0].windows[0].average=true;
  await post(a,[A],[other]);
  await post(b,[B],[rough,precise]);
  await restart();
  const out=await post(b,[],[precise,rough]);
  assert.equal(out.fiveHour.shares[k].units,9000000);
  assert.equal(out.fiveHour.shares[k].average,undefined);
  const resume={session:A.session,turn:A.turn,state:'active',started:end+100,ts:end+200,tokens:A.tokens,revision:7};
  const view=await post(a,[],[],[resume]);
  assert.deepEqual(view.fiveHour.pending,[[resume.started,null]]);
  assert.equal(view.fiveHour.shares[k].revision,6);
  assert.equal(view.fiveHour.shares[k].device,a.id);
});

test('仅短额度跨重置按两期分摊，筛选设备仍按全账计入缺样和迟到补传',async t=>{
  const {post}=await setup(t);
  const r=row(a,'cross'),other=row(b,'other'),id=r.session+r.turn;
  for (const item of [r,other]) item.evidence.window=null;
  const cutoff=start/1000+45;
  const evidence=base=>{
    const s=entry(base),run=s.short.runs[0];
    run.opening={at:start,left:60,reset:cutoff};
    run.closing={at:end,left:96,reset:cutoff+18000};
    run.windows=[
      {start,end:start+40000,reset:cutoff,opening:60,closing:58,tokens:4000,progress:[]},
      {start:start+50000,end,reset:cutoff+18000,opening:99,closing:96,tokens:4000,progress:[]}
    ];
    return s;
  };
  const signal={session:key(['pending']),turn:r.turn,started:start,ts:end,state:'active',revision:1,tokens:100};
  const first=await post(a,[r],[evidence(r)],[signal]);
  assert.deepEqual(first.weekly.shares,{});
  assert.deepEqual(first.fiveHour.pending,[[start,null]]);
  assert.deepEqual(first.fiveHour.shares[id].periods.map(p=>p.units),[2000000,3000000]);
  assert.equal(first.fiveHour.shares[id].partial,true);
  await post(b,[other]);
  const filtered=()=>post(a,[],[],[],a.id);
  const blocked=await filtered();
  assert.equal(blocked.history.length,1);
  assert.deepEqual(blocked.fiveHour.totals.map(p=>p.unassigned),[2000000,3000000]);
  await post(b,[],[evidence(other)]);
  const again=await filtered();
  assert.equal(again.fiveHour.shares[id].units,2500000);
  assert.deepEqual(again.fiveHour.shares[id].periods.map(p=>p.units),[1000000,1500000]);
  assert.deepEqual(again.fiveHour.totals.map(p=>p.unassigned),[0,0]);
});

test('2.2 旧服务误结清的空终态可重放，正常零用量和空中断可直接释放',async t=>{
  const {dir,cfg,post}=await setup(t);
  const {r}=historyPair('missing'),unknown=marker(r,'done',4,start,end);
  await post(a);
  withDb(join(dir,'hub'),db=>db.prepare('INSERT INTO activity VALUES(?,?,?,?,?,?,?,?)')
    .run(cfg.owner,r.session,r.turn,a.id,4,end,start,2));
  assert.deepEqual((await post(a,[],[],[unknown])).weekly.pending,[[start,end]]);
  const zero={...r,tokens:0,evidence:{...r.evidence,window:null}};
  const paid=await post(a,[zero],[],[unknown]);
  assert.deepEqual(paid.weekly.pending,[]);
  assert.equal(paid.history[0].tokens,0);
  const abort=marker(row(b,'abort'),'interrupted',6,start,end);
  assert.deepEqual((await post(b,[],[],[abort])).fiveHour.pending,[]);
});

test('2.2 拒收同段弱报不能结清更晚的续跑，旧库已结清的短记录按有效修订恢复',async t=>{
  const {dir,cfg,post}=await setup(t);
  const {r,s,id}=historyPair('old');
  await post(a,[r],[s]);
  withDb(join(dir,'hub'),db=>db.exec('UPDATE activity SET revision=7 WHERE phase=2'));
  const view=await post(a);
  assert.equal(view.fiveHour.shares[id].revision,6);
  assert.equal(view.weekly.shares[id].revision,6);
  const resume=marker(r,'active',8,end+1,end+20,10000);
  await post(a,[],[],[resume]);
  const weak={...r,tokens:11000,observed:1,evidence:{...r.evidence,revision:9,confirmed:false}};
  const answer=await post(a,[weak],[],[marker(weak,'done',9,start,end,11000)]);
  assert.deepEqual(answer.fiveHour.pending,[[end+1,null]]);
  assert.ok(!answer.fiveHour.shares[id]);
});

test('2.2 WSS 真实首帧携带离线前段，转发不含前段，超限整项改走 HTTPS',async t=>{
  const {cfg,post,clients,now,restart}=await setup(t);
  const {validSignal}=require('../scripts/live-hub.cjs');
  const priorSegments=Array.from({length:63},(_,i)=>[start+i*1000,start+i*1000+500]);
  const active={...marker(row(a,'src'),'active',80,end-2000,end),priorSegments};
  assert.ok(validSignal(active));
  for (const parts of [null,{},[[start]],[[start,end,3]],[[start,end]],[[start,start+1],[start,start+2]],
    [[start,start+3],[start+1,start+2]],[[start+3,start+4],[start,start+1]],priorSegments.concat([[end-5000,end-4000]])])
    assert.equal(validSignal({...active,priorSegments:parts}),false);
  const full=frame(cfg.owner,{...a,name:'测'.repeat(32)},{rows:Array.from({length:64},(_,i)=>({...active,session:key([i])}))});
  assert.ok(Buffer.byteLength(full)<=32768);
  const {tasks}=JSON.parse(full);
  assert.ok(tasks.length>0 && tasks.length<64 && tasks.every(r=>r.priorSegments.length===63));
  const WebSocket=require('ws');
  const ws=new WebSocket('wss://127.0.0.1:'+cfg.port+'/v1/live',{ca:cfg.ca,headers:{authorization:'Bearer '+cfg.token}});
  clients.push(ws);
  await once(ws,'open');
  const response=once(ws,'message',{signal:AbortSignal.timeout(5000)});
  ws.send(frame(cfg.owner,a,{rows:[active]}));
  const [buf]=await response,view=JSON.parse(buf);
  assert.ok(!('priorSegments' in view.live[0].tasks[0]));
  assert.deepEqual(view.ledger.weekly.pending,[...priorSegments,[active.started,null]]);
  ws.close();
  await once(ws,'close');
  await restart();
  assert.deepEqual((await post(b)).fiveHour.pending,view.ledger.weekly.pending);
  now(end+retention+1);
  assert.deepEqual((await post(b)).weekly.pending,[]);
});

test('2.2 未匹配边界超过一页时后续确认仍可达，不饿死新证据',async t=>{
  const {dir,cfg,file,post,intercept}=await setup(t),local=join(dir,'pages');
  await pair(local,account,file);
  const origin=require('../plugins/ikunuse/src/sync.cjs').device(local);
  const last=row(a,'pending102');
  await post(origin,[],[],[marker(last,'active',1,start,start+100)]);
  localTask(local,cfg,'valid');
  withDb(local,db=>{
    const put=db.prepare("INSERT INTO tasks(scope,session,turn,owner,started,updated,state) VALUES(?,?,?,?,?,?,'pending')");
    for(let i=0;i<103;i++) {
      const {session,turn}=row(a,'pending'+i);
      put.run(session,session,turn,cfg.owner,start,end-102+i);
    }
  });
  const sent=[];
  intercept((body,out,send)=>{sent.push(body);send(out);});
  const view=await sync(local,{...account,queryStarted:end},{manual:true});
  assert.equal(view.accepted,1);
  assert.deepEqual(view.weekly.pending,[[start,end]]);
  assert.equal(sent.flatMap(r=>r.bounds||[]).length,103);
  assert.ok(sent.length>=2 && sent.length<5 && sent.every(m=>Buffer.byteLength(JSON.stringify(m))<=65536));
  const confirmed=withDb(local,db=>db.prepare("SELECT session FROM deliveries WHERE kind LIKE 'bound:%'").all());
  assert.deepEqual(confirmed.map(r=>r.session),[last.session]);
});

test('2.2 弱值拒收回执晚于有效新修订，仅保留新版回执',async t=>{
  const {cfg,dir,file,intercept}=await setup(t),local=join(dir,'raced');
  await pair(local,account,file);
  const task=localTask(local,cfg),query=()=>sync(local,account,{manual:true});
  await query();
  const change=(n,observed)=>withDb(local,db=>{
    db.prepare('UPDATE history SET tokens=?,observed=?').run(n,observed);
    db.prepare('UPDATE tasks SET tokens=?').run(n);
  });
  let release;
  intercept((body,out,send)=>{
    if (out.decisions?.includes('ignored')) release=()=>send(out);
    else send(out);
  });
  change(20000,1);
  const old=query();
  await until(()=>release);
  change(12000,0);
  const latest=await query();
  release();
  await old;
  assert.equal(latest.history[0].tokens,12000);
  assert.equal(task.pending(),false);
  assert.ok(!readView(local).rows[0].baseIgnored);
  assert.equal((await query()).accepted,0);
});

for (const [part,missing] of [[0,false],[50000,false],[null,true],[50000,true]])
test('2.2 旧弱报拒收时已续跑，只清除原段等待 '+part+' 缺起点 '+missing,async t=>{
  const {post,restart,now}=await setup(t),{r,s,id}=historyPair('weak-reopened');
  if (missing) {
    delete r.from;
    r.evidence.window=null;
    await post(a,[],[],[marker(r,'active',1,start,start+10)]);
  }
  await post(a,[r],[s]);
  const weak={...r,tokens:20000,observed:1,evidence:{...r.evidence,revision:7,confirmed:false}};
  const signal=marker(weak,'done',7,part===null?null:start+part,end,weak.tokens);
  await post(a,[],[],[signal]);
  now(end+30000);
  const active=marker(r,'active',8,end+10000,end+20000,10000);
  await post(a,[],[],[active]);
  assert.deepEqual((await post(a,[weak])).decisions,['ignored']);
  await restart();
  for (const out of [await post(b),await post(a,[weak],[],[signal])]) {
    assert.equal(out.history[0].tokens,10000);
    assert.deepEqual(out.weekly.pending,[[active.started,null]]);
    assert.deepEqual(out.fiveHour.pending,[[active.started,null]]);
    if (!missing) assert.equal(out.weekly.shares[id].units,5000000);
  }
});

for (const [current,previous] of [[null,undefined],[undefined,null]]) test('2.2 协议空起点与省略起点的同段弱报 '+current,async t=>{
  const {post}=await setup(t);
  const r=row();
  r.from=previous;r.evidence.window=null;
  await post(a,[r]);
  const weak={...r,from:current,tokens:11000,observed:1,evidence:{...r.evidence,confirmed:false,revision:7}};
  await post(a,[],[],[marker(r,'done',7,start,end,11000)]);
  const out=await post(a,[weak]);
  assert.deepEqual(out.decisions,['ignored']);
  assert.deepEqual(out.weekly.pending,[]);
  assert.deepEqual(out.fiveHour.pending,[]);
});

test('2.2 末段起点晚于整轮，先到的同段弱估算信号也能解除',async t=>{
  const {post,restart}=await setup(t);
  const {r,s,id}=historyPair('later-start');
  await post(a,[r],[s]);
  const weak={...r,tokens:20000,observed:1,evidence:{...r.evidence,revision:7,confirmed:false}};
  await post(a,[],[],[marker(weak,'done',7,start+50000,end,20000)]);
  assert.deepEqual((await post(a,[weak])).decisions,['ignored']);
  await restart();
  const out=await post(b);
  assert.deepEqual(out.fiveHour.pending,[]);
  assert.equal(out.fiveHour.shares[id].units,5000000);
});

test('2.2 三次启动先到，累计结算释放覆盖的两个推断段，未来段仍有效',async t=>{
  const {post}=await setup(t);
  const {r}=historyPair('three');
  const signals=[0,30000,70000].map((at,i)=>marker(r,'active',i*3+1,start+at,start+at+100));
  await post(a,[],[],signals);
  const earlier={...r,ts:start+50000,until:start+50000,evidence:{...r.evidence,window:null}};
  assert.deepEqual((await post(a,[earlier])).weekly.pending,[[start+70000,null]]);
});

test('2.2 迟到的前段边界不能早于已见活动，匹配时重试幂等',async t=>{
  const {post,restart}=await setup(t),{r}=historyPair('bound');
  await post(a,[],[],[marker(r,'active',1,start,start+5000),marker(r,'active',4,start+40000,start+41000)]);
  const send=ts=>post(a,[],[],[],'',{bounds:[{session:r.session,turn:r.turn,started:start,ts,revision:3}]});
  assert.deepEqual((await send(start+4000)).boundStatuses,['unmatched']);
  for (let i=0;i<2;i++){
    const out=await send(start+30000);
    assert.deepEqual(out.boundStatuses,['ok']);
    assert.deepEqual(out.weekly.pending,[[start,start+30000],[start+40000,null]]);
    await restart();
  }
});

test('2.2 同段补传仍缺起点，接受后按服务器已知边界释放',async t=>{
  const {post}=await setup(t);
  const r=row();
  await post(a,[],[],[marker(r,'active',1,start,start+10)]);
  assert.deepEqual((await post(a,[],[],[marker(r,'done',2,null,end)])).weekly.pending,[[start,end]]);
  const corrected={...r,from:undefined,evidence:{...r.evidence,window:null}};
  const out=await post(a,[corrected]);
  assert.deepEqual(out.decisions,['accepted']);
  assert.deepEqual(out.fiveHour.pending,[]);
  assert.deepEqual(out.weekly.pending,[]);
});

for(const kind of ['done','interrupted','offline','late-terminal','late-list','revised','omit-end','add-end'])
test('2.2 缺起点的前段结算与续跑交错，已知的真实区间仍约束分配 '+kind,async t=>{
  // A point at A's end must not be enough to explain why B stayed unassigned.
  const {post,now,restart}=await setup(t),r=row(),B=historyPair('B',b,10000,end-10000);
  now(end+15000);
  const resume=marker(r,'active',8,end+10000,end+11000);
  const parts={...resume,priorSegments:[[start,end]]};
  const terminal=marker(r,'interrupted',6,start,end,10000);
  if(kind!=='offline'){
    await post(a,[],[],[marker(r,'active',1,start,start+10)]);
    if (!kind.startsWith('late')) await post(a,[],[],[kind==='done'?marker(r,'done',2,null,end):terminal]);
    await post(a,[],[],[resume]);
  }
  const corrected={...r,from:undefined,evidence:{...r.evidence,window:null,state:kind==='done'?kind:'interrupted'}};
  if (kind==='add-end') delete corrected.until;
  const out=await post(a,[corrected],[entry(corrected)]);
  assert.deepEqual(out.decisions,['accepted']);
  assert.deepEqual(out.shortStatuses,['unmatched']);
  if (kind==='late-terminal') await post(a,[],[],[terminal]);
  else if (kind==='offline' || kind==='late-list') await post(a,[],[],[parts]);
  else assert.deepEqual(out.weekly.pending,[[resume.started,null]]);
  if (['revised','omit-end','add-end'].includes(kind))
    await post(a,[{...corrected,until:kind==='omit-end'?undefined:end,evidence:{...corrected.evidence,revision:7}}]);
  await restart();
  for (const after of [await post(b,[B.r],[B.s]),await post(a,[],[],[parts])]) {
    for (const key of ['weekly','fiveHour']){
      assert.deepEqual(after[key].pending,[[resume.started,null]]);
      assert.equal(after[key].totals[0].unassigned,5000000);
    }
  }
});

for (const ordering of ['before','after']) test('2.2 无起点镜像不得遮蔽首报设备已核实的缺样区间 '+ordering,async t=>{
  const {post,now,restart,dir}=await setup(t),{r}=historyPair('A'),B=historyPair('B',b,10000,end-10000);
  now(end+15000);
  const corrected={...r,from:undefined,evidence:{...r.evidence,window:null}};
  const copy={id:'00000003-3333-4333-a333-333333333333',name:'Mirror'};
  await post(a,[corrected]);
  if (ordering==='before') await post(copy,[corrected]);
  await post(a,[],[],[marker(r,'done',6,start,end,10000)]);
  if (ordering==='after') await post(copy,[corrected]);
  await restart();
  const out=await post(b,[B.r],[B.s]);
  assert.equal(out.history.length,2);
  for (const win of [out.weekly,out.fiveHour]) {
    assert.deepEqual(win.pending,[]);
    assert.equal(win.totals[0].unassigned,5000000);
  }
  withDb(join(dir,'hub'),db=>{
    assert.equal(db.prepare('SELECT source FROM weekly WHERE session=?').get(r.session).source,copy.id);
    const own=id=>JSON.parse(db.prepare('SELECT data FROM reports WHERE device=?').get(id).data);
    assert.equal(own(a.id).knownFrom,start);
    assert.equal(own(copy.id).knownFrom,undefined);
    assert.equal(own(copy.id).from,undefined);
  });
});

for (const order of ['start-first','mirror-first','signal-first','end-first'])
test('2.2 被其他设备提前结清的镜像仍保留自己的起点 '+order,async t=>{
  const {post,now,restart}=await setup(t),{r}=historyPair('A'),B=historyPair('B',b,10000,end-10000);
  now(end+15000);
  const copy={id:'00000003-3333-4333-a333-333333333333',name:'Mirror'};
  const corrected={...r,from:undefined,evidence:{...r.evidence,window:null}};
  const other={...corrected,evidence:{...corrected.evidence,revision:45}};
  const signal=order.includes('start') || order==='mirror-first'
    ?marker(r,'active',1,start,start+10):marker(r,'done',45,start,end,10000);
  const first=order==='start-first' || order==='signal-first';
  if (first) await post(copy,[],[],[signal]);
  await post(a,[corrected]);
  if (!first) await post(copy,[],[],[signal]);
  const saved=await post(copy,[other],[entry(other)]);
  assert.deepEqual(saved.shortStatuses,['unmatched']);
  await restart();
  const out=await post(b,[B.r],[B.s]);
  for (const win of [out.weekly,out.fiveHour]){
    assert.deepEqual(win.pending,[]);
    assert.equal(win.totals[0].unassigned,5000000);
  }
});

test('2.2 缺起点的结算重放不得把旧终点的下界挪到新终点',async t=>{
  const {post,now,dir}=await setup(t),r=row();
  const first={...r,evidence:{...r.evidence,state:'interrupted',window:null}};
  await post(a,[first]);
  now(end+40000);
  const final={...r,ts:end+40000,until:end+40000,from:undefined,evidence:{...r.evidence,revision:9,window:null}};
  await post(a,[final]);
  const out=await post(a,[final]);
  assert.deepEqual(out.decisions,['duplicate']);
  withDb(join(dir,'hub'),db=>{
    const stored=JSON.parse(db.prepare('SELECT data FROM reports WHERE device=?').get(a.id).data);
    assert.equal(stored.knownFrom,undefined);
  });
});

test('2.2 两台设备镜像同一轮，空信号先到或后到均只结算一次',async t=>{
  const {post,restart}=await setup(t);
  for(const order of ['empty-first','confirmed-first']) {
    const {r,s,id}=historyPair(order);
    const missing=marker(r,'done',22,start,end);
    if(order==='empty-first') await post(b,[],[],[missing]);
    await post(a,[r],[s]);
    await restart();
    const out=await post(b,[],[],[missing]);
    for(const w of [out.weekly,out.fiveHour]){
      assert.deepEqual(w.pending,[]);
      assert.equal(w.totals[0].unassigned,0);
      assert.equal(w.shares[id].units,order==='empty-first'?5000000:2500000);
    }
  }
});

test('2.2 已见的待核验中断在续跑后重试，暂停间隙放行，前段不进入实时帧',async t=>{
  const {dir,cfg,file,post,now,intercept}=await setup(t),local=join(dir,'retry-bound');
  await pair(local,account,file);
  const {track}=require('../plugins/ikunuse/src/tasks.cjs');
  const event={session_id:'pending',turn_id:'same'};
  const run=(name,r={},who=account)=>track(local,{...event,hook_event_name:name},{...account,...r},who);
  const bodies=[];
  intercept((body,out,send)=>{bodies.push(body);send(out);});
  now(start);run('UserPromptSubmit');
  await sync(local,account,{manual:true});
  now(start+30000);run('Interrupt',{tokens:10000},{error:'timeout'});
  now(start+50000);run('UserPromptSubmit',{resumedAt:start+50000,tokens:10000});
  const [live]=JSON.parse(frame(cfg.owner,a,readView(local))).tasks;
  assert.ok(!live.priorSegments);
  assert.equal(live.tokens,null);
  const out=await sync(local,{...account,queryStarted:start+50000},{manual:true});
  const [bound]=bodies.flatMap(msg=>msg.bounds||[]);
  const {session,turn,revision}=bound;
  assert.deepEqual(bound,{session,turn,revision,started:start,ts:start+30000});
  assert.deepEqual(out.weekly.pending,[[start,start+30000],[start+50000,null]]);
  assert.equal(out.history.length,0);
  now(end);run('Stop',{tokens:25000,lastRequest:end-1});
  const final=await sync(local,{...account,queryStarted:end},{manual:true});
  assert.equal(final.history[0].ts,end);
  assert.deepEqual(final.fiveHour.pending,[]);
  assert.equal((await post(b)).history[0].tokens,25000);
});

for (const delay of [-10,0,10]) test('2.2 漏跑中断钩子，首个启动钩子与日志相差 '+delay+' ms', async t=>{
  const {dir,file,now}=await setup(t),local=join(dir,'local');
  await pair(local,account,file);
  const {handle}=require('../plugins/ikunuse/src/hook.cjs');
  const event={session_id:'id',turn_id:'t',transcript_path:join(dir,'id.jsonl')};
  const log=(type,payload)=>fs.appendFileSync(event.transcript_path,JSON.stringify({type,payload,timestamp:new Date(Date.now()).toISOString()})+'\n');
  const evt=type=>log('event_msg',{type,turn_id:'t'});
  const request=(response_id,n)=>log('token_usage_record',{thread_id:'id',turn_id:'t',response_id,usage:{total_tokens:10000},turn_token_usage:{total_tokens:n}});
  const send=hook_event_name=>handle({...event,hook_event_name},local,async()=>account);
  now(start-100);
  log('session_meta',{id:'id',creator_user_id:account.userId,creator_account_id:account.accountId});
  if (delay>=0) {now(start);evt('task_started');}
  now(start+delay);await send('UserPromptSubmit');
  await sync(local,account,{manual:true});
  if (delay<0) {now(start);evt('task_started');}
  now(start+1000);request('a',10000);
  now(start+2000);evt('turn_aborted');
  now(start+3000);evt('task_started');await send('UserPromptSubmit');
  const before=await sync(local,account,{manual:true});
  now(start+4000);request('b',20000);
  now(start+5000);evt('task_complete');await send('Stop');
  const after=await sync(local,account,{manual:true});
  for (const win of ['weekly','fiveHour']) {
    assert.deepEqual(before[win].pending,[[start+Math.min(0,delay),start+2000],[start+3000,null]]);
    assert.deepEqual(after[win].pending,[]);
  }
});

test('2.2 空中断迟到时只释放其推断段，不关闭续跑',async t=>{
  const {post}=await setup(t),{r}=historyPair('empty-resume');
  await post(a,[],[],[marker(r,'active',1,start,start+1),marker(r,'active',5,start+40000,start+41000)]);
  const out=await post(a,[],[],[marker(r,'interrupted',3,start,start+30000)]);
  assert.deepEqual(out.weekly.pending,[[start+40000,null]]);
});

test('2.2 同修订的弱估算和短证据同包被拒，原样本保留',async t=>{
  const {post}=await setup(t),{r,s,id}=historyPair('weak-same');
  await post(a,[r],[s]);
  const weak={...r,observed:1,evidence:{...r.evidence,confirmed:false}};
  const result=await post(a,[weak],[entry(weak,2,50)]);
  assert.deepEqual(result.decisions,['ignored']);
  assert.deepEqual(result.shortStatuses,['unmatched']);
  assert.equal(result.fiveHour.shares[id].units,5000000);
});

for (const order of ['active','late-frame']) test('2.2 未核验中段不能被当成暂停，已知前段仍受保护 '+order,async t=>{
  const {dir,cfg,file,now,post,restart}=await setup(t),local=join(dir,'unknown');
  await pair(local,account,file);
  const {track}=require('../plugins/ikunuse/src/tasks.cjs');
  const event={session_id:'a',turn_id:'turn'};
  const run=(name,m={},who=account)=>track(local,{...event,hook_event_name:name},{...account,...m},who);
  const first=start-30000,stop=start-5000,next=end+10000,last=end+45000;
  now(first);run('UserPromptSubmit');
  now(stop);run('Interrupt',{tokens:4000,lastRequest:stop-100});
  now(start);run('UserPromptSubmit',{tokens:4000,resumedAt:start});
  now(end);run('Interrupt',{tokens:11000,lastRequest:end-100},{error:'timeout'});
  now(next);run('UserPromptSubmit',{tokens:11000,resumedAt:next});
  const fresh={...account,queryStarted:next};
  if (order==='active') assert.deepEqual((await sync(local,fresh,{manual:true})).weekly.pending,[[first,stop],[next,null]]);
  const B=historyPair('b',b,30000);
  await post(b,[B.r],[B.s]);
  now(last);run('Stop',{tokens:15000,lastRequest:last-100});
  await sync(local,fresh,{manual:true});
  const self=require('../plugins/ikunuse/src/sync.cjs').device(local);
  const tasks=JSON.parse(frame(cfg.owner,self,readView(local))).tasks;
  assert.deepEqual(tasks[0].priorSegments,[[first,stop]]);
  if (order==='late-frame') await post(self,[],[],tasks);
  await restart();
  const out=await post(b);
  for (const w of [out.weekly,out.fiveHour]) {
    assert.deepEqual(w.pending,[]);
    assert.equal(w.shares[B.id].units,0);
    assert.equal(w.totals[0].unassigned,5000000);
  }
});

function localTask(dir,cfg,name='same',tokens=10000){
  const {session,turn}=row(a,name);
  const r={session,turn,tokens,owner:cfg.owner,scope:session,started:start,updated:end,state:'done'};
  withDb(dir,db=>{
    tasks(db);
    ensureHistory(db);
    db.prepare('INSERT INTO history VALUES(?,?,?,?,?,?,?)').run(cfg.owner,session,turn,end,tokens,1040000,0);
    db.prepare(`INSERT INTO tasks(scope,session,turn,owner,started,updated,state,tokens,
      startOwner,startLeft,startReset,sampled,endLeft,endReset)
      VALUES(?,?,?,?,?,?,'done',?,?,80,1800600000,?,76,1800600000)`)
      .run(session,session,turn,cfg.owner,start,end,tokens,cfg.owner,start);
  });
  const change=left=>withDb(dir,db=>updateShort(db,r,{},cfg.owner,p=>{
    p.opening={at:start,left:60,reset,source:'live'};
    p.closing={at:end,left,reset,source:'live'};
  }));
  change(52);
  return {id:session+turn,change,pending:()=>withDb(dir,db=>
    shortPending(db,cfg,enrichTask(db,db.prepare('SELECT * FROM tasks WHERE scope=?').get(session))))};
}

function readView(dir){
  return require('../plugins/ikunuse/src/dashboard.cjs').dashboard(dir,account);
}
for(const route of ['本机','实时','离线','仅已见运行段']) test('2.2 缺少额度样本仍保留真实暂停间隙 '+route,async t=>{
  const {dir,file,cfg,now,post,restart}=await setup(t),local=join(dir,'pause');
  if (route!=='本机') await pair(local,account,file);
  const {track}=require('../plugins/ikunuse/src/tasks.cjs');
  const event={session_id:'sessionA',turn_id:'turn'};
  const run=(name,record={})=>track(local,{...event,hook_event_name:name},{...account,...record},account);
  const first=start-30000,stop=start-5000,next=end+10000,last=end+45000;
  now(first);run('UserPromptSubmit');
  now(stop);run('Interrupt',{tokens:4000,lastRequest:stop-100});
  now(next);run('UserPromptSubmit',{tokens:4000,resumedAt:next});
  const B=historyPair('sessionB',b,30000),A=historyPair('sessionA');
  if(route==='实时') await sync(local,account,{manual:true});
  if(route==='仅已见运行段') await post(a,[],[],[{...marker(A.r,'active',4,next,next+1),priorSegments:[[first,stop]]}]);
  if(route==='本机') localTask(local,cfg,'sessionB',30000);
  else await post(b,[B.r],[B.s]);
  now(last);run('Stop',{tokens:10000,lastRequest:last-100});
  if (route==='仅已见运行段') await post(a,[{...A.r,from:first,ts:last,until:last,evidence:{...A.r.evidence,window:null}}]);
  else if (route!=='本机') await sync(local,account,{manual:true});
  await restart();
  const out=route==='本机'?readView(local):await post(b);
  assert.deepEqual([out.weekly.shares[B.id].units,out.fiveHour.shares[B.id].units],
      route==='本机'?[4000000,8000000]:[5000000,5000000]);
  assert.deepEqual(out.weekly.pending,[]);
});

test('2.2 只在重新核验后上传白名单边界，旧版和错误回执不能吃掉终点',async t=>{
  const {dir,cfg,file,intercept,now}=await setup(t),local=join(dir,'pending');
  await pair(local,account,file);
  const {session,turn}=row();
  const task=localTask(local,cfg);
  const sent=[];
  let style='old';
  intercept((body,out,send)=>{
    sent.push(body);
    if(style==='old'){delete out.boundStatuses;delete out.lifecycleVersion;}
    if(style==='bad') out.boundDigest='invalid';
    send(out);
  });
  const query=async(queryStarted)=>sync(local,{...account,queryStarted},{manual:true});
  withDb(local,db=>db.prepare("UPDATE tasks SET state='active',updated=?").run(start+1));
  await query();
  withDb(local,db=>db.prepare("UPDATE tasks SET state='pending',updated=?").run(end));
  assert.equal(readView(local).rows[0].state,'pending');
  assert.equal(JSON.parse(frame(cfg.owner,a,readView(local))).tasks.length,0);
  now(end+200);
  for(const started of [undefined,end-1]) {
    const out=await query(started);
    assert.deepEqual(out.weekly.pending,[[start,null]]);
    assert.equal(sent.at(-1).bounds,undefined);
    assert.equal(out.history.length,0);
  }
  for(style of ['old','bad','ok']){
    const out=await query(end);
    const body=sent.at(-1),p=body.bounds[0];
    assert.deepEqual(p,{session,turn,ts:end,started:start,revision:p.revision});
    assert.deepEqual(body.signals,[]);
    assert.deepEqual(body.rows,[]);
    assert.equal(body.shorts,undefined);
    assert.deepEqual(out.weekly.pending,[[start,end]]);
  }
  await query(end);
  assert.equal(sent.at(-1).bounds,undefined);
  withDb(local,db=>db.prepare("UPDATE tasks SET state='done'").run());
  const out=await query(end);
  assert.deepEqual(out.weekly.pending,[]);
  assert.equal(out.history.length,1);
  assert.equal(task.pending(),false);
});

test('2.2 前段完全离线，续跑边界通过 HTTPS 和 WSS 持久确认，不能重发旧历史',async t=>{
  const {dir,cfg,file,intercept,now}=await setup(t),local=join(dir,'offline');
  await pair(local,account,file);
  const {session}=row(),resume=end+20000;
  localTask(local,cfg);
  now(resume+1000);
  withDb(local,db=>{
    db.prepare("UPDATE tasks SET state='active',updated=?").run(resume);
    db.prepare('UPDATE task_meta SET data=? WHERE scope=?').run(JSON.stringify({segmentAt:resume,
      base:10000,parts:[{verified:true,started:start,updated:end,tokens:10000}]}),session);
  });
  const bodies=[];
  intercept((body,out,send)=>{bodies.push(body);if (bodies.length===1) delete out.lifecycleVersion;send(out);});
  const query=()=>sync(local,account,{manual:true});
  for (let i=0;i<2;i++){
    const out=await query();
    const [signal]=bodies.at(-1).signals;
    assert.deepEqual(signal.priorSegments,[[start,end]]);
    assert.deepEqual(JSON.parse(frame(cfg.owner,a,readView(local))).tasks[0].priorSegments,[[start,end]]);
    assert.deepEqual(out.fiveHour.pending,[[start,end],[resume,null]]);
    assert.equal(out.history.length,0);
  }
  await query();
  assert.deepEqual(bodies.at(-1).signals,[]);
  withDb(local,db=>{
    db.prepare("UPDATE tasks SET state='done',tokens=NULL,updated=?").run(resume+500);
    db.prepare("UPDATE task_meta SET data=json_set(data,'$.missing',1),revision=revision+1").run();
  });
  const out=await query();
  assert.equal(out.history.length,0);
  assert.deepEqual(out.weekly.pending,[[start,end],[resume,resume+500]]);
  assert.equal(bodies.at(-1).shorts,undefined);
  assert.equal(readView(local).rows[0].tokens,null);
});

for (const tokens of [10000,20000])test('2.2 弱值被拒收时仅屏蔽本机精确版本，不伪造短确认 '+tokens,async t=>{
  const {dir,cfg,file,intercept}=await setup(t),local=join(dir,'weak');
  await pair(local,account,file);
  const task=localTask(local,cfg),sent=[];
  intercept((body,out,send)=>{sent.push(body);send(out);});
  const query=()=>sync(local,account,{manual:true});
  const change=(n,rank)=>withDb(local,db=>{
    db.prepare('UPDATE history SET tokens=?,observed=?').run(n,rank);
    db.prepare('UPDATE tasks SET tokens=?').run(n);
  });
  const first=await query(),share=first.fiveHour.shares[task.id];
  change(tokens,1);
  const out=await query();
  assert.equal(out.accepted,0);
  assert.deepEqual(out.fiveHour.shares[task.id],share);
  assert.equal(readView(local).rows[0].baseIgnored,true);
  assert.ok(!readView(local).rows[0].shortPending);
  assert.equal(task.pending(),false);
  assert.equal(JSON.parse(frame(cfg.owner,a,readView(local))).tasks.length,0);
  await query();
  assert.equal(sent.at(-1).shorts,undefined);
  assert.equal(withDb(local,db=>db.prepare("SELECT json_extract(stamp,'$[0]') n FROM deliveries WHERE kind='short'").get().n),share.revision);
  change(9000,0);
  assert.ok(!readView(local).rows[0].baseIgnored);
  assert.equal(task.pending(),true);
  assert.equal((await query()).history[0].tokens,9000);
  assert.equal(task.pending(),false);
});

test('初始空短记录与其他用户的快照不签收，已确认后允许更高短修订明确撤销',async t=>{
  const {dir,cfg,file,intercept}=await setup(t),local=join(dir,'client');
  await pair(local,account,file);
  const empty=localTask(local,cfg,'empty'),foreign=localTask(local,cfg,'foreign'),ok=localTask(local,cfg,'ok');
  function write(name,rev,part){
    withDb(local,db=>db.prepare('UPDATE task_short SET revision=?,data=? WHERE scope=?')
      .run(rev,JSON.stringify([{owner:cfg.owner,started:start,...part}]),key([name])));
  }
  write('empty',1,{});
  write('foreign',2,{owner:key(['other']),closing:{at:end,left:30,reset}});
  const sent=[];
  intercept((body,out,send)=>{sent.push(body);send(out);});
  const query=()=>sync(local,account,{manual:true});
  assert.equal(empty.pending(),false);
  assert.equal(foreign.pending(),false);
  assert.equal((await query()).accepted,3);
  assert.deepEqual(sent[0].shorts.map(s=>s.session+s.turn),[ok.id]);
  write('ok',2,{});
  assert.equal(ok.pending(),true);
  await query();
  assert.equal(sent.at(-1).shorts[0].short,null);
  assert.equal(ok.pending(),false);
  assert.equal((await query()).shortStatuses.length,0);
});

test('基础已确认的旧服务升级、回退再升级，只补发未确认短数据，错误摘要独立重试',async t=>{
  const {dir,cfg,intercept}=await setup(t);
  const client=join(dir,'client'),log=[];
  let mode='old';
  intercept((body,out,send)=>{
    log.push(body);
    if (mode==='old') for (const k of ['shortVersion','shortDigest','shortStatuses','fiveHour']) delete out[k];
    if (mode==='bad') out.shortDigest='wrong';
    if (mode==='future') out.shortStatuses=['future'];
    send(out);
  });
  const task=localTask(client,cfg);
  const query=()=>sync(client,account,{cfg,manual:true});
  assert.equal((await query()).accepted,1);
  assert.equal(log.length,1);
  assert.equal(log[0].shorts,undefined);
  assert.equal(task.pending(),true);
  mode='new';
  const uploaded=await query();
  assert.equal(uploaded.accepted,0);
  assert.equal(uploaded.fiveHour.shares[task.id].units,8000000);
  assert.equal(log.at(-1).rows.length,0);
  assert.equal(log.at(-1).signals.length,0);
  assert.equal(log.at(-1).shorts.length,1);
  assert.equal(task.pending(),false);
  task.change(51);
  for(const state of ['old','bad','future','new']){
    mode=state;
    const before=log.length;
    await query();
    assert.ok(log.length-before<=2);
    assert.equal(task.pending(),state!=='new');
  }
  const final=await query();
  assert.equal(final.fiveHour.shares[task.id].units,9000000);
  assert.equal(log.at(-1).shorts?.length??0,0);
  assert.equal(log.flatMap(x=>x.rows).length,1);
});

test('并发上传的旧短回执迟到，保留较新修订，错误短回执不影响同包基础签收',async t=>{
  const {dir,cfg,intercept}=await setup(t);
  const local=join(dir,'client');
  const query=()=>sync(local,account,{cfg,manual:true});
  await query();
  const task=localTask(local,cfg),log=[];
  const receipt=Promise.withResolvers();
  let mode='bad';
  intercept((body,out,send)=>{
    log.push(body);
    if (mode==='bad') out.shortStatuses=[];
    if (mode==='hold') receipt.resolve(()=>send(out));
    else send(out);
  });
  const first=await query();
  assert.equal(first.accepted,1);
  assert.equal(task.pending(),true);
  assert.equal(log[0].shorts.length,1);
  mode='hold';
  const delayed=sync(local,account,{cfg,background:true});
  const release=await Promise.race([receipt.promise,delayed.then(()=>assert.fail('旧修订没有发送'))]);
  mode='ok';
  task.change(49);
  const latest=await query();
  release();
  await delayed;
  assert.equal(task.pending(),false);
  assert.equal(latest.fiveHour.shares[task.id].units,11000000);
  assert.equal(log.flatMap(x=>x.rows).length,1);
  assert.equal((await query()).accepted,0);
  assert.equal(log.at(-1).shorts?.length??0,0);
});

test('离线批量补发按 64 KiB 分包，旧回执和未匹配的前页不能堵塞后页',async t=>{
  const {dir,cfg,intercept}=await setup(t);
  const local=join(dir,'client'),list=[];
  for (let i=0;i<9;i++){
    const name='large'+i;
    list.push(localTask(local,cfg,name));
    withDb(local,db=>{
      db.exec('BEGIN');
      const insert=db.prepare('INSERT INTO attempts VALUES(?,?,20,?)'),scope=key([name]);
      for (let j=0;j<500;j++) insert.run(scope,String(j),start+j+1);
      db.exec('COMMIT');
    });
  }
  let old=true;
  const sent=[],skipped=new Set();
  intercept((body,out,send)=>{
    sent.push(body);
    if (old) delete out.shortVersion;
    else if (body.shorts){
      if (!skipped.size) for(const s of body.shorts) skipped.add(s.session);
      out.shortStatuses=body.shorts.map((s,i)=>skipped.has(s.session)?['stale','unmatched','expired'][i%3]:'ok');
    }
    send(out);
  });
  assert.equal((await sync(local,account,{cfg,manual:true})).accepted,9);
  assert.ok(sent.every(body=>!body.shorts));
  assert.equal(sent.flatMap(body=>body.rows).filter(r=>r.evidence.window.progress.length===500).length,9);
  old=false;
  const result=await sync(local,account,{cfg,short:true,background:true});
  assert.equal(result.shortRetry,true);
  assert.ok(skipped.size>0 && skipped.size<9);
  assert.ok(sent.every(body=>Buffer.byteLength(JSON.stringify(body))<=65536));
  assert.equal(sent.flatMap(body=>body.shorts||[]).length,9);
  assert.equal(list.filter(t=>t.pending()).length,skipped.size);
  assert.equal(sent.flatMap(body=>body.rows).length,9);
});

async function until(check){
  for (let n=0;n<100 && !check();n++) await wait(40);
  assert.ok(check(),String(check));
}

test('WSS 升级握手补发短数据，两端独立分账并保留真实零及失联的未结算区间',async t=>{
  const {dir,file,cfg,post,intercept,now,clients}=await setup(t);
  const left=join(dir,'left'),right=join(dir,'right');
  await Promise.all([pair(left,account,file),pair(right,account,file)]);
  const x=localTask(left,cfg,'x',100),y=localTask(right,cfg,'y',300);
  let legacy=true;
  intercept((body,out,send)=>{
    if (legacy) for (const k of ['shortVersion','shortDigest','shortStatuses','fiveHour']) delete out[k];
    send(out);
  });
  await sync(left,account,{manual:true,short:false});
  assert.equal(x.pending(),true);
  legacy=false;
  const pending={session:key(['z']),turn:key(['z']),started:start,ts:end,state:'active',revision:1,tokens:null};
  await post(a,[],undefined,[pending]);
  let l,r;
  const A=createLive(left,v=>l=v),B=createLive(right,v=>r=v);
  clients.push(A,B);
  const short={left:0,reset};
  A.update(account,{rows:[],short:{...short,private:'hidden'}});
  B.update(account,{rows:[],short:{left:88,reset:null}});
  await until(()=>l?.online===2 && r?.online===2);
  assert.equal(l.shortUpgradeRequired,false);
  await until(()=>l?.fiveHour?.shares[x.id]?.units===2000000 && r?.fiveHour?.shares[y.id]?.units===6000000);
  assert.equal(x.pending(),false);
  assert.deepEqual(l.fiveHour.shares,r.fiveHour.shares);
  assert.equal(l.weekly.shares[x.id].units,1000000);
  assert.equal(r.weekly.shares[y.id].units,3000000);
  assert.deepEqual(l.fiveHour.pending,[[start,null]]);
  assert.deepEqual(r.devices.find(d=>!d.local).short,short);
  assert.deepEqual(l.devices.find(d=>!d.local).short,{left:88,reset:null});
  const empty={...pending,state:'interrupted',revision:2};
  await post(a,[],undefined,[empty]);
  await until(()=>l?.fiveHour.pending.length===0);
  now(reset*1000+1);
  await post(a,[],undefined,[empty]);
  await until(()=>!r?.devices.find(d=>!d.local).short);
  assert.equal(r.fiveHour.shares[y.id].units,6000000);
  A.update({...account,accountId:'other'},{rows:[]});
  assert.equal(l,null);
});

test('连接保持时 HTTPS 服务回退，停止短补传，WSS 重新握手后恢复',async t=>{
  const {dir,file,cfg,intercept,now,clients}=await setup(t);
  const local=join(dir,'client'),sent=[];
  await pair(local,account,file);
  const task=localTask(local,cfg);
  let old=true;
  intercept((body,out,send)=>{
    sent.push(body);
    if (old) for (const k of ['shortVersion','shortDigest','shortStatuses','fiveHour']) delete out[k];
    send(out);
  });
  const client=createLive(local,()=>{}),view={rows:[],short:{left:42,reset}};
  clients.push(client);
  client.update(account,view);
  await until(()=>sent.length===1);
  await wait(150);
  assert.equal(task.pending(),true);
  now(end+16000);
  client.update(account,view);
  await wait(250);
  assert.equal(sent.length,1);
  old=false;
  client.suspend();
  await wait(150);
  client.update(account,view);
  await until(()=>!task.pending());
  assert.equal(sent.length,2);
  assert.deepEqual(sent[1].rows,[]);
});

test('旧服务、无周额度和短余额过期时独立识别能力及待结算',()=>{
  const ledger={devices:[],history:[],evidenceVersion:2};
  const short={left:0,reset:null,private:'hidden'};
  assert.deepEqual(JSON.parse(frame('owner',a,{rows:[],short})).short,{left:0,reset:null});
  assert.equal(JSON.parse(frame('owner',a,{rows:[],short},false)).short,undefined);
  assert.equal(JSON.parse(frame('owner',a,{rows:[],short:{left:42,reset:1}})).short,undefined);
  const old=overview(a.id,ledger,[],account);
  assert.equal(old.shortUpgradeRequired,true);
  assert.equal(old.upgradeRequired,false);
  const current=overview(a.id,{...ledger,shortVersion:1,
    fiveHour:{shares:{},totals:[],pending:[[123,null]]}},[],account);
  assert.deepEqual(current.fiveHour.pending,[[123,null]]);
  assert.equal(current.fiveHour.local,a.id);
});

test('短资料逐项拒绝无效字段和边界，不否决同包基础、活动与有效短结果',async t=>{
  const {post,now}=await setup(t);
  const r=row(),ok=entry(r),unknown=entry(r),over=entry(r),trimmed=entry(r);
  unknown.short.runs[0].windows[0].private='secret';
  over.short.runs[0].windows[0].tokens++;
  trimmed.short.runs[0].start++;
  trimmed.short.runs[0].windows[0].start++;
  const signal={session:key(['other']),turn:r.turn,started:start,ts:end,state:'active',revision:1,tokens:100};
  const out=await post(a,[r],[unknown,over,trimmed,ok],[signal]);
  assert.deepEqual(out.statuses,['ok']);
  assert.deepEqual(out.acknowledged,['ok']);
  assert.deepEqual(out.shortStatuses,['invalid','invalid','unmatched','ok']);
  assert.deepEqual(out.fiveHour.pending,[[start,null]]);
  assert.equal(out.weekly.shares[r.session+r.turn].units,4000000);
  assert.equal(out.fiveHour.shares[r.session+r.turn].units,8000000);
  assert.ok(!JSON.stringify(out).includes('secret'));
  now(end-300001);
  assert.deepEqual((await post(a,[],[ok])).shortStatuses,['future']);
  now(end+retention+1);
  const expired=await post(a,[],[ok]);
  assert.deepEqual(expired.shortStatuses,['expired']);
  assert.deepEqual(expired.history,[]);
});

test('大量设备与在线任务共用字节预算，保留周和等待，省略的短数据有标志',async t=>{
  const {dir,cfg,post,clients}=await setup(t),r=row(),s=entry(r);
  await post(a,[r],[s]);
  const id=i=>'c0000000-0000-4000-a000-'+String(i).padStart(12,'0');
  withDb(join(dir,'hub'),db=>{
    db.exec('BEGIN');
    const insert=db.prepare('INSERT INTO devices VALUES(?,?,?,?)');
    for (let i=0;i<10000;i++) insert.run(cfg.owner,id(i),'测试'.repeat(16),end);
    db.exec('COMMIT');
  });
  const active={session:key(['other']),turn:r.turn,started:start,ts:end,state:'active',revision:1,tokens:100};
  const validate=out=>{
    assert.equal(out.weekly.shares[r.session+r.turn].units,4000000);
    assert.deepEqual(out.fiveHour.pending,[[start,null]]);
    assert.deepEqual(out.weekly.pending,[[start,null]]);
    assert.ok(out.devices.some(d=>d.id===a.id));
    assert.ok(out.devices.length<10000);
    assert.equal(out.fiveHour.truncated,true);
  };
  validate(await post(a,[],[],[active]));
  const WebSocket=require('ws');
  const peers=await Promise.all(Array.from({length:6},async(_,i)=>{
    const ws=new WebSocket('wss://127.0.0.1:'+cfg.port+'/v1/live',{ca:cfg.ca,
      headers:{authorization:'Bearer '+cfg.token},maxPayload:2*1024*1024});
    clients.push(ws);
    await once(ws,'open');
    return ws;
  }));
  const signal=AbortSignal.timeout(7000);
  let received=once(peers[0],'message',{signal});
  for (const [i,ws] of peers.entries()){
    const tasks=Array.from({length:64},(_,j)=>({...active,turn:key([i,j]),used:5000,capacity:100000}));
    ws.send(JSON.stringify({owner:cfg.owner,device:{id:id(i),name:'测试'},tasks,left:0,short:{left:50,reset}}));
  }
  for (;;) {
    const [buf]=await received;
    assert.ok(buf.length<=2*1024*1024);
    const packet=JSON.parse(buf);
    if (packet.live.length===peers.length) return validate(packet.ledger);
    received=once(peers[0],'message',{signal});
  }
});
