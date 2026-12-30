// Build-time desensitization (CFPilot-style): readable source stays,
// dist product has zero sensitive words / zero Chinese in JS static text.
import { parse } from '@babel/parser';
import traverseModule from '@babel/traverse';
import generateModule from '@babel/generator';
import * as t from '@babel/types';

const traverse = traverseModule.default?.default || traverseModule.default || traverseModule;
const generate = generateModule.default?.default || generateModule.default || generateModule;

const SRC = process.argv[2] || new URL('../../proactivity/cfpulse/worker.js', import.meta.url).pathname;
const OUT = process.argv[3] || new URL('../../your_files/cfpulse-obfuscated/worker.js', import.meta.url).pathname;

const LEAK = ['vless','trojan','xhttp','socks5','websocket','proxyip','bestcf',
  'subscription','clash','vmess','shadowsocks','cfpulse','edgetunnel','cfnew','uuid',
  '订阅','节点','优选','代理','面板','测速','解锁','翻墙','机场'];
const leakRe = new RegExp(LEAK.join('|'), 'i');
const chineseRe = /[\u3400-\u9fff\uf900-\ufaff]/;
const isSensitiveName = (name) =>
  leakRe.test(name) || chineseRe.test(name) || /^[A-Z][A-Z0-9_]{2,}$/.test(name);

