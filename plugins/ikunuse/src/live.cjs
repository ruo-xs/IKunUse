'use strict';
const { ownerKey,percent,issue,retention }=require('./meter.cjs');
const { pairing,device,sync,supportsShort }=require('./sync.cjs');

function currentBalance(value) {
  const {left,reset}=value||{};
  if (Number.isFinite(left) && left>=0 && left<=100 &&
      (reset==null || (Number.isSafeInteger(reset) && Number.isSafeInteger(reset*1000) && reset>Date.now()/1000)))
    return {left,reset:reset??null};
}

function frame(owner,client,view,shortEnabled=true) {
  const now=Date.now();
  const rows=view.rows.filter(r=>{
    const ts=r.updated??r.ts;
    return !r.baseIgnored && ts>=now-retention && ts<=now+300000;
  });
  const active=rows.filter(r=>r.state==='active');
  const recent=rows.filter(r=>r.state==='done' || r.state==='interrupted').slice(0,5);
  const week=currentBalance(view.week);
  const short=shortEnabled?currentBalance(view.short):undefined;
  const tasks=[],msg={owner,device:client,left:week?.left??null,weekReset:week?.reset??undefined,tasks,short};
  let bytes=Buffer.byteLength(JSON.stringify(msg));
  for(const r of [...active,...recent].slice(0,64)){
    const ts=r.updated??r.ts, start=r.segmentStarted??r.started;
    const task={session:r.session,turn:r.turn,state:r.state,ts,tokens:r.tokens??null,
      revision:r.revision??0,started:start>=now-retention && start<=ts && ts-start<=retention?start:null,
      used:r.used??null,capacity:r.capacity??null};
    if (task.started && r.priorSegments) {
      task.priorSegments=r.priorSegments;
      if (r.segmentCount>r.priorSegments.length+1) task.priorIncomplete=true;
    }
    if (r.missing && r.state==='interrupted') task.missing=true;
    const size=Buffer.byteLength(JSON.stringify(task))+Number(tasks.length>0);
    if (bytes+size>32768) continue; // HTTPS carries whole entries that do not fit.
    tasks.push(task);
    bytes+=size;
  }
  return JSON.stringify(msg);
}

// A revision is local to a device. An authoritative counter can decrease.
function order(a,b) {
  if (a.revision || b.revision) return (a.revision||0)-(b.revision||0);
  return a.ts-(b.ts??b.end);
}

function overview(local,ledger,live,account,waiting=new Map()) {
  const peers=new Map(live.map(p=>[p.id,p]));
  const running=new Set();
  const upgraded=ledger.evidenceVersion===2;
  const weekly=ledger.weekly && {...ledger.weekly,local,pending:[...(ledger.weekly.pending||[])]};
  const shortEnabled=supportsShort(ledger);
  const fiveHour=shortEnabled && ledger.fiveHour && {...ledger.fiveHour,local,pending:ledger.fiveHour.pending||[]};
  const recorded=new Map(ledger.history.map(r=>[r.session+r.turn,r]));
  if (upgraded) waiting.clear();
  const known=new Map(ledger.devices.map(d=>[d.id,d]));
  for (const {id,name} of live) known.set(id,{tokens:0,...known.get(id),id,name});
  const devices=[...known.values()].map(d=>{
    const peer=peers.get(d.id);
    const rows=new Map();
    for (const r of ledger.history) if (r.device===d.id) {
      rows.set(r.session+r.turn,{...r,state:'synced',share:percent(r.tokens,r.lifetime)});
    }
    let active=0;
    for (const r of peer?.tasks || []) {
      const key=r.session+r.turn;
      const old=rows.get(key);
      const open=r.state==='active';
      const share=weekly?.shares[key]??fiveHour?.shares?.[key];
      const own=share?.device===d.id ? share : null;
      if (open && ((old && order(r,old)<=0) || (own && order(r,own)<=0))) continue;
      // Only legacy hubs need this fallback. A missing display row is not a missing receipt.
      if (weekly && !upgraded) {
        const id=d.id+':'+key, prior=waiting.get(id);
        if (prior && (order(r,prior)<0 || (open && order(r,prior)===0 && prior.end!=null))) continue;
        if (!open && r.tokens==null) waiting.delete(id);
        else if (open || r.started) waiting.set(id,{device:d.id,key,start:r.started??r.ts,
          ts:r.ts,end:open?null:r.ts,revision:r.revision});
      }
      if (open) {
        active++;
        running.add(key);
        rows.set(key,{...r,share:percent(r.tokens,account.lifetime)});
      } else if (old && old.tokens===r.tokens && (r.revision??0)>=(old.revision??0)) {
        Object.assign(old,{state:r.state,started:r.started,used:r.used,capacity:r.capacity});
      }
    }
    const week=currentBalance({left:peer?.left,reset:peer?.weekReset});
    return {...d,local:d.id===local,online:!!peer,left:week?.left??null,weekReset:week?.reset??undefined,
      short:currentBalance(peer?.short),active,
      rows:[...rows.values()].sort((a,b)=>b.ts-a.ts)};
  });
  // A lost connection has no known end time. Preserve it until upload or expiry.
  if (weekly && !upgraded) for (const [id,r] of waiting) {
    const saved=weekly.shares[r.key]??recorded.get(r.key);
    if (r.ts<Date.now()-retention || (saved && (saved.device!==r.device || order(r,saved)<=0))) waiting.delete(id);
    else weekly.pending.push([r.start,r.end]);
  }
  return {status:'online',online:live.length,active:running.size,devices,weekly,upgradeRequired:!upgraded,
    fiveHour:fiveHour||undefined,shortUpgradeRequired:!shortEnabled};
}

