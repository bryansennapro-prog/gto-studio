// Solver pré-flop de cash 6-max, 100bb, sem rake e sem ante. Roda no GitHub Actions (com cache).
// Uso: node deploy/preflop/solve.mjs <equity.bin> <saida.json> [iterações]
//
// Modelo (simplificado; não é um solver completo de pré-flop + pós-flop):
// - Ações: fold, open (2,5bb; SB 3bb), 3-bet, 4-bet, all-in. Sem limp.
// - Em cada nível de aposta só um jogador pode pagar; quem vem depois de um call só desiste ou aumenta.
//   Assim todo pote chega ao flop com dois jogadores. Contra open, só BTN e blinds pagam a frio; contra 3-bet,
//   só quem já entrou na mão.
// - No flop, cada mão leva a sua equity (tabela 169 × 169, com remoção de cartas entre os dois)
//   ajustada pela "realização de equity": quem está fora de posição realiza menos, mãos suited e
//   conectadas realizam mais, e o efeito diminui em potes com 3-bet e 4-bet (stack menor em relação ao pote).
//   All-in: equity pura.
// - CFR+ com atualização alternada, média linear da estratégia.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SEATS = ['UTG', 'HJ', 'CO', 'BTN', 'SB', 'BB'];
const POST = [2, 3, 4, 5, 0, 1]; // ordem de ação no pós-flop (SB primeiro)
const STACK = 100, N = 169, H = 6;
const R = 'AKQJT98765432';
const HANDS = Array.from({ length: N }, (_, k) => {
  const r = Math.floor(k / 13), c = k % 13;
  return r === c ? R[r] + R[r] : r < c ? R[r] + R[c] + 's' : R[c] + R[r] + 'o';
});
const COMBOS = HANDS.map(h => h.length === 2 ? 6 : h[2] === 's' ? 4 : 12);

// ---------- tamanhos
const round = (x) => Math.round(x * 2) / 2;
function raiseTo(st, p) {
  const prev = st.bet, lvl = st.level;
  if (lvl === 0) return p === 4 ? 3 : 2.5;
  if (lvl >= 3) return STACK;
  const ip = POST[p] > POST[st.raiser];
  if (lvl === 1) return Math.min(STACK, round(prev * (ip ? 3.2 : 4.4) + st.callers * prev));
  return Math.min(STACK, round(prev * (ip ? 2.2 : 2.5)));
}

// ---------- árvore
let nodeCount = 0;
function build(st) {
  const live = [];
  for (let p = 0; p < H; p++) if (!st.folded[p]) live.push(p);
  if (live.length === 1) return { term: 'win', winner: live[0], inv: st.inv.slice() };
  if (!st.pending.length) {
    const [a, b] = live;
    const ctx = st.bet >= STACK ? 'allin' : st.level === 1 ? 'srp' : st.level === 2 ? '3bet' : '4bet';
    const [oop, ip] = POST[a] < POST[b] ? [a, b] : [b, a];
    return { term: 'show', oop, ip, ctx, inv: st.inv.slice() };
  }
  const p = st.pending[0], rest = st.pending.slice(1);
  const node = { player: p, actions: [], children: [], id: nodeCount++ };
  // fold
  {
    const folded = st.folded.slice(); folded[p] = true;
    node.actions.push('F');
    node.children.push(build({ ...st, folded, pending: rest }));
  }
  // call: só um pagador por nível e sem limp. Contra open, pagam a frio só BTN, SB e BB (UTG/HJ/CO dão 3-bet ou fold,
  // como nas soluções de 6-max); contra 3-bet ou mais, só quem já entrou na mão.
  if (st.level > 0 && st.matched < 2 && (st.entered[p] || (st.level === 1 && p >= 3))) {
    const inv = st.inv.slice(); inv[p] = st.bet;
    node.actions.push('C');
    node.children.push(build({ ...st, inv, pending: rest, matched: st.matched + 1, callers: st.callers + 1, entered: { ...st.entered, [p]: true } }));
  }
  // raise
  if (st.bet < STACK) {
    const to = raiseTo(st, p);
    const inv = st.inv.slice(); inv[p] = to;
    // todos os outros ainda vivos precisam responder, na ordem a partir do próximo assento
    const pending = [];
    for (let k = 1; k < H; k++) { const q = (p + k) % H; if (!st.folded[q]) pending.push(q); }
    node.actions.push(to >= STACK ? 'A' : 'R' + to);
    node.children.push(build({ inv, folded: st.folded, pending, bet: to, level: st.level + 1, raiser: p, matched: 1, callers: 0, entered: { ...st.entered, [p]: true } }));
  }
  return node;
}

