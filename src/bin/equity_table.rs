//! Exact all-in preflop equity, hand class vs hand class (169 x 169), for Push/fold and the preflop solver.
//! Every 5-card board is enumerated for each suit pattern of the two hands; combos that are the same up to a
//! suit swap are computed once and weighted by how many there are.
//!
//! Usage: cargo run --release --bin equity_table -- <out.bin> [threads]
//! Output: u16 little-endian, equity x 65535, index row * 169 + col in grid order (row/col 0 = A, suited above
//! the diagonal), the format the site and deploy/preflop/solve.mjs read.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::{env, fs, thread};

/// 7-card hand value (bigger is better). Cards are rank * 4 + suit, rank 0 = 2 … 12 = A.
fn eval(cards: &[u8; 7]) -> u32 {
    let (mut cnt, mut suits, mut ranks) = ([0u8; 13], [0u16; 4], 0u16);
    for &c in cards {
        let r = (c >> 2) as usize;
        cnt[r] += 1;
        suits[(c & 3) as usize] |= 1 << r;
        ranks |= 1 << r;
    }
    for s in suits {
        if s.count_ones() >= 5 {
            return match straight(s) { Some(h) => (8 << 20) | h, None => (5 << 20) | top(s, 5) };
        }
    }
    let (mut quad, mut trips, mut pairs) = (0u16, 0u16, 0u16);
    for (r, &n) in cnt.iter().enumerate() {
        match n { 4 => quad |= 1 << r, 3 => trips |= 1 << r, 2 => pairs |= 1 << r, _ => {} }
    }
    if quad != 0 {
        let q = hi(quad);
        return (7 << 20) | (q << 4) | hi(ranks & !(1 << q));
    }
    if trips != 0 {
        let t = hi(trips);
        let rest = (trips & !(1 << t)) | pairs;
        if rest != 0 { return (6 << 20) | (t << 4) | hi(rest); }
    }
    if let Some(h) = straight(ranks) { return (4 << 20) | h; }
    if trips != 0 {
        let t = hi(trips);
        return (3 << 20) | (t << 8) | top(ranks & !(1 << t), 2);
    }
    if pairs.count_ones() >= 2 {
        let p1 = hi(pairs);
        let p2 = hi(pairs & !(1 << p1));
        return (2 << 20) | (p1 << 8) | (p2 << 4) | hi(ranks & !(1 << p1) & !(1 << p2));
    }
    if pairs != 0 {
        let p = hi(pairs);
        return (1 << 20) | (p << 12) | top(ranks & !(1 << p), 3);
    }
    top(ranks, 5)
}

fn hi(x: u16) -> u32 { 15 - x.leading_zeros() }

fn top(mut x: u16, n: u32) -> u32 {
    let mut v = 0;
    for _ in 0..n {
        let b = hi(x);
        v = (v << 4) | b;
        x &= !(1 << b);
    }
    v
}

fn straight(m: u16) -> Option<u32> {
    let s = m & (m << 1) & (m << 2) & (m << 3) & (m << 4);
    const WHEEL: u16 = 0b1_0000_0000_1111;
    if s != 0 { Some(hi(s)) } else if m & WHEEL == WHEEL { Some(3) } else { None }
}

/// Combos of grid class k (same order as the site).
fn class_combos(k: usize) -> Vec<[u8; 2]> {
    let (r, c) = (k / 13, k % 13);
    let (hi, lo) = ((12 - r.min(c)) as u8, (12 - r.max(c)) as u8);
    let mut out = vec![];
    for s1 in 0..4u8 {
        for s2 in 0..4u8 {
            if if r == c { s2 <= s1 } else if r < c { s1 != s2 } else { s1 == s2 } { continue; }
            out.push([hi * 4 + s1, lo * 4 + s2]);
        }
    }
    out
}

/// Exact equity of hand a against hand b over every board.
fn pair_equity(a: [u8; 2], b: [u8; 2]) -> f64 {
    let rest: Vec<u8> = (0..52u8).filter(|c| !a.contains(c) && !b.contains(c)).collect();
    let (mut score, mut n) = (0u64, 0u64);
    let mut ha = [a[0], a[1], 0, 0, 0, 0, 0];
    let mut hb = [b[0], b[1], 0, 0, 0, 0, 0];
    let m = rest.len();
    for i in 0..m { for j in i + 1..m { for k in j + 1..m { for l in k + 1..m { for o in l + 1..m {
        let board = [rest[i], rest[j], rest[k], rest[l], rest[o]];
        ha[2..].copy_from_slice(&board);
        hb[2..].copy_from_slice(&board);
        let (va, vb) = (eval(&ha), eval(&hb));
        score += if va > vb { 2 } else if va == vb { 1 } else { 0 };
        n += 1;
    }}}}}
    score as f64 / (2 * n) as f64
}

const PERMS: [[u8; 4]; 24] = {
    let mut out = [[0u8; 4]; 24];
    let mut n = 0;
    let mut a = 0;
    while a < 4 { let mut b = 0; while b < 4 { let mut c = 0; while c < 4 { let mut d = 0; while d < 4 {
        if a != b && a != c && a != d && b != c && b != d && c != d { out[n] = [a, b, c, d]; n += 1; }
        d += 1; } c += 1; } b += 1; } a += 1; }
    out
};

