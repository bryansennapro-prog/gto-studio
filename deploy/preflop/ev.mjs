// Ciclo do solver pré-flop com o valor pós-flop medido pelo solver (.github/workflows/preflop.yml).
//
//   node deploy/preflop/ev.mjs plano <preflop.json> <pasta> [flops] [máquinas]
//     Para cada linha pré-flop que chega ao flop (grupo), monta as tarefas do preflop_ev: os ranges da solução
//     atual × flops representativos. Cada mão que ainda decidia entra com peso mínimo, para ter o EV dela também.
//     Escreve <pasta>/grupos.json e <pasta>/tarefas-<n>.json; imprime a lista de partes (matriz do workflow).
//
//   node deploy/preflop/ev.mjs juntar <pasta> <resultados> <equity.bin> <estado-anterior.json|-> <estado-novo.json>
//     Realização de cada mão = EV médio nos flops ÷ (equity contra o range × pote), com a mesma tabela de equity
//     do solve.mjs, de modo que, com os mesmos ranges, o EV no solve.mjs fica igual ao medido.
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { tables, HANDS, COMBOS, N } from './solve.mjs';

const [cmd, ...args] = process.argv.slice(2);
const EPS = 0.002;   // peso das mãos que ainda decidiam mas não estão no range final

// ---------- flops representativos (mesma chave de deploy/library/flops.mjs)
const RANKS = '23456789TJQKA';
function flopKey(board) {
  const cards = board.match(/../g).map(c => ({ r: RANKS.indexOf(c[0]), s: c[1] }));
  return [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]].map(p => p.map(i => cards[i]))
    .filter(p => p[0].r >= p[1].r && p[1].r >= p[2].r)
    .map(p => { const m = {}; return p.map(c => RANKS[c.r] + (m[c.s] ??= 'xyz'[Object.keys(m).length])).join(''); })
    .sort()[0];
}
// Cota de cada grupo (naipes × par) proporcional ao número de flops reais; dentro dele, flops a intervalos iguais
// de peso em ordem de ranks, com um deslocamento diferente em cada grupo (para variar os ranks entre grupos).
// Cada flop escolhido representa a fatia de flops reais do seu intervalo (peso).
function representativeFlops(n) {
  const deck = [...RANKS].flatMap(r => [...'shdc'].map(s => r + s)), weight = new Map();
  for (let a = 0; a < 52; a++) for (let b = a + 1; b < 52; b++) for (let c = b + 1; c < 52; c++) {
    const k = flopKey(deck[a] + deck[b] + deck[c]);
    weight.set(k, (weight.get(k) || 0) + 1);
  }
  const group = (k) => k.replace(/[2-9TJQKA]/g, '') + (new Set(k.match(/[2-9TJQKA]/g)).size < 3 ? 'p' : '');
  const order = (k) => k.match(/[2-9TJQKA]/g).map(r => String(RANKS.indexOf(r)).padStart(2, '0')).join('');
  const total = [...weight.values()].reduce((s, w) => s + w, 0), out = [];
  for (const [gi, g] of [...new Set([...weight.keys()].map(group))].sort().entries()) {
    const keys = [...weight.keys()].filter(k => group(k) === g).sort((a, b) => order(b).localeCompare(order(a)));
    const w = keys.reduce((s, k) => s + weight.get(k), 0), quota = Math.max(1, Math.round(n * w / total));
    const off = 0.1 + 0.8 * ((gi * 0.618034) % 1);
    let acc = 0, next = 0;
    for (const k of keys) {
      acc += weight.get(k);
      if (next < quota && acc >= (next + off) * w / quota) { out.push({ board: k.replace(/[xyz]/g, s => 'shd'['xyz'.indexOf(s)]), weight: w / quota }); next++; }
    }
  }
  return out;
}

const rangeText = (final, before) => HANDS.map((h, k) => {
  const w = Math.max(final[k], before[k] > 0.001 ? EPS : 0);
  return w <= 0 ? '' : w >= 0.9995 ? h : h + ':' + w.toFixed(4);
}).filter(Boolean).join(',');
// Tempo médio por flop (s), para dividir o trabalho entre as máquinas.
const COST = { srp: 650, '3bet': 120, '4bet': 40 };
const MIN_COVER = 0.7;   // juntar: a linha conta se os flops prontos somam ao menos 70% do peso