// ---------- realização de equity
// Parâmetros calibrados contra soluções conhecidas de 6-max 100bb: RFI por posição (sai um pouco mais apertado
// em UTG/HJ/CO), defesa do BB contra BTN e SB e defesa contra 3-bet.
// PF_MODEL (JSON) sobrescreve para testes de calibração.
const MODEL = {
  base: { srp: [0.82, 1.04, 1.0], '3bet': [0.80, 1.08, 0.55], '4bet': [0.97, 1.0, 0.2] }, // [OOP, IP, peso do ajuste por mão]
  suited: [0.10, 0.12], offsuit: [-0.06, -0.03], lowOff: [-0.08, -0.04], pair: [0, 0],   // [OOP, IP]
  gap: [0.08, 0.05, 0.025, -0.02],   // conectores, 1 gap, 2 gaps, resto
  slope: { srp: 0.2, '3bet': 1.5, '4bet': 1.5 },   // mãos com mais equity realizam mais (e as dominadas, menos)
  ...JSON.parse(process.env.PF_MODEL || '{}'),
};
function playability(k, role) {
  const h = HANDS[k], hi = R.indexOf(h[0]), lo = R.indexOf(h[1]), m = MODEL;
  if (h.length === 2) return m.pair[role];
  const gap = lo - hi - 1;
  let v = (h[2] === 's' ? m.suited : m.offsuit)[role] + m.gap[Math.min(gap, 3)];
  if (h[2] === 'o' && hi > R.indexOf('T')) v += m.lowOff[role];   // offsuit sem carta alta
  return v;
}
const PLAY = [0, 1].map(role => Array.from({ length: N }, (_, k) => playability(k, role)));
function realization(k, eq, role, ctx) {
  const [oop, ip, f] = MODEL.base[ctx], r = role === 'oop' ? 0 : 1;
  return [oop, ip][r] + f * (PLAY[r][k] + MODEL.slope[ctx] * (eq - 0.5));
}

