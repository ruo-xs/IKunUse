'use strict';
// The cloud host only needs the combined account/workspace digest, never a Codex login.
const { initOwner,server }=require('./hub.cjs');
const dir='/data';
if (process.argv[2]==='init') {
  initOwner(dir,process.argv[3],process.argv[4],8743);
} else {
  const {app,port}=server(dir);
  app.listen(port,'0.0.0.0',()=>console.log('IKunUse hub listening',port));
}