export function desensitize(code) {
const ast = parse(code, { sourceType: 'module' });

// ---- 1. Rename bindings to short unique names ----
const FIRST = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ$_';
const REST = FIRST + '0123456789';
const RESERVED = new Set(['do','if','in','of','for','let','new','try','var','case','else','enum','eval','false','null','this','true','void','with','yield','await','break','catch','class','const','super','throw','while','delete','export','import','return','switch','typeof','default','extends','finally','continue','debugger','function','arguments','instanceof','_d']);
function shortName(i) {
  let n = FIRST[i % FIRST.length]; i = Math.floor(i / FIRST.length);
  while (i > 0) { i--; n += REST[i % REST.length]; i = Math.floor(i / REST.length); }
  return n;
}
const bindings = new Set();
traverse(ast, { enter(p) { for (const b of Object.values(p.scope.bindings)) bindings.add(b); } });
// Two-pass rename: sequential renaming straight to short names collides
// with not-yet-renamed original short bindings (a/b/we...), capturing
// references and causing TDZ ReferenceErrors at runtime. First move
// every binding to a unique temp name, then assign short names (all
// targets unique and no original binding still holds one).
let renamed = 0;
const exportedNames = new Set();
traverse(ast, { ExportNamedDeclaration(p){ if(p.node.declaration?.id) exportedNames.add(p.node.declaration.id.name); if(p.node.declaration?.declarations) for(const d of p.node.declaration.declarations) if(d.id?.name) exportedNames.add(d.id.name); for(const s of p.node.specifiers||[]) if(s.local?.name) exportedNames.add(s.local.name); } });
const bindingList = [...bindings].filter(b => !exportedNames.has(b.identifier.name));
bindingList.forEach((b, i) => {
  try { b.scope.rename(b.identifier.name, `__cfp_r${i}`); }
  catch (e) { console.warn('temp rename skipped:', b.identifier.name, e.message); }
});
let idx = 0;
for (const b of bindingList) {
  let name;
  do { name = shortName(idx++); } while (RESERVED.has(name));
  try { b.scope.rename(b.identifier.name, name); renamed++; }
  catch (e) { console.warn('rename skipped:', b.identifier.name, e.message); }
}

// ---- helpers ----
// Deterministic de-fingerprint (2026-12-30): decoder renamed
// __sfx -> _d (no shared literal with CFPilot), strings XORed
// with a fixed key byte before base64 so bulk atob does not
// recover plaintext. Fixed name/key keeps builds reproducible
// (md5 sync verification across instances/repos still works).
const XOR_KEY = 0x5a;
const b64 = (s) => Buffer.from(Buffer.from(s, 'utf8').map((b) => b ^ XOR_KEY)).toString('base64');
let encoded = 0;
function encExpr(s) {
  encoded++;
  const e = b64(s);
  if (leakRe.test(e) && s.length > 1) { // avoid accidental leak substring in b64; recurse so halves are rechecked
    const mid = Math.floor(s.length / 2);
    return t.binaryExpression('+', encExpr(s.slice(0, mid)), encExpr(s.slice(mid)));
  }
  return t.callExpression(t.identifier('_d'), [t.stringLiteral(e)]);
}

// ---- 2. Sensitive globals -> globalThis[_d()] ----
traverse(ast, {
  ReferencedIdentifier(p) {
    const name = p.node.name;
    if (!isSensitiveName(name)) return;
    if (p.scope.getBinding(name)) return; // local binding, already renamed
    if (p.parentPath.isMemberExpression() && p.parent.property === p.node && !p.parent.computed) return;
    if (p.parentPath.isObjectProperty() && p.parent.key === p.node && !p.parent.computed && !p.parent.shorthand) return;
    p.replaceWith(t.memberExpression(t.identifier('globalThis'), encExpr(name), true));
    p.skip();
  },
});

// ---- 3. Member properties / object & class keys ----
traverse(ast, {
  'MemberExpression|OptionalMemberExpression'(p) {
    const prop = p.node.property;
    if (!p.node.computed && t.isIdentifier(prop) && isSensitiveName(prop.name)) {
      p.node.property = encExpr(prop.name);
      p.node.computed = true;
    }
  },
  'ObjectProperty|ObjectMethod|ClassMethod|ClassProperty'(p) {
    const key = p.node.key;
    if (p.node.computed) return;
    const name = t.isIdentifier(key) ? key.name : t.isStringLiteral(key) ? key.value : null;
    if (name == null || !isSensitiveName(name)) return;
    if (p.node.shorthand) p.node.shorthand = false;
    p.node.key = encExpr(name);
    p.node.computed = true;
  },
});

// ---- 4. All string literals, template literals, regex ----
traverse(ast, {
  StringLiteral(p) {
    const parent = p.parent;
    if (t.isImportDeclaration(parent) || t.isExportAllDeclaration(parent) ||
        t.isExportNamedDeclaration(parent) && parent.source === p.node) return;
    if (t.isDirectiveLiteral(p.node)) return;
    // keys already handled above if sensitive; encode remaining key strings too
    if ((t.isObjectProperty(parent) || t.isObjectMethod(parent) ||
         t.isClassMethod(parent) || t.isClassProperty(parent)) && parent.key === p.node) {
      if (!parent.computed) { parent.key = encExpr(p.node.value); parent.computed = true; p.skip(); }
      return;
    }
    if (parent.type === 'ImportAttribute') return;
    p.replaceWith(encExpr(p.node.value));
    p.skip();
  },
  TemplateLiteral(p) {
    if (t.isTaggedTemplateExpression(p.parent)) return; // handled below if any
    const parts = [];
    p.node.quasis.forEach((q, i) => {
      const raw = q.value.cooked ?? q.value.raw;
      if (raw) parts.push(encExpr(raw));
      if (i < p.node.expressions.length) parts.push(p.node.expressions[i]);
    });
    let expr = parts.length ? parts[0] : encExpr('');
    for (let i = 1; i < parts.length; i++) expr = t.binaryExpression('+', expr, parts[i]);
    p.replaceWith(expr);
    // do not skip: expressions inside may contain literals to encode
  },
  TaggedTemplateExpression(p) {
    // Convert tag`...` to tag(_d(parts), ...exprs) is unsafe in general;
    // fail loudly so it gets handled explicitly.
    throw new Error('tagged template found, needs explicit handling');
  },
  RegExpLiteral(p) {
    p.replaceWith(t.newExpression(t.identifier('RegExp'),
      [encExpr(p.node.pattern), t.stringLiteral(p.node.flags || '')]));
    p.skip();
  },
});

// ---- 5. Inject cached decoder after imports ----
const decoder = parse(
  'const _d=(()=>{const m=new Map(),t=new TextDecoder();' +
  'return s=>{let v=m.get(s);if(v===undefined){' +
  'v=t.decode(Uint8Array.from(atob(s),c=>c.charCodeAt(0)^90));m.set(s,v);}return v;};})();',
  { sourceType: 'module' }).program.body[0];
let insertAt = 0;
while (insertAt < ast.program.body.length && t.isImportDeclaration(ast.program.body[insertAt])) insertAt++;
ast.program.body.splice(insertAt, 0, decoder);

// ---- 6. Generate compact, leak gate, reparse ----
const out = generate(ast, { compact: true, comments: false }).code + '\n';
parse(out, { sourceType: 'module' }); // syntax re-check
const leaks = [];
for (const w of LEAK) {
  const m = out.match(new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'));
  if (m) leaks.push(`${w}:${m.length}`);
}
const zh = out.match(/[\u3400-\u9fff\uf900-\ufaff]/g);
if (zh) leaks.push(`中文字符:${zh.length}`);
if (leaks.length) throw new Error('LEAK GATE FAILED: ' + leaks.join(' '));
return { code: out, renamed, encoded };
}
