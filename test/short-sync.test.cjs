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
  function post(device,rows=[],shorts,signals=[],filter=''){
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
        shortVersion:shorts?1:undefined,shorts}));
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
  return {id:session+turn,change,pending:()=>withDb(dir,db=>shortPending(db,cfg,enrichTask(db,{...r})))};
}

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