// ---------- CFR
function solve(eqBuf, iterations, log = () => {}) {
  const E = Float64Array.from(new Uint16Array(eqBuf.buffer, eqBuf.byteOffset, eqBuf.byteLength / 2), x => x / 65535);
  // pares de combos sem carta repetida entre duas classes
  const combos = HANDS.map((_, k) => {
    const r = Math.floor(k / 13), c = k % 13, hi = 12 - Math.min(r, c), lo = 12 - Math.max(r, c), out = [];
    for (let s1 = 0; s1 < 4; s1++) for (let s2 = 0; s2 < 4; s2++) {
      if (r === c ? s2 <= s1 : r < c ? s1 !== s2 : s1 === s2) continue;
      out.push([hi * 4 + s1, lo * 4 + s2]);
    }
    return out;
  });
  const W = new Float64Array(N * N);
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
    let n = 0;
    for (const a of combos[i]) for (const b of combos[j]) if (a[0] !== b[0] && a[0] !== b[1] && a[1] !== b[0] && a[1] !== b[1]) n++;
    W[i * N + j] = n / (COMBOS[i] * 1225);
  }
  // WS[ctx][role]: W × fatia do pote do jogador (linha) contra o oponente (coluna)
  const WS = {};
  for (const ctx of ['srp', '3bet', '4bet', 'allin']) {
    WS[ctx] = {};
    for (const role of ['oop', 'ip']) {
      const other = role === 'oop' ? 'ip' : 'oop', M = new Float64Array(N * N);
      for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
        const e = E[i * N + j];
        let s = e;
        if (ctx !== 'allin') {
          const a = e * realization(i, e, role, ctx), b = (1 - e) * realization(j, 1 - e, other, ctx);
          s = a + b > 0 ? a / (a + b) : 0.5;
        }
        M[i * N + j] = W[i * N + j] * s;
      }
      WS[ctx][role] = M;
    }
  }

  const root = build({ inv: [0, 0, 0, 0, 0.5, 1], folded: Array(H).fill(false), pending: [0, 1, 2, 3, 4, 5], bet: 1, level: 0, raiser: 5, matched: 0, callers: 0, entered: {} });
  const nodes = [];
  (function walk(n) { if (n.term) return; nodes.push(n); n.children.forEach(walk); })(root);
  for (const n of nodes) {
    const k = n.actions.length;
    n.regret = new Float64Array(N * k);
    n.sum = new Float64Array(N * k);
    n.strat = new Float64Array(N * k).fill(1 / k);
  }
  log(`árvore: ${nodes.length} decisões`);

  const total = (r) => { let s = 0; for (let h = 0; h < N; h++) s += COMBOS[h] * r[h]; return s / 1326; };
  const mv = (M, r, out, scale, add) => {
    for (let i = 0; i < N; i++) {
      let s = 0; const o = i * N;
      for (let j = 0; j < N; j++) s += M[o + j] * r[j];
      out[i] += scale * s + add;
    }
  };

  // valor contrafactual do jogador `me` em cada mão, dado o alcance de todos
  function cfv(n, reach, me, t) {
    const out = new Float64Array(N);
    if (n.term) {
      const pot = n.inv.reduce((a, b) => a + b, 0);
      if (n.term === 'win') {
        let scal = 1;
        for (let q = 0; q < H; q++) if (q !== me) scal *= total(reach[q]);
        out.fill(((n.winner === me ? pot : 0) - n.inv[me]) * scal);
        return out;
      }
      const opp = me === n.oop ? n.ip : me === n.ip ? n.oop : -1;
      let scal = 1;
      for (let q = 0; q < H; q++) if (q !== me && q !== opp) scal *= total(reach[q]);
      if (opp < 0) { // já desistiu
        out.fill(-n.inv[me] * scal);
        return out;
      }
      const tmp = new Float64Array(N), base = new Float64Array(N);
      mv(WS[n.ctx][me === n.oop ? 'oop' : 'ip'], reach[opp], tmp, pot, 0);
      mv(W, reach[opp], base, -n.inv[me], 0);
      for (let h = 0; h < N; h++) out[h] = scal * (tmp[h] + base[h]);
      return out;
    }
    const k = n.actions.length, p = n.player, s = n.strat;
    if (p !== me) {
      const saved = reach[p];
      for (let a = 0; a < k; a++) {
        const r = new Float64Array(N);
        for (let h = 0; h < N; h++) r[h] = saved[h] * s[h * k + a];
        reach[p] = r;
        const v = cfv(n.children[a], reach, me, t);
        for (let h = 0; h < N; h++) out[h] += v[h];
      }
      reach[p] = saved;
      return out;
    }
    // valores contrafactuais não dependem do alcance do próprio jogador; reach[me] só serve para a média
    const saved = reach[p], vals = [];
    for (let a = 0; a < k; a++) {
      const r = new Float64Array(N);
      for (let h = 0; h < N; h++) r[h] = saved[h] * s[h * k + a];
      reach[p] = r;
      vals.push(cfv(n.children[a], reach, me, t));
    }
    reach[p] = saved;
    for (let h = 0; h < N; h++) {
      let ev = 0;
      for (let a = 0; a < k; a++) ev += s[h * k + a] * vals[a][h];
      for (let a = 0; a < k; a++) {
        const i = h * k + a;
        n.regret[i] = Math.max(0, n.regret[i] + vals[a][h] - ev);
        n.sum[i] += t * saved[h] * s[i];
      }
      out[h] = ev;
    }
    return out;
  }
  function cfvNoUpdate(n, reach, me) {
    if (n.term) return cfv(n, reach, me, 0);
    const k = n.actions.length, p = n.player, s = n.strat, out = new Float64Array(N), saved = reach[p];
    for (let a = 0; a < k; a++) {
      const r = new Float64Array(N);
      for (let h = 0; h < N; h++) r[h] = saved[h] * s[h * k + a];
      reach[p] = r;
      const v = cfvNoUpdate(n.children[a], reach, me);
      for (let h = 0; h < N; h++) out[h] += p === me ? s[h * k + a] * v[h] : v[h];
    }
    reach[p] = saved;
    return out;
  }
  function regretMatch() {
    for (const n of nodes) {
      const k = n.actions.length;
      for (let h = 0; h < N; h++) {
        let s = 0;
        for (let a = 0; a < k; a++) s += n.regret[h * k + a];
        for (let a = 0; a < k; a++) n.strat[h * k + a] = s > 0 ? n.regret[h * k + a] / s : 1 / k;
      }
    }
  }

  const started = Date.now();
  for (let t = 1; t <= iterations; t++) {
    for (let me = 0; me < H; me++) {
      const reach = Array.from({ length: H }, () => new Float64Array(N).fill(1));
      cfv(root, reach, me, t);
      regretMatch();
    }
    if (t % 50 === 0) log(`iteração ${t}/${iterations} (${((Date.now() - started) / 1000).toFixed(0)} s)`);
  }
  // estratégia média
  for (const n of nodes) {
    const k = n.actions.length;
    for (let h = 0; h < N; h++) {
      let s = 0;
      for (let a = 0; a < k; a++) s += n.sum[h * k + a];
      for (let a = 0; a < k; a++) n.strat[h * k + a] = s > 0 ? n.sum[h * k + a] / s : 1 / k;
    }
  }
  return { root, nodes, total, cfvNoUpdate };
}

