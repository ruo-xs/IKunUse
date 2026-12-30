'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {allocate,windowFor,validWindow,legacyWindow,progressReader}=require('../plugins/ikunuse/src/weekly.cjs');

const base=1740000000000, reset=base/1000+86400;
const at=t=>base+t;
function segment(start,end,opening,closing,tokens) {
  return {sampled:at(start),updated:at(end),opening,closing,startReset:reset,endReset:reset,tokens};
}
function task(session,row,requests=[]) {
  const points=requests.map(([t,tokens])=>({ts:at(t),tokens}));
  const weekly=windowFor({state:'done',...row},{all:()=>points});
  return {session,turn:'t',device:session,tokens:row.tokens,from:row.sampled,ts:row.updated,weekly};
}
const units=rows=>Object.fromEntries(Object.entries(allocate(rows).shares).map(([k,v])=>[k,v.units]));

test('矛盾终点只差一毫秒或真实查询时间重叠时降幅均待核对，正常短任务独立记账',()=>{
  const a=task('A',segment(0,900000,80,80,10000));
  for (const offset of [-1,0,1,2000,4600]) {
    const b=task('B',{...segment(300000,900000+offset,80,76,30000),
      ...(offset>2000 ? {closeFrom:at(899999)} : {})});
    const result=allocate([a,b]);
    assert.deepEqual(result.totals,[{reset,drop:4000000,unassigned:4000000}]);
    assert.ok(result.shares.At.partial && result.shares.Bt.partial);
    assert.deepEqual(allocate([b,a]),result);
  }
  const x=task('X',segment(0,20,80,78,100)),y=task('Y',segment(21,60,78,75,300));
  assert.deepEqual(units([x,y]),{Xt:2000000,Yt:3000000});
  const outer=task('A',segment(0,15000,80,76,10000)),inner=task('B',segment(1000,8000,79,79,30000));
  assert.deepEqual(units([outer,inner]),{At:4000000,Bt:0});
  const c=task('C',segment(0,900001,80,76,30000));
  const d=task('D',segment(0,900000,80,76,10000));
  assert.equal(allocate([c,d]).totals[0].unassigned,0);
});

test('余额回升时只冻结相交的不可靠降幅，同刻起点分歧不能冒充未见下降',()=>{
  const b=task('B',segment(300000,600000,79,76,30000));
  const a=task('A',segment(0,900000,80,80,10000));
  const result=allocate([a,b]);
  assert.equal(result.totals[0].unassigned,4000000);
  assert.ok(result.shares.At.partial && result.shares.Bt.partial);
  const c=task('C',segment(0,900000,80,78,10000));
  assert.equal(allocate([c,b]).shares.Ct.units,1000000);
  const d=task('D',segment(0,900000,78,78,30000));
  assert.ok(allocate([c,d]).shares.Ct.partial);
});

test('两个近似周重置不能重复领取同一降幅，真正下一周仍可独立记账',()=>{
  const a=task('A',segment(0,10000,80,76,10000));
  for (const delta of [1,5]) {
    const b=task('B',{...segment(10001,20000,80,76,30000),startReset:reset+delta,endReset:reset+delta});
    const result=allocate([a,b]);
    assert.equal(result.totals.length,1);
    assert.equal(result.totals[0].drop,4000000);
    assert.deepEqual(allocate([b,a]),result);
  }
  const c=task('C',{...segment(604800000,604810000,80,76,30000),startReset:reset+604800,endReset:reset+604800});
  assert.deepEqual(units([a,c]),{At:4000000,Ct:4000000});
});

test('多个运行段独立插值，A 暂停期间只有 B 获取降幅。缺失段快照阻止转嫁',()=>{
  const parts=[segment(0,300000,80,79,5000),segment(600000,900000,76,75,5000)];
  const resumed=()=>task('A',{...segment(0,900000,80,75,10000),parts},[[240000,5000],[840000,5000]]);
  const a=resumed(),b=task('B',segment(360000,540000,79,76,30000),[[480000,30000]]);
  assert.deepEqual(units([a,b]),{At:2000000,Bt:3000000});
  assert.deepEqual(allocate([a,b]).shares.At.segments,parts.map(p=>[p.sampled,p.updated]));
  assert.equal(legacyWindow(a.weekly),null);
  const changed=p=>({...a.weekly,parts:[a.weekly.parts[0],{...a.weekly.parts[1],...p}]});
  for(const patch of [{start:at(1)},{tokens:4999},{extra:'denied'},{parts:[]}])
    assert.equal(validWindow(changed(patch),10000),false);
  parts[1].sampled=null;
  const invalid=resumed();
  assert.equal(invalid.weekly,null);
  assert.equal(allocate([invalid,b]).shares.Bt.units,0);
  assert.ok(allocate([invalid,b]).shares.Bt.partial);
});