if (cmd === 'plano') {
  const [solution, dir, nFlops = '18', nParts = '20'] = args;
  const sol = JSON.parse(readFileSync(solution, 'utf8')), flops = representativeFlops(Number(nFlops));
  mkdirSync(dir, { recursive: true });
  const groups = sol.groups.map(g => ({ key: g.key, ctx: g.ctx, prob: g.prob, pot: g.best.pot, stack: g.best.stack, oop: g.best.oop, ip: g.best.ip,
    oopText: rangeText(g.best.oop, g.best.oopBefore), ipText: rangeText(g.best.ip, g.best.ipBefore) }));
  writeFileSync(dir + '/grupos.json', JSON.stringify({ flops, groups }));
  const jobs = groups.flatMap(g => flops.map(f => ({ key: g.key, pot: g.pot, stack: g.stack, oop: g.oopText, ip: g.ipText, board: f.board, weight: f.weight, cost: COST[g.ctx], prob: g.prob })));
  // Maiores primeiro, cada tarefa na máquina mais livre.
  const balanced = Array.from({ length: Number(nParts) }, () => ({ cost: 0, jobs: [] }));
  for (const j of jobs.sort((a, b) => b.cost - a.cost)) { const p = balanced.reduce((m, x) => x.cost < m.cost ? x : m); p.jobs.push(j); p.cost += j.cost; }
  const used = balanced.filter(p => p.jobs.length);
  // Em cada máquina, as linhas mais frequentes primeiro: se o prazo acabar, o que fica de fora é o raro.
  for (const p of used) p.jobs.sort((a, b) => b.prob - a.prob);
  used.forEach((p, i) => writeFileSync(`${dir}/tarefas-${i}.json`, JSON.stringify({
    target_pct: 1.0, max_iterations: 300, flop_bet: '33%, 75%', bet: '50%', raise: '3x', jobs: p.jobs.map(({ cost, prob, ...j }) => j),
  })));
  console.error(`${groups.length} linhas × ${flops.length} flops = ${jobs.length} tarefas em ${used.length} máquinas; ` +
    `maior: ${(Math.max(...used.map(p => p.cost)) / 60).toFixed(0)} min (estimado)`);
  console.log(JSON.stringify(used.map((_, i) => i)));
} else if (cmd === 'juntar') {
  const [dir, resultsDir, eqFile, prevFile, outFile] = args;
  const { flops, groups } = JSON.parse(readFileSync(dir + '/grupos.json', 'utf8'));
  const prev = prevFile && prevFile !== '-' ? JSON.parse(readFileSync(prevFile, 'utf8')) : null;
  const results = readdirSync(resultsDir).filter(f => f.endsWith('.json')).flatMap(f => JSON.parse(readFileSync(resultsDir + '/' + f, 'utf8')));
  const { E, W } = tables(readFileSync(eqFile));
  // equity da mão i contra o range r (mesma conta do solve.mjs)
  const eqVs = (r) => Array.from({ length: N }, (_, i) => {
    let a = 0, b = 0;
    for (let j = 0; j < N; j++) { const w = W[i * N + j] * r[j]; a += w * E[i * N + j]; b += w; }
    return b > 0 ? a / b : 0;
  });
  const state = { iteration: (prev?.iteration ?? 0) + 1, flops: flops.length, groups: {}, measured: {} };
  let diff = 0, diffW = 0, maxExpl = 0;
  for (const g of groups) {
    const rs = results.filter(r => r.key === g.key);
    const cover = rs.reduce((x, r) => x + r.weight, 0) / flops.reduce((x, f) => x + f.weight, 0);
    if (cover < MIN_COVER) { console.error(`${g.key}: só ${rs.length}/${flops.length} flops; fica com o valor anterior`); if (prev?.groups[g.key]) state.groups[g.key] = prev.groups[g.key]; continue; }
    if (rs.length < flops.length) console.error(`${g.key}: ${rs.length}/${flops.length} flops (${Math.round(100 * cover)}% do peso), medida com eles`);
    const out = {};
    for (const [role, opp] of [['oop', g.ip], ['ip', g.oop]]) {
      const ev = new Float64Array(N), w = new Float64Array(N);
      for (const r of rs) for (let k = 0; k < N; k++) { const x = r.weight * r[role].w[k]; ev[k] += x * r[role].ev[k]; w[k] += x; }
      const eq = eqVs(opp);
      const R = Array.from({ length: N }, (_, k) => w[k] > 0 && eq[k] > 0.001 ? (ev[k] / w[k]) / (eq[k] * g.pot) : null);
      // Amortecimento: metade do valor anterior, metade do medido (os ciclos convergem sem oscilar).
      const old = prev?.groups[g.key]?.[role];
      out[role] = R.map((x, k) => x == null ? (old?.[k] ?? null) : old?.[k] != null ? Math.round((old[k] + x) / 2 * 1e4) / 1e4 : Math.round(x * 1e4) / 1e4);
      const mine = role === 'oop' ? g.oop : g.ip;
      out[role].forEach((x, k) => { if (x != null && old?.[k] != null) { const wt = mine[k] * COMBOS[k] * g.prob; diff += wt * Math.abs(x - old[k]); diffW += wt; } });
    }
    state.groups[g.key] = out;
    maxExpl = Math.max(maxExpl, ...rs.map(r => r.exploitability_pct));
  }
  state.change = prev ? Math.round(diff / (diffW || 1) * 1e4) / 1e4 : null;
  state.max_exploitability_pct = maxExpl;
  writeFileSync(outFile, JSON.stringify(state));
  console.log(`ciclo ${state.iteration}: ${Object.keys(state.groups).length} linhas medidas; mudança média da realização ${state.change ?? '—'}; exploitability máx. ${maxExpl.toFixed(2)}%`);
} else {
  console.error('uso: node deploy/preflop/ev.mjs plano|juntar …');
  process.exit(1);
}