// ---------- saída
function exportTree({ root, total, cfvNoUpdate }, minProb) {
  const out = [];
  (function walk(n, reach, hist) {
    if (n.term) return;
    let prob = 1;
    for (let q = 0; q < H; q++) prob *= total(reach[q]);
    if (prob < minProb) return;
    const k = n.actions.length, p = n.player;
    // EV de cada ação por mão (bb), com o alcance atual dos outros
    const ev = n.children.map(c => {
      const v = cfvNoUpdate(c, reach, p);
      let scal = 1;
      for (let q = 0; q < H; q++) if (q !== p) scal *= total(reach[q]);
      return Array.from(v, x => scal > 0 ? Math.round(x / scal * 100) / 100 : 0);
    });
    out.push({
      hist, player: SEATS[p], actions: n.actions,
      strat: Array.from({ length: N }, (_, h) => Array.from({ length: k }, (_, a) => Math.round(n.strat[h * k + a] * 1000))),
      reach: Array.from(reach[p], x => Math.round(x * 1000)),
      ev: Array.from({ length: N }, (_, h) => ev.map(e => e[h])),
      ends: n.children.map(c => !c.term ? null : c.term === 'win' ? { win: SEATS[c.winner] } : { oop: SEATS[c.oop], ip: SEATS[c.ip], ctx: c.ctx }),
      prob: Math.round(prob * 1e5) / 1e5,
    });
    for (let a = 0; a < k; a++) {
      const r = new Float64Array(N);
      for (let h = 0; h < N; h++) r[h] = reach[p][h] * n.strat[h * k + a];
      const next = reach.slice(); next[p] = r;
      walk(n.children[a], next, [...hist, SEATS[p] + ':' + n.actions[a]]);
    }
  })(root, Array.from({ length: H }, () => new Float64Array(N).fill(1)), []);
  return out;
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) {
  const [eqFile, outFile, itArg] = process.argv.slice(2);
  if (!eqFile || !outFile) { console.error('uso: node deploy/preflop/solve.mjs <equity.bin> <saida.json> [iterações]'); process.exit(1); }
  const iterations = Number(itArg) || 600;
  const res = solve(readFileSync(eqFile), iterations, console.log);
  const nodes = exportTree(res, 0.0005);
  const freq = (n) => {
    const tot = [0, 0, 0]; let all = 0;
    n.strat.forEach((s, h) => s.forEach((x, a) => { tot[a] += COMBOS[h] * n.reach[h] * x; })), n.reach.forEach((r, h) => all += COMBOS[h] * r * 1000);
    return n.actions.map((a, i) => a + ' ' + (tot[i] / all * 100).toFixed(1) + '%').join(' · ');
  };
  for (const n of nodes.filter(n => n.hist.length <= 5 && n.hist.every(x => x.endsWith(':F') || n.hist.indexOf(x) === n.hist.length - 1))) console.log((n.hist.join(' ') || '(início)') + ' → ' + n.player + ': ' + freq(n));
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, JSON.stringify({ version: 1, stack: STACK, seats: SEATS, hands: HANDS, iterations, nodes }));
  console.log(`${nodes.length} nós exportados`);
}

export { solve, exportTree, HANDS, COMBOS, SEATS };
