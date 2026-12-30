'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {shortFor,allocateShort,validShort,compactShort}=require('../plugins/ikunuse/src/short.cjs');
const {allocate,progressReader}=require('../plugins/ikunuse/src/weekly.cjs');

const base=1800000000000, reset=base/1000+3600;
const at=seconds=>base+seconds*1000;
const snap=(t,left,expiry=reset)=>({at:at(t),left,reset:expiry});
const samples=(first,last,...samples)=>({opening:first,closing:last,samples});
const run=(start,end,tokens,shortSamples)=>({started:at(start),updated:at(end),tokens,shortSamples});
function turn(session,r,points=[]) {
  const row={...r,session,turn:'t',device:session,observed:0,state:'done',from:r.started,ts:r.updated,until:r.updated};
  const reader={all:()=>points.map(([s,tokens])=>({ts:at(s),tokens}))};
  return {...row,short:shortFor(row,reader)};
}

test('同一对设备的周和 5 小时分摊分别守恒，不重复记轮次',()=>{
  const measured=samples(snap(0,60),snap(120,52));
  const pair=[turn('A',run(0,120,100,measured),[[120,100]]),
              turn('B',run(0,120,300,measured),[[120,300]])];
  for (const row of pair) {
    assert.equal(validShort(row.short,row),true);
    row.weekly={start:base,end:row.ts,reset:reset+86400,opening:80,closing:76,progress:[]};
  }
  assert.deepEqual(Object.values(allocate(pair).shares).map(s=>s.units),[1000000,3000000]);
  const result=allocateShort(pair);
  assert.equal(result.shares.At.units,2000000);
  assert.equal(result.shares.Bt.units,6000000);
  assert.deepEqual(result.totals,[{reset,drop:8000000,unassigned:0}]);
  assert.deepEqual(allocateShort(pair.reverse()),result);
});

test('2.2 采样与运行边界相差 1 / 750 / 2000 毫秒时两个窗口仍分别守恒',()=>{
  for(const delay of [0,1,750,2000]){
    const row=(name,a,b,tokens,opening,closing)=>{
      const first=a+delay/1000,last=b-delay/1000;
      const r=turn(name,run(a,b,tokens,samples(snap(first,opening),snap(last,closing))),[[b-4,tokens]]);
      r.weekly={start:at(first),end:at(last),reset:reset+86400,opening,closing,progress:[[at(b-4),tokens]]};
      return r;
    };
    const rows=[row('A',0,59,10000,80,75),row('B',10,49,30000,79,76)];
    for (const calc of [allocate,allocateShort]) {
      const view=calc(rows);
      const [total]=view.totals;
      assert.equal(total.drop,5000000);
      assert.equal(total.unassigned,delay && calc===allocateShort?2000000:0);
      assert.equal(view.shares.At.units+view.shares.Bt.units+total.unassigned,total.drop);
      assert.deepEqual(calc(rows.slice().reverse()),view);
    }
  }
});

test('同一轮跨 5 小时重置，保留两期可见降幅，空档不相减或重复计算 token',()=>{
  const next=reset+18000;
  const measured=samples(snap(0,60),snap(4800,96,next),snap(1200,58),snap(4200,99,next));
  const row=turn('A',run(0,4800,480,measured),[[1200,120],[4200,300],[4800,60]]);
  assert.deepEqual(row.short.runs[0].windows.map(w=>w.tokens),[120,60]);
  const result=allocateShort([row]);
  assert.equal(result.shares.At.units,5000000);
  assert.equal(result.shares.At.partial,true);
  assert.deepEqual(result.shares.At.periods.map(p=>[p.reset,p.units]),[[reset,2000000],[next,3000000]]);
  const onlyEdges=turn('B',run(0,4800,300,samples(snap(0,60),snap(4800,96,next))));
  const sparse=allocateShort([onlyEdges]);
  assert.equal(sparse.shares.Bt.unavailable,true);
  assert.equal(sparse.shares.Bt.opening,60);
  assert.equal(sparse.shares.Bt.closing,96);
  assert.deepEqual(sparse.totals,[]);
});

test('长任务跨两次重置，第二期并发与第三期缺证只影响各自周期',()=>{
  const next=reset+18000,third=next+18000;
  const a=turn('A',run(0,22800,2280,samples(snap(0,60),snap(22800,81,third),
    snap(1200,58),snap(4200,99,next),snap(4800,96,next),snap(22200,85,third))));
  const b=turn('B',run(4200,4800,60,samples(snap(4200,99,next),snap(4800,96,next))));
  const c=turn('C',run(22400,22500,2));
  const out=allocateShort([a,b,c]);
  assert.deepEqual(out.shares.At.periods.map(p=>[p.reset,p.units]),
    [[reset,2000000],[next,1500000],[third,0]]);
  assert.equal(out.shares.Bt.units,1500000);
  assert.deepEqual(out.totals.map(s=>[s.drop,s.unassigned]),[[2000000,0],[3000000,0],[4000000,4000000]]);
  assert.deepEqual(allocateShort([c,b,a]),out);
  assert.equal(allocateShort([a,b]).shares.At.units,7500000);
});

