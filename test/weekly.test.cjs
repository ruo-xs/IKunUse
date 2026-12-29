'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {allocate,windowFor,validWindow}=require('../plugins/ikunuse/src/weekly.cjs');
const {overview}=require('../plugins/ikunuse/src/live.cjs');
const reset=Math.floor(Date.now()/1000)+10;
const at=n=>reset*1000-100000+n*1000;
function turn(session,start,end,opening,closing,tokens) {
  return {session,turn:'1',tokens,ts:at(end),device:session,from:at(start),
    weekly:{start:at(start),end:at(end),opening,closing,reset,progress:[]}};
}

test('同起同止按 token 分摊，整数余量分配与上传顺序无关',()=>{
  const a=turn('a',0,10,80,76,100),b=turn('b',0,10,80,76,300);
  const result=allocate([a,b]);
  assert.deepEqual(allocate([b,a]),result);
  assert.equal(result.shares.a1.units,1000000);
  assert.equal(result.shares.b1.units,3000000);
  const c=turn('c',0,10,80,76,100);
  b.tokens=100;
  assert.deepEqual(allocate([a,b,c]),allocate([c,b,a]));
  assert.equal(allocate([a,b,c]).shares.a1.units,1333334);
});

test('内嵌与交错任务只按重叠时段分摊，完整进度优先，缺失请求回退到均速',()=>{
  const a=turn('a',0,15,80,75,10000),b=turn('b',5,10,79,76,30000);
  const row={...a.weekly,state:'done',sampled:at(0),updated:at(15),startReset:reset,endReset:reset,tokens:a.tokens};
  const points=[{ts:at(5),tokens:3000},{ts:at(10),tokens:5000},{ts:at(15),tokens:2000}];
  a.weekly=windowFor(row,{all:()=>points.slice(0,2)});
  assert.equal(allocate([a,b]).shares.a1.units,2300000);
  a.weekly=windowFor(row,{all:()=>points});
  const result=allocate([a,b]);
  assert.equal(result.shares.a1.units,2428571);
  assert.equal(result.shares.b1.units,2571429);
  assert.equal(result.totals[0].drop,5000000);
  const c=turn('c',0,10,80,77,100),d=turn('d',5,15,79,76,300);
  assert.equal(allocate([d,c]).shares.c1.units,1500000);
  assert.equal(allocate([c,d]).shares.d1.units,2500000);
  assert.equal(windowFor({...row,endReset:reset+604800}),null);
  assert.equal(windowFor({...row,observed:2}),null);
  assert.equal(validWindow({...a.weekly,progress:[[at(6),200],[at(5),300]]},10000),false);
});

test('无人运行、同一时刻冲突、缺快照和回升都不会把已扣额度重复归给任务',()=>{
  const a=turn('a',0,5,80,79,100),b=turn('b',10,15,77,76,100);
  assert.equal(allocate([a,b]).totals[0].unassigned,2000000);
  const c=turn('c',5,10,79,77,100);
  c.weekly=null;
  assert.equal(allocate([a,c,b]).shares.a1.units,1000000);
  assert.equal(allocate([a,{...c,from:at(1)}]).shares.a1.partial,true);
  assert.equal(allocate([a,{...c,from:at(1),tokens:0,observed:0}]).shares.a1.units,1000000);
  const d=turn('d',5,10,78,76,100);
  assert.equal(allocate([a,d]).totals[0].unassigned,4000000);
  const e=turn('e',6,10,80,78,100);
  assert.equal(allocate([a,e]).totals[0].drop,2000000);
  assert.equal(allocate([a,e]).totals[0].unassigned,1000000);
  const f=turn('f',0,5,80,79,100);
  f.weekly.reset++;
  const conflict=allocate([a,f]);
  assert.equal(conflict.shares.a1.units+conflict.shares.f1.units,0);
  assert.ok(conflict.totals.every(p=>p.unassigned===p.drop));
});

test('并发先结束的轮次等待在线设备结算，另一轮结束并补传后解除等待',()=>{
  const a=turn('a',0,5,80,79,100),b=turn('b',1,15,80,76,100);
  const ledger={devices:[],history:[a],weekly:allocate([a])};
  const peer={id:'b',tasks:[{...b,state:'active',started:b.from}]};
  const pending=()=>overview('a',ledger,[peer],{}).weekly.pending;
  assert.deepEqual(pending(),[[b.from,null]]);
  peer.tasks[0].state='done';
  assert.deepEqual(pending(),[[b.from,b.ts]]);
  // The history page can omit a settled turn that the weekly ledger still covers.
  ledger.weekly=allocate([a,b]);
  assert.deepEqual(pending(),[]);
  peer.tasks[0].ts+=1000;
  assert.deepEqual(pending(),[[b.from,b.ts+1000]]);
  peer.tasks[0].ts=b.ts;
  ledger.weekly=allocate([a]);
  ledger.history.push(b);
  assert.deepEqual(pending(),[]);
});

test('退出最近五轮或断线后，已看到的缺失结算保留到对应补传完成',()=>{
  const waiting=new Map();
  const rows=Array.from({length:6},(_,i)=>turn(String(i),i,i+2,80-i,78-i,100));
  const ledger={devices:[],history:[],weekly:allocate([])};
  function read(recent) {
    const tasks=recent.map(r=>({...r,state:'done',started:r.from}));
    return overview('observer',ledger,tasks.length?[{id:'peer',tasks}]:[],{},waiting).weekly.pending;
  }
  assert.equal(read(rows.slice(0,5)).length,5);
  assert.equal(read(rows.slice(1)).length,6);
  ledger.history=rows.slice(1);
  assert.deepEqual(read([]),[[at(0),at(2)]]);
  ledger.history=rows;
  assert.deepEqual(read([]),[]);
});
