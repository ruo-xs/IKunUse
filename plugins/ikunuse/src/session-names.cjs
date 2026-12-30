'use strict';
const fs=require('node:fs');
const {join,dirname}=require('node:path');
const {key,ownerKey,cutoff}=require('./meter.cjs');

const indexFile=dir=>join(dirname(dir),'session_index.jsonl');

function indexStamp(dir) {
  try {
    const file=fs.statSync(indexFile(dir));
    return file.mtimeMs+':'+file.size;
  } catch { return null; }
}

// Stream large indexes without splitting UTF-8 characters or retaining unrelated lines.
function* indexLines(dir) {
  const file=indexFile(dir);
  const {size}=fs.statSync(file);
  if (!size) return;
  const fd=fs.openSync(file,'r');
  try {
    const block=Buffer.allocUnsafe(Math.min(size,256*1024));
    const decoder=new TextDecoder();
    let tail='';
    for (let pos=0;pos<size;) {
      const n=fs.readSync(fd,block,0,Math.min(block.length,size-pos),pos);
      if (!n) break;
      pos+=n;
      const lines=(tail+decoder.decode(block.subarray(0,n),{stream:pos<size})).split('\n');
      tail=lines.pop().slice(0,65537);
      yield* lines;
    }
    yield tail;
  } finally { fs.closeSync(fd); }
}

// Only resolve sessions already selected by the account-filtered local ledger.
// Codex's thread_name is the display name. The separate threads.title can be prompt text.
function sessionNames(dir,rows) {
  const wanted=new Set(rows.map(r=>r.session));
  const names={};
  if (!wanted.size) return names;
  try {
    for (const line of indexLines(dir)) {
      if (!line || line.length>65536) continue;
      let entry;
      try { entry=JSON.parse(line); } catch { continue; }
      if (typeof entry?.id!=='string' || typeof entry.thread_name!=='string') continue;
      const id=key([entry.id]);
      if (!wanted.has(id)) continue;
      const name=entry.thread_name.replace(/[\s\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/gu,' ').trim();
      if (name) names[id]=name;
      else delete names[id];
    }
  } catch { return {}; }
  // Give identical names a stable ordinal independent of the current activity order.
  const groups=Map.groupBy(Object.keys(names),id=>names[id]);
  for (const [name,ids] of groups) if (ids.length>1) {
    let i=0;
    for (const id of ids.sort()) {
      do { names[id]=(++i)+' · '+name; } while (groups.has(names[id]));
    }
  }
  return names;
}

function historyNames(dir,account) {
  const owner=ownerKey(account);
  if (!owner || account.mismatch) return {};
  try {
    const {DatabaseSync}=require('node:sqlite');
    const db=new DatabaseSync(join(dir,'meter.sqlite'),{readOnly:true});
    try {
      const rows=db.prepare('SELECT DISTINCT session FROM history WHERE owner=? AND ts>=?').all(owner,cutoff(dir));
      return sessionNames(dir,rows);
    } finally { db.close(); }
  } catch { return {}; }
}

module.exports={sessionNames,indexStamp,historyNames};
