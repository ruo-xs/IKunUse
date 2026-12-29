'use strict';
const { ownerKey,percent,issue,retention }=require('./meter.cjs');
const { pairing,device,sync }=require('./sync.cjs');

function frame(owner,client,view) {
  const now=Date.now();
  const rows=view.rows.filter(r=>{
    const ts=r.updated??r.ts;
    return ts>=now-retention && ts<=now+300000;
  });
  const active=rows.filter(r=>r.state==='active');
  const recent=rows.filter(r=>r.state==='done' || r.state==='interrupted').slice(0,5);
  const tasks=[...active,...recent].slice(0,64).map(r=>({
    session:r.session,turn:r.turn,state:r.state,ts:r.updated??r.ts,tokens:r.tokens??null,
    started:r.started>0 && r.started<=(r.updated??r.ts)?r.started:null,
    used:r.used??null,capacity:r.capacity??null
  }));
  const left=view.week?.reset<=now/1000 ? null : view.week?.left??null;
  return JSON.stringify({owner,device:client,left,tasks});
}

function overview(local,ledger,live,account,waiting=new Map()) {
  const peers=new Map(live.map(p=>[p.id,p]));
  const running=new Set();
  const weekly=ledger.weekly && {...ledger.weekly,local,pending:[]};
  const recorded=new Map(ledger.history.map(r=>[r.session+r.turn,r.tokens]));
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
      const share=weekly?.shares[key];
      const own=share?.device===d.id ? share : null;
      // A delayed progress frame must not replace a later, settled account snapshot.
      if (open && ((old?.ts>=r.ts && old.tokens>=r.tokens) ||
                   (own?.end>=r.ts && own.tokens>=r.tokens))) continue;
      if (weekly && (open || r.started) && r.ts>=(waiting.get(key)?.ts??0))
        waiting.set(key,{device:d.id,start:r.started??r.ts,ts:r.ts,end:open?null:r.ts,tokens:r.tokens});
      if (open) {
        active++;
        running.add(key);
        rows.set(key,{...r,share:percent(r.tokens,account.lifetime)});
      } else if (old && old.tokens===r.tokens) {
        Object.assign(old,{state:r.state,started:r.started,used:r.used,capacity:r.capacity});
      }
    }
    return {...d,local:d.id===local,online:!!peer,left:peer?.left,active,
      rows:[...rows.values()].sort((a,b)=>b.ts-a.ts)};
  });
  // A peer can disconnect or roll past its five recent rows before HTTPS catches up.
  if (weekly) for (const [key,r] of waiting) {
    const share=weekly.shares[key];
    const tokens=share?.tokens??recorded.get(key);
    if (running.has(key)) {
      weekly.pending.push([r.start,null]);
      continue;
    }
    r.end??=Date.now();
    if (r.end<Date.now()-retention || (tokens!=null && tokens>=r.tokens &&
        (share?.device!==r.device || share.end>=r.ts))) waiting.delete(key);
    else weekly.pending.push([r.start,r.end]);
  }
  return {status:'online',online:live.length,active:running.size,devices,weekly};
}

// The dashboard calls update every two seconds, including when no tokens changed.
function createLive(dir,emit) {
  const waiting=new Map();
  let socket,identity,ledger,lastFrame,retry=0,delay=2000,lastSeen=0,flushAt=0,flushing=false;
  let account,client,latest,sent=0;
  function reset() {
    const old=socket;
    socket=null;
    old?.terminate();
    identity=ledger=lastFrame=null;
    waiting.clear();
    retry=flushAt=sent=0;
    delay=2000;
    emit(null);
  }
  function update(current,view) {
    let cfg;
    try {
      if (!view?.error && !current?.mismatch && ownerKey(current)) cfg=pairing(dir,current);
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
      const packet=frame(cfg.owner,client,view);
      if (packet!==lastFrame && Date.now()-sent>=300) {
        socket.send(packet);
        sent=Date.now();
        lastFrame=packet;
        flushAt=0;
      }
      if (ledger && !flushing && Date.now()>=flushAt) {
        flushing=true;
        flushAt=Date.now()+15000;
        sync(dir,account,{cfg,background:true,weekly:ledger.weeklyVersion===1}).then(result=>{
          if (result.more && !result.future) flushAt=0;
        }).catch(()=>{flushAt=Date.now()+4000;}).finally(()=>{flushing=false;});
      }
    } catch(e) {
      issue(dir,'live',e);
      reset();
      identity=id;
      retry=Date.now()+30000;
      emit({status:e.code==='MODULE_NOT_FOUND'?'dependency':'offline'});
    }
  }
  return {update,close:reset};
}
module.exports={createLive,frame,overview};