// The dashboard calls update every two seconds, including when no tokens changed.
function createLive(dir,emit) {
  const waiting=new Map();
  let socket,identity,ledger,lastFrame,retry=0,delay=2000,lastSeen=0,flushAt=0;
  let account,client,latest,sent=0;
  function reset(temporary=false) {
    const old=socket;
    socket=null;
    old?.terminate();
    ledger=lastFrame=null;
    account=client=latest=undefined;
    if (!temporary) {identity=null;waiting.clear();}
    retry=flushAt=sent=0;
    delay=2000;
    emit(null);
  }
  function update(current,view) {
    if (view?.error) { if (socket) reset(true);return; }
    let cfg;
    try {
      if (!current?.mismatch && ownerKey(current)) cfg=pairing(dir,current);
    } catch { reset(); emit({status:'config'});return; }
    if (!cfg) { if (identity) reset(); return; }
    const id=JSON.stringify(cfg);
    if (id!==identity) { reset();identity=id; }
    account=current;
    latest=view;
    if (Date.now()<retry) return;
    try {
      client=device(dir);
      if (!socket) {
        const WebSocket=require('ws');
        const ws=socket=new WebSocket('wss://'+cfg.host+':'+cfg.port+'/v1/live',{
          ca:cfg.ca,rejectUnauthorized:true,minVersion:'TLSv1.2',perMessageDeflate:false,
          headers:{Authorization:'Bearer '+cfg.token},handshakeTimeout:8000,maxPayload:2*1024*1024
        });
        emit({status:'connecting'});
        lastSeen=Date.now();
        ws.on('upgrade',res=>{ws.shortEnabled=res.headers['x-ikunuse-short']==='1';});
        ws.on('open',()=>{if (socket===ws) update(account,latest);});
        ws.on('ping',()=>{if(socket===ws) lastSeen=Date.now();});
        ws.on('message',data=>{
          if (socket!==ws) return;
          try {
            const packet=JSON.parse(data);
            if (packet.owner!==cfg.owner || !Array.isArray(packet.live)) throw Error();
            const initial=!ledger;
            if (packet.ledger) ledger=packet.ledger;
            if (ledger?.owner!==cfg.owner) throw Error();
            const result=overview(client.id,ledger,packet.live,account,waiting);
            lastSeen=Date.now();
            delay=2000;
            emit(result);
            if (initial) update(account,latest);
          } catch { ws.terminate(); }
        });
        ws.on('error',()=>ws.terminate());
        ws.on('close',code=>{
          if (socket!==ws) return;
          socket=ledger=lastFrame=null;
          retry=Date.now()+(code===4001?60000:delay);
          delay=Math.min(30000,delay*2);
          emit({status:code===4001?'duplicate':'offline'});
        });
        return;
      }
      if (Date.now()-lastSeen>35000) {socket.terminate();return;}
      if (socket.readyState!==1) return;
      const short=ledger?supportsShort(ledger):socket.shortEnabled===true;
      const packet=frame(cfg.owner,client,view,short);
      if (packet!==lastFrame && Date.now()-sent>=300) {
        socket.send(packet);
        sent=Date.now();
        lastFrame=packet;
        flushAt=0;
      }
      if (ledger && !socket.flushing && Date.now()>=flushAt) {
        const ws=socket;
        ws.flushing=true;
        flushAt=Date.now()+15000;
        sync(dir,account,{cfg,background:true,weekly:ledger.weeklyVersion===1,
          evidence:ledger.evidenceVersion===2,short:short && !ws.httpLegacy}).then(result=>{
          if (socket!==ws) return;
          // A stale socket capability must not make a rolled-back HTTPS hub retry forever.
          if (result.statuses) ws.httpLegacy=!supportsShort(result);
          if (result.more && !result.future && !result.shortRetry) flushAt=0;
        }).catch(()=>{if (socket===ws) flushAt=Date.now()+4000;}).finally(()=>{ws.flushing=false;});
      }
    } catch(e) {
      issue(dir,'live',e);
      reset();
      identity=id;
      retry=Date.now()+30000;
      emit({status:e.code==='MODULE_NOT_FOUND'?'dependency':'offline'});
    }
  }
  return {update,close:reset,suspend:()=>reset(true)};
}
module.exports={createLive,frame,overview};
