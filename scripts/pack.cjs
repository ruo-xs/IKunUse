'use strict';
const { execFileSync } = require('node:child_process');
const { mkdirSync, rmSync, readdirSync } = require('node:fs');
const { resolve } = require('node:path');
process.chdir(resolve(__dirname, '..'));
mkdirSync('dist', { recursive: true });
const file = 'dist/IKunUse.zip';
const code = dir => readdirSync(dir,{withFileTypes:true})
  .filter(entry => entry.isFile() && entry.name.endsWith('.cjs')).map(entry => dir + '/' + entry.name);
const paths = ['.agents/plugins/marketplace.json','plugins/ikunuse/plugin.json','plugins/ikunuse/hooks/hooks.json',
  'plugins/ikunuse/src/desktop.py','plugins/ikunuse/src/windows_follow.py','IKunUse.cmd','test/desktop_smoke.py',
  'deploy/README.md','deploy/Dockerfile','deploy/Dockerfile.dockerignore','deploy/compose.yaml','package-lock.json',
  'plugins/ikunuse/models.json',...code('plugins/ikunuse/src'),'README.md','AUDIT.md','docs/2.0.0-plan.md','docs/2.0.0-issues.md',
  'docs/2.1.0-plan.md','docs/2.1.0-issues.md','docs/2.1.0-research.md','docs/2.2.0-plan.md','docs/2.2.0-verification.md',
  'package.json',...code('scripts'),...code('test')];
rmSync(file, {force:true});
if (process.platform === 'win32') execFileSync('tar.exe', ['-a','-cf',file,...paths]);
else execFileSync('zip',['-qr',file,...paths]);
console.log(resolve(file));