test('同消耗在重叠区外拆成 17 次或同毫秒响应仍保留关键进度',()=>{
  const b=task('B',segment(5000,10000,79,76,30000));
  const run=points=>task('A',segment(0,15000,80,75,10000),points);
  const first=[[5000,9840],[10000,10]];
  const tail=Array.from({length:15},(_,i)=>[10100+i*330,10]);
  const many=run([...first,...tail]);
  assert.equal(many.weekly.progress.length,17);
  for (const a of [many,run([...first,[15000,150]]),run([[5000,4900],[5000,4940],first[1],...tail])]) {
    assert.deepEqual(units([a,b]),{At:2001000,Bt:2999000});
    assert.deepEqual(a.weekly.progress[0],[at(5000),9840]);
  }
  const old=legacyWindow(many.weekly);
  assert.ok(old===null || old.progress.length<=16);
  const incomplete=run(first);
  assert.equal(allocate([b,incomplete]).shares.At.average,true);
  const huge=task('H',segment(0,15000,80,75,513),Array.from({length:513},(_,i)=>[i+1,1]));
  assert.equal(huge.weekly,null);
  assert.ok(allocate([huge,b]).shares.Bt.partial);
});

test('采样时间以额度返回为准，拒绝越界时间、额外字段及错误进度，旧协议只发送白名单',()=>{
  const a=task('A',{...segment(0,9000,80,76,100),openFrom:at(-200),ended:at(8000),closeFrom:at(7500),source:'live'},[[5000,100]]);
  assert.equal(a.weekly.end,at(8000));
  assert.equal(a.weekly.closeFrom,at(7500));
  const old={start:at(0),end:at(8000),opening:80,closing:76,reset,progress:[[at(5000),100]]};
  assert.deepEqual(legacyWindow(a.weekly),old);
  assert.ok(validWindow(old,100));
  for (const patch of [{extra:'denied'},{source:'not-a-source'},{closeFrom:at(8001)},{openFrom:at(1)},
      {progress:[[at(5000),101]]},{progress:[[at(4100),20],[at(4100),30]]},{parts:{}},{tokens:100}])
    assert.equal(validWindow({...a.weekly,...patch},100),false);
});

test('查询过晚或日志快照早于请求时不归属，真实同毫秒响应可合并且不掩盖空记录',()=>{
  const {DatabaseSync}=require('node:sqlite');
  const db=new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE attempts(turn TEXT,ts INTEGER,tokens INTEGER)');
    const insert=db.prepare('INSERT INTO attempts VALUES(?,?,?)');
    const read=progressReader(db);
    const row={...segment(0,9000,80,78,300),scope:'s',state:'done'};
    insert.run('s',at(1000),100);
    insert.run('s',at(1000),200);
    assert.deepEqual(windowFor(row,read).progress,[[at(1000),300]]);
    assert.equal(windowFor({...row,sampled:at(1200)},read),null);
    assert.equal(windowFor({...row,ended:at(500),source:'log'},read),null);
    insert.run('s',at(1000),null);
    assert.ok(windowFor(row,read).average);
  } finally { db.close(); }
});

test('恢复时实际增量为零可保留此前段，缺失增量及超段数不伪造观察值',()=>{
  const first=segment(0,5000,80,79,100),last=segment(10000,15000,78,78,0);
  const resumed=parts=>task('A',{...segment(0,15000,80,78,100),parts});
  const a=resumed([first,last]);
  assert.ok(a.weekly.average);
  assert.deepEqual(units([a]),{At:1000000});
  assert.equal(resumed([first,{...last,tokens:null}]).weekly,null);
  const many=n=>task('A',{...segment(0,1000*n-500,80,80,n),
    parts:Array.from({length:n},(_,i)=>segment(1000*i,1000*i+500,80,80,1))});
  assert.equal(many(64).weekly.parts.length,64);
  assert.equal(many(65).weekly,null);
});

test('混合重置、缺快照和交叠下逐周期守恒，倒序上报得到相同结果',()=>{
  let seed=77;
  const next=n=>(seed=(Math.imul(seed,1664525)+1013904223)>>>0)%n;
  for (let round=0;round<300;round++) {
    const tasks=Array.from({length:1+next(10)},(_,i)=>{
      const start=next(100000),end=start+next(15000)+1,opening=60+next(40);
      const period=reset+next(8);
      const r=task(String(i),{...segment(start,end,opening,opening-next(20),1+next(100000)),
        startReset:period,endReset:period});
      if (!next(7)) r.weekly=null;
      return r;
    });
    const result=allocate(tasks);
    assert.deepEqual(allocate(tasks.reverse()),result);
    for (const total of result.totals) {
      const same=Object.values(result.shares).filter(s=>s.reset===total.reset);
      assert.ok(same.every(s=>Number.isInteger(s.units) && s.units>=0));
      assert.ok(total.drop<=100e6 && total.unassigned>=0);
      assert.equal(same.reduce((n,s)=>n+s.units,total.unassigned),total.drop);
    }
  }
});
