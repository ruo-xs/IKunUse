'use strict';
const { count,retention } = require('../plugins/ikunuse/src/meter.cjs');
const { hex } = require('../plugins/ikunuse/src/sync.cjs');
const {validSegments,maxParts}=require('../plugins/ikunuse/src/weekly.cjs');

// Only lifecycle markers persist. A frame can never change a token total.
function validSignal(r) {
  const parts=r?.priorSegments;
  if (parts!==undefined && (!validSegments(parts,maxParts-1) || !(parts.at(-1)[1]<=r.started) ||
      r.ts-parts[0][0]>retention)) return false;
  return !!r && [r.session,r.turn].every(id=>typeof id==='string' && hex.test(id)) &&
    (r.priorIncomplete===undefined || (r.priorIncomplete===true && !!parts)) &&
    (r.missing===undefined || (r.missing===true && r.tokens===null && r.state==='interrupted')) &&
    (r.tokens===null || count(r.tokens)!==null) && count(r.ts)>0 &&
    (r.revision==null || count(r.revision)!==null) &&
    (r.started==null || (count(r.started)>0 && r.started<=r.ts && r.ts-r.started<=retention)) &&
    ['active','done','interrupted'].includes(r.state);
}
function telemetry(msg) {
  if (!Array.isArray(msg.tasks) || msg.tasks.length>64 ||
      (msg.left!==null && !(Number.isFinite(msg.left) && msg.left>=0 && msg.left<=100))) throw Error();
  const tasks=msg.tasks.map(r=>{
    const {session,turn,tokens,used,capacity,ts,state,started,revision=0}=r;
    if (!validSignal(r) || ts>Date.now()+300000 ||
        ![used,capacity].every(n=>n===null || count(n)!==null)) throw Error();
    return {session,turn,tokens,used,capacity,ts,state,revision,started:started>=Date.now()-retention?started:null,
      priorSegments:r.priorSegments,priorIncomplete:r.priorIncomplete,missing:r.missing};
  });
  let short;
  if (msg.short!=null) {
    const {left,reset}=msg.short;
    if (Object.keys(msg.short).some(k=>k!=='left' && k!=='reset') ||
        !Number.isFinite(left) || left<0 || left>100 ||
        (reset!=null && (!count(reset) || !count(reset*1000)))) throw Error();
    if (reset==null || reset>Date.now()/1000) short={left,reset:reset??null};
  }
  const {weekReset}=msg;
  if (weekReset!=null && (!count(weekReset) || !count(weekReset*1000))) throw Error();
  const left=weekReset!=null && weekReset<=Date.now()/1000 ? null : msg.left;
  return {left,weekReset:left!=null ? weekReset??undefined : undefined,short,
    tasks:tasks.filter(r=>r.ts>=Date.now()-retention)};
}

function attachLive(app,owner,authorized,validDevice,read,observe) {
  const { WebSocketServer,WebSocket }=require('ws');
  const sockets=new WebSocketServer({noServer:true,maxPayload:32768,perMessageDeflate:false});
  // Advertise before the first client frame. Older hubs receive no short fields.
  sockets.on('headers',headers=>headers.push('X-IKunUse-Short: 1'));
  const peers=new Map();
  let pending,refresh=false;
  function changed(ledger=true) {
    refresh ||= ledger;
    if (pending || !peers.size) return;
    pending=setTimeout(()=>{
      pending=null;
      if (!peers.size) return;
      try {
        const live=[...peers.values()].map(p=>({...p.device,...telemetry(p.frame)}));
        const limit=2*1024*1024-Buffer.byteLength(JSON.stringify({owner,live,ledger:null}));
        const ledger=refresh ? read(live,limit) : undefined;
        const json=JSON.stringify({owner,live,ledger});
        refresh=false;
        for (const p of peers.values()) {
          if (p.bufferedAmount>1024*1024) p.terminate();
          else if (p.readyState===WebSocket.OPEN) p.send(json);
        }
      } catch {
        for (const p of peers.values()) p.close(1011);
      }
    },100);
  }
  app.on('upgrade',(req,socket,head)=>{
    if (req.url!=='/v1/live' || req.headers.origin || !authorized(req) || sockets.clients.size>=32) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(req,socket,head,ws=>{
      ws.last=Date.now();
      ws.on('error',()=>ws.terminate());
      ws.on('pong',()=>{ws.last=Date.now();});
      ws.on('message',(buf,binary)=>{
        try {
          if (binary || Date.now()-(ws.sent||0)<250) throw Error();
          ws.sent=Date.now();
          const msg=JSON.parse(buf);
          if (msg.owner!==owner || !validDevice(msg.device)) throw Error();
          const {id,name}=msg.device;
          if (!ws.device && peers.has(id)) return ws.close(4001,'Device already connected');
          if (ws.device && (ws.device.id!==id || peers.get(id)!==ws)) throw Error();
          ws.frame=telemetry(msg);
          observe({id,name},ws.frame.tasks);
          for (const task of ws.frame.tasks) {delete task.priorSegments;delete task.priorIncomplete;}
          ws.device={id,name};
          peers.set(id,ws);
          changed();
        } catch { ws.close(1008); }
      });
      ws.on('close',()=>{
        if (ws.device && peers.get(ws.device.id)===ws) {
          peers.delete(ws.device.id);
          changed();
        }
      });
    });
  });
  const heartbeat=setInterval(()=>{
    for (const ws of sockets.clients) {
      if (!ws.device || Date.now()-ws.last>25000) ws.terminate();
      else ws.ping();
    }
  },10000);
  heartbeat.unref();
  const expire=setInterval(()=>{if (peers.size) changed();},60000);
  expire.unref();
  app.on('close',()=>{clearInterval(expire);clearInterval(heartbeat);clearTimeout(pending);sockets.close();});
  return {changed};
}
module.exports={attachLive,validSignal};
