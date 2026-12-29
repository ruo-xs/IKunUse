'use strict';
const { count,retention } = require('../plugins/ikunuse/src/meter.cjs');
const { hex } = require('../plugins/ikunuse/src/sync.cjs');

// Live frames are ephemeral. Only the existing verified HTTPS ledger can change totals.
function telemetry(msg) {
  if (!Array.isArray(msg.tasks) || msg.tasks.length>64 ||
      (msg.left!==null && !(Number.isFinite(msg.left) && msg.left>=0 && msg.left<=100))) throw Error();
  const tasks=msg.tasks.map(({session,turn,tokens,used,capacity,ts,state,started})=>{
    if (![session,turn].every(id=>typeof id==='string' && hex.test(id)) ||
        ![tokens,used,capacity].every(n=>n===null || count(n)!==null) ||
        count(ts)===null || ts>Date.now()+300000 || !['active','done','interrupted'].includes(state)) throw Error();
    if (started!=null && (!count(started) || started>ts)) throw Error();
    return {session,turn,tokens,used,capacity,ts,state,started:started>=Date.now()-retention?started:null};
  });
  return {left:msg.left,tasks:tasks.filter(r=>r.ts>=Date.now()-retention)};
}

function attachLive(app,owner,authorized,validDevice,read) {
  const { WebSocketServer,WebSocket }=require('ws');
  const sockets=new WebSocketServer({noServer:true,maxPayload:32768,perMessageDeflate:false});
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
        const ledger=refresh ? read() : undefined;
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
          const first=ws.device?.name!==name;
          ws.device={id,name};
          peers.set(id,ws);
          changed(first);
        } catch { ws.close(1008); }
      });
      ws.on('close',()=>{
        if (ws.device && peers.get(ws.device.id)===ws) {
          peers.delete(ws.device.id);
          changed(false);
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
module.exports={attachLive};