test('同段首末缺口不让并发者独占，真正暂停期间他人可结算',()=>{
  const a=turn('A',run(0,900,90,samples(snap(300,78),snap(600,76))));
  const b=turn('B',run(0,240,10,samples(snap(0,80),snap(240,78))));
  const c=turn('C',run(700,900,10,samples(snap(700,76),snap(900,74))));
  const result=allocateShort([a,b,c]);
  assert.equal(result.shares.Bt.units,0);
  assert.equal(result.shares.Ct.units,0);
  assert.equal(result.shares.At.units,2000000);
  assert.equal(result.totals[0].unassigned,4000000);
  const resumed=turn('D',{...run(0,900,20),parts:[b,c]});
  const inside=turn('E',run(300,600,10,samples(snap(300,78),snap(600,76))));
  const out=allocateShort([resumed,inside]);
  assert.equal(out.shares.Dt.units,4000000);
  assert.equal(out.shares.Et.units,2000000);
  assert.equal(out.totals[0].unassigned,0);
});

test('服务端拒绝窗口错位、重复、矛盾端点、超额进度及不在基础运行时段内的证据',()=>{
  const row=turn('A',run(0,90,90,samples(snap(0,100),snap(90,0))),[[20,20],[90,70]]);
  assert.equal(allocateShort([row]).shares.At.units,100000000);
  for (const change of [
    (r,w)=>w.reset+=18000,(r,w)=>w.tokens++,(r,w)=>w.progress=[[w.start,1]],
    (r,w)=>w.tokens--,
    (r,w)=>w.progress=[[w.end-1,100]],(r,w)=>w.progress=[[w.end-1,3],[w.end-2,5]],
    (r,w)=>w.source='unknown',(r,w)=>w.raw='forbidden',(r,w)=>w.parts=[w],
    (r,w)=>{r.start++;w.start++;r.opening.at++},
    (r,w)=>{r.end--;w.end--;r.closing.at--},
    (r,w)=>w.openFrom=r.start-1,
    r=>r.start--,r=>r.end++,r=>r.opening.extra='forbidden',
    r=>r.opening.left=30,r=>r.closing.reset+=1,r=>r.tokens+=1,
    (r,w)=>{w.start++;w.opening=90;r.opening.left=60;},
    (r,w)=>{w.end--;w.closing=30;r.closing.left=52;},
    (r,w)=>r.windows.push(w),
    (r,w)=>{w.tokens=10;w.progress=[];w.end-=20000;r.windows.push({...w,start:w.end+5000,end:r.end,opening:100})}
  ]){
    const s=structuredClone(row.short);
    change(s.runs[0],s.runs[0].windows[0]);
    assert.equal(validShort(s,row),false,change.toString());
  }
  const compact=compactShort(row.short);
  assert.equal(validShort(compact,row),true);
  assert.equal(compact.runs[0].windows[0].average,true);
  assert.equal(row.short.runs[0].windows[0].progress.length,1);
});

test('缺失短额度或余额回升阻止降幅转嫁给重叠设备',()=>{
  const good=turn('A',run(0,120,120,samples(snap(0,60),snap(120,54))));
  for (const measured of [null,
      samples(snap(0,60),snap(120,54),snap(50,52)),
      samples(snap(0,60),snap(120,54),snap(40,58),snap(40,59)),
      samples(snap(0,60,null),snap(120,54,null))]){
    const uncertain=turn('B',run(0,120,110,measured));
    const result=allocateShort([uncertain,good]);
    assert.equal(result.shares.At.units,0);
    assert.equal(result.totals[0].unassigned,6000000);
    assert.equal(result.shares.At.partial,true);
  }
});

test('迟到进度证明响应早于起始或晚于终点时，拒绝用均速掩盖矛盾',()=>{
  for (const points of [[[5,10],[60,80]],[[50,10],[95,80]]]) {
    const row=turn('A',run(0,100,90,samples(snap(10,65),snap(90,61))),points);
    assert.equal(allocateShort([row]).shares.At.unavailable,true);
  }
});

test('保留 512 个精确中间点，超限保留额度边界并标为均速',()=>{
  for (const n of [512,513]) {
    const points=Array.from({length:n+1},(_,i)=>[i+1,1]);
    const row=turn('A',run(0,n+1,n+1,samples(snap(0,60),snap(n+1,55))),points);
    const w=row.short.runs[0].windows[0];
    assert.equal(w.average,n===513?true:undefined);
    assert.equal(w.progress.length,n===513?0:512);
    assert.equal(allocateShort([row]).shares.At.units,5000000);
  }
});

test('进度点超过数据库读取上限仍核对最后响应，拒绝把后续请求分给过早的终点',()=>{
  const {DatabaseSync}=require('node:sqlite'),db=new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE attempts(turn TEXT,ts INTEGER,tokens INTEGER)');
    const put=db.prepare('INSERT INTO attempts VALUES(?,?,1)');
    for(let i=0;i<577;i++) put.run('s',base+10+i);
    const read=progressReader(db);
    const r={...run(0,10,578,samples(snap(0,100),snap(8,90))),scope:'s',state:'done'};
    put.run('s',at(9));
    assert.deepEqual(shortFor(r,read).runs[0].windows,[]);
    r.shortSamples.closing=snap(10,90);
    assert.equal(shortFor(r,read).runs[0].windows[0].average,true);
    db.exec("ALTER TABLE attempts ADD COLUMN request TEXT");
    db.prepare("UPDATE attempts SET request='a' WHERE ts=?").run(at(9));
    r.shortSamples.closing=snap(8,90);
    r.shortSamples.late={a:[at(7),1]};
    assert.equal(shortFor(r,read).runs[0].windows[0].average,true);
    r.shortSamples.late={a:[at(7),2]};
    assert.deepEqual(shortFor(r,read).runs[0].windows,[]);
  } finally {db.close();}
});