/// Same pair of combos up to a suit swap -> same key.
fn canonical(a: [u8; 2], b: [u8; 2]) -> [u8; 4] {
    PERMS.iter().map(|p| {
        let f = |c: u8| (c & !3) | p[(c & 3) as usize];
        let (mut x, mut y) = ([f(a[0]), f(a[1])], [f(b[0]), f(b[1])]);
        x.sort_unstable_by(|u, v| v.cmp(u));
        y.sort_unstable_by(|u, v| v.cmp(u));
        [x[0], x[1], y[0], y[1]]
    }).min().unwrap()
}

/// Equity of class i against class j: average over the combo pairs without shared cards.
fn class_equity(i: usize, j: usize) -> f64 {
    let mut patterns: Vec<([u8; 4], u32)> = vec![];
    for a in class_combos(i) {
        for b in class_combos(j) {
            if a.iter().any(|c| b.contains(c)) { continue; }
            let key = canonical(a, b);
            match patterns.iter_mut().find(|p| p.0 == key) { Some(p) => p.1 += 1, None => patterns.push((key, 1)) }
        }
    }
    let total: u32 = patterns.iter().map(|p| p.1).sum();
    patterns.iter().map(|(k, w)| *w as f64 * pair_equity([k[0], k[1]], [k[2], k[3]])).sum::<f64>() / total as f64
}

fn main() -> Result<(), String> {
    let args: Vec<String> = env::args().collect();
    let out = args.get(1).ok_or("uso: equity_table <saida.bin> [threads]")?;
    let threads = args.get(2).and_then(|t| t.parse().ok()).unwrap_or_else(|| thread::available_parallelism().map_or(4, |n| n.get()));
    let pairs: Vec<(usize, usize)> = (0..169).flat_map(|i| (i + 1..169).map(move |j| (i, j))).collect();
    let next = AtomicUsize::new(0);
    let started = std::time::Instant::now();
    let results: Vec<Vec<(usize, usize, f64)>> = thread::scope(|s| {
        let handles: Vec<_> = (0..threads).map(|_| s.spawn(|| {
            let mut mine = vec![];
            loop {
                let k = next.fetch_add(1, Ordering::Relaxed);
                let Some(&(i, j)) = pairs.get(k) else { break };
                mine.push((i, j, class_equity(i, j)));
                if k % 500 == 0 { println!("{k}/{} pares ({}s)", pairs.len(), started.elapsed().as_secs()); }
            }
            mine
        })).collect();
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });
    let mut e = vec![0.5f64; 169 * 169];
    for (i, j, x) in results.into_iter().flatten() {
        e[i * 169 + j] = x;
        e[j * 169 + i] = 1.0 - x;
    }
    let bytes: Vec<u8> = e.iter().flat_map(|x| ((x * 65535.0).round() as u16).to_le_bytes()).collect();
    if let Some(dir) = std::path::Path::new(out).parent().filter(|d| !d.as_os_str().is_empty()) {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    fs::write(out, bytes).map_err(|e| e.to_string())?;
    println!("pronto: {out} ({}s)", started.elapsed().as_secs());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn class(h: &str) -> usize {
        const R: &str = "AKQJT98765432";
        let (a, b) = (R.find(&h[0..1]).unwrap(), R.find(&h[1..2]).unwrap());
        if a == b { a * 13 + a } else if h.ends_with('s') { a * 13 + b } else { b * 13 + a }
    }

    #[test]
    fn hand_ranking() {
        let v = |s: &str| {
            let c: Vec<u8> = s.as_bytes().chunks(2).map(|x| {
                (b"23456789TJQKA".iter().position(|&r| r == x[0]).unwrap() * 4 + b"cdhs".iter().position(|&r| r == x[1]).unwrap()) as u8
            }).collect();
            eval(&c.try_into().unwrap())
        };
        let order = ["7c5d4h3s2c9dJh", "AcAd7h4s2c9dJh", "AcAd7h7s2c9dJh", "7c7d7h4s2c9dJh", "Ac2d3h4s5c9dJh", "6c2d3h4s5c9dJh",
            "Ac2c7c4c9d9hJc", "7c7d7h4s4c9dJh", "7c7d7h7s2c9dJh", "Ac2c3c4c5c9dJh", "AcKcQcJcTc9dJh"];
        for w in order.windows(2) { assert!(v(w[0]) < v(w[1]), "{} < {}", w[0], w[1]); }
        assert_eq!(v("AcKd7h7s2c2dJh"), v("AsKh7d7c2h2sJd"));
        assert!(v("AcAdKhKs2c2dJh") < v("AcAdKhKsQc2dJh"), "kicker do two pair");
    }

    #[test]
    fn known_equities() {
        // Valores conhecidos de equity all-in pré-flop (média dos combos).
        for (a, b, want) in [("AA", "KK", 0.819), ("AKs", "QQ", 0.46), ("KK", "AKo", 0.70)] {
            let got = class_equity(class(a), class(b));
            assert!((got - want).abs() < 0.01, "{a} vs {b}: {got:.4}, esperado ~{want}");
        }
    }
}
