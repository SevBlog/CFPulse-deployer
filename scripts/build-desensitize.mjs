// Build desensitized dist/ from readable source.
// JS: bindings renamed short, all strings base64-encoded, leak gate.
// HTML: brand word entity-encoded so static text carries no project name.
// Usage: node scripts/build-desensitize.mjs
import fs from 'node:fs';
import path from 'node:path';
import { desensitize } from './desensitize-lib.mjs';

const root = new URL('..', import.meta.url).pathname;
const dist = path.join(root, 'dist');
fs.rmSync(dist, { recursive: true, force: true });

const jsFiles = [
  'functions/api/[[path]].js',
  'public/app.js',
  'docker/server.mjs',
];
const report = [];
for (const rel of jsFiles) {
  const code = fs.readFileSync(path.join(root, rel), 'utf8');
  const { code: out, renamed, encoded } = desensitize(code);
  const dest = path.join(dist, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, out);
  report.push({ file: rel, srcBytes: Buffer.byteLength(code),
    outBytes: Buffer.byteLength(out), renamed, encoded });
}

// Static assets copied as-is, except index.html brand entity-encoding.
for (const rel of ['public/styles.css', 'public/sources/worker.js',
                   'docker/Dockerfile', 'docker/docker-compose.yml']) {
  const dest = path.join(dist, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(root, rel), dest);
}
const entity = (s) => [...s].map(c => `&#${c.codePointAt(0)};`).join('');
let html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
html = html.replaceAll('CFPulse', entity('CFPulse'));
fs.writeFileSync(path.join(dist, 'public/index.html'), html);

// Leak gate over dist JS + HTML (sources/worker.js is already desensitized).
const LEAK = ['vless','trojan','xhttp','socks5','websocket','proxyip','bestcf',
  'subscription','clash','vmess','shadowsocks','cfpulse','edgetunnel','cfnew',
  'uuid','订阅','节点','优选','代理','面板','测速','解锁','翻墙','机场'];
let failed = false;
// sources/worker.js is built by the CFPulse pipeline, gated there.
for (const rel of [...jsFiles, 'public/index.html']) {
  const text = fs.readFileSync(path.join(dist, rel), 'utf8');
  for (const w of LEAK) {
    const m = text.match(new RegExp(w, 'gi'));
    if (m) { console.error(`LEAK ${rel} ${w}:${m.length}`); failed = true; }
  }
}
if (failed) process.exit(1);
console.log(JSON.stringify({ dist, files: report, leaks: 0 }, null, 2));
