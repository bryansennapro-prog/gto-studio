// Gera as situações de cash 100bb da Biblioteca a partir da solução pré-flop (preflop.json do workflow preflop.yml):
// as linhas mais frequentes que chegam ao flop, com o range de cada jogador (peso por mão), o pote e o stack da linha.
// Uso: node deploy/preflop/presets.mjs <preflop.json> [cobertura=0.9] [máximo=20]
// Reescreve os blocos <cash> de static/index.html (PRESETS e TABLES) e as situações de cash de deploy/library/spots.json
// (com "wide" para todas: 186 flops, divididos em máquinas pelo custo de cada tipo de pote).
import { readFileSync, writeFileSync } from 'node:fs';

const [file, coverArg, maxArg] = process.argv.slice(2);
if (!file) { console.error('uso: node deploy/preflop/presets.mjs <preflop.json> [cobertura] [máximo]'); process.exit(1); }
const sol = JSON.parse(readFileSync(file, 'utf8'));
const cover = Number(coverArg) || 0.9, max = Number(maxArg) || 20;
const html = new URL('../../static/index.html', import.meta.url), specFile = new URL('../library/spots.json', import.meta.url);

const num = (x) => String(Math.round(x * 100) / 100).replace('.', ',');
const range = (w) => sol.hands.map((h, k) => w[k] >= 0.995 ? h : w[k] >= 0.005 ? h + ':' + w[k].toFixed(3) : '').filter(Boolean).join(',');
const total = sol.groups.reduce((s, g) => s + g.prob, 0);
const chosen = [];
let acc = 0;
for (const g of sol.groups) {
  if (acc >= cover * total || chosen.length >= max) break;
  chosen.push(g);
  acc += g.prob;
}

const presets = chosen.map(g => {
  const [oop, ip] = g.key.split('-'), b = g.best;
  const acts = b.hist.map(x => x.split(':')).filter(([s, a]) => a !== 'F' && (s === oop || s === ip));
  const raises = b.hist.map(x => x.split(':')).filter(([, a]) => a !== 'F' && a !== 'C');
  const last = raises.at(-1)[0], caller = last === oop ? ip : oop;
  const name = g.ctx === 'srp' ? `${raises[0][0]} open vs ${caller} call (pote simples)`
    : `${last} ${g.ctx === '3bet' ? '3-bet' : '4-bet'} vs ${caller} call (pote ${g.ctx === '3bet' ? '3-bet' : '4-bet'})`;
  const pre = acts.map(([s, a]) => [s, a === 'C' ? 'Call' : a === 'A' ? 'All-in' : 'Raise ' + num(Number(a.slice(1)))]);
  return { name, ctx: g.ctx, prob: g.prob, pot: b.pot, stack: b.stack, oop, ip, oopRange: range(b.oop), ipRange: range(b.ip), pre };
});

// index.html: blocos entre // <cash> e // </cash>
let page = readFileSync(html, 'utf8');
const eol = page.includes('\r\n') ? '\r\n' : '\n';
const block = (tag, body) => {
  const re = new RegExp('(\\s*// <' + tag + '>[^\\n]*\\n)[\\s\\S]*?(\\n\\s*// </' + tag + '>)');
  if (!re.test(page)) throw new Error('marcador ' + tag + ' não encontrado em static/index.html');
  page = page.replace(re, (m, a, b) => a + body + b);
};
block('cash', presets.map(p => `  { group: CASH, name: '${p.name}', pot: ${p.pot}, stack: ${p.stack},${eol}    oop: '${p.oopRange}',${eol}    ip: '${p.ipRange}' },`).join(eol));
block('cash-mesas', presets.map(p => `  '${p.name}': { depth: 100, oopSeat: '${p.oop}', ipSeat: '${p.ip}', pre: [${p.pre.map(([s, a]) => `['${s}', '${a}']`).join(', ')}] },`).join(eol));
writeFileSync(html, page);

// spots.json: troca as situações de cash (as que terminam em "(pote …)") e põe todas com 186 flops
const spec = JSON.parse(readFileSync(specFile, 'utf8'));
const isCash = (n) => /\(pote [^)]+\)$/.test(n);
const oldCash = spec.presets.filter(isCash);
spec.presets = [...spec.presets.filter(n => !isCash(n)), ...presets.map(p => p.name)];
const parts = { srp: 6, '3bet': 2, '4bet': 1 };
spec.wide.presets = Object.fromEntries(presets.map(p => [p.name, parts[p.ctx]]));
// Spots de cash salvos antes da impressão digital dos ranges são resolvidos de novo (os ranges mudaram).
spec.refresh = [...new Set([...(spec.refresh || []), ...oldCash.filter(n => presets.some(p => p.name === n))])];
writeFileSync(specFile, JSON.stringify(spec, null, 2) + '\n');

console.log(`${presets.length} situações de cash, ${(100 * acc / total).toFixed(1)}% das mãos que chegam ao flop (ciclo ${sol.cycle}):`);
for (const p of presets) console.log(`  ${(100 * p.prob / total).toFixed(1).padStart(5)}%  ${p.name}  (pote ${p.pot}, stack ${p.stack})`);
