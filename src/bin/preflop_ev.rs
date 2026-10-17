//! Postflop value of every hand class for the preflop solver (deploy/preflop/solve.mjs).
//! Solves each job (one preflop line x one flop) with the same tree as the library and records, per
//! hand class of the 13x13 grid, how much of the pot the hand takes (EV) and its equity, for both players.
//!
//! Usage: cargo run --release --bin preflop_ev -- <jobs.json> <out.json>
//! jobs.json: { "target_pct", "max_iterations", "flop_bet", "bet", "raise",
//!              "jobs": [{ "key", "pot", "stack", "oop", "ip", "board", "weight" }] }
//! out.json: [{ key, board, weight, pot, exploitability_pct, seconds, oop: { ev, eq, w }, ip: { ev, eq, w } }]
//! ev/eq/w have 169 entries in grid order (row * 13 + col, row 0 = A, suited above the diagonal);
//! ev is in bb (share of the pot), w is the number of combos of the class in the range.
//! PREFLOP_EV_DEADLINE_MIN stops starting new jobs after that many minutes (CI time limit); out.json keeps what
//! is done and a rerun skips it.

use gto_studio::engine::{self, SolveRequest, StreetSizes};
use gto_studio::postflop_solver::{compute_exploitability, finalize, solve_step, PostFlopGame};
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Instant;
use std::{env, fs};

#[derive(Deserialize)]
struct Jobs {
    target_pct: f32,
    max_iterations: u32,
    flop_bet: String,
    bet: String,
    raise: String,
    jobs: Vec<Job>,
}

#[derive(Deserialize)]
struct Job {
    key: String,
    pot: f64,
    stack: f64,
    oop: String,
    ip: String,
    board: String,
    weight: f64,
}

/// Per-class weighted averages of EV (bb) and equity for one player at the root.
fn classes(g: &PostFlopGame, player: usize) -> Value {
    let (ev, eq, w) = (g.expected_values(player), g.equity(player), g.normalized_weights(player));
    let (mut sev, mut seq, mut sw) = (vec![0f64; 169], vec![0f64; 169], vec![0f64; 169]);
    for (i, &(c1, c2)) in g.private_cards(player).iter().enumerate() {
        let (row, col, _) = engine::grid_cell(c1, c2);
        let k = row * 13 + col;
        let wi = w[i] as f64;
        sev[k] += wi * ev[i] as f64 / engine::CHIPS;
        seq[k] += wi * eq[i] as f64;
        sw[k] += wi;
    }
    let avg = |s: &[f64]| s.iter().zip(&sw).map(|(x, w)| if *w > 0.0 { x / w } else { 0.0 }).collect::<Vec<_>>();
    json!({ "ev": avg(&sev), "eq": avg(&seq), "w": sw })
}

fn main() -> Result<(), String> {
    let args: Vec<String> = env::args().collect();
    let [_, jobs_path, out] = args.as_slice() else { return Err("uso: preflop_ev <jobs.json> <saida.json>".into()) };
    let spec: Jobs = serde_json::from_str(&fs::read_to_string(jobs_path).map_err(|e| e.to_string())?)
        .map_err(|e| format!("jobs.json inválido: {e}"))?;
    let mut results: Vec<Value> = fs::read_to_string(out).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    let deadline = env::var("PREFLOP_EV_DEADLINE_MIN").ok().and_then(|v| v.parse::<u64>().ok()).map(|m| std::time::Duration::from_secs(m * 60));
    let run_started = Instant::now();
    let sizes = |bet: &str| StreetSizes { oop_bet: bet.into(), oop_raise: spec.raise.clone(), ip_bet: bet.into(), ip_raise: spec.raise.clone() };
    for job in &spec.jobs {
        if results.iter().any(|r| r["key"] == job.key.as_str() && r["board"] == job.board.as_str()) { continue; }
        if deadline.is_some_and(|d| run_started.elapsed() > d) {
            println!("prazo esgotado: {} {} fica de fora", job.key, job.board);
            continue;
        }
        let req = SolveRequest {
            oop_range: job.oop.clone(), ip_range: job.ip.clone(), board: job.board.clone(), pot: job.pot, stack: job.stack,
            flop: sizes(&spec.flop_bet), turn: sizes(&spec.bet), river: sizes(&spec.bet), turn_donk: String::new(), river_donk: String::new(),
            rake_pct: 0.0, rake_cap: 0.0, add_allin_threshold: 1.5, force_allin_threshold: 0.15,
            merging_threshold: 0.1, precision: "compressed".into(),
            max_iterations: spec.max_iterations, target_pct: spec.target_pct, locks: vec![],
        };
        let (mut g, compress, memory_gb) = engine::prepare(&req, f64::MAX)?;
        println!("{} {} ({memory_gb:.2} GB)…", job.key, job.board);
        let started = Instant::now();
        g.allocate_memory(compress);
        let pot = (job.pot * engine::CHIPS) as f32;
        let mut expl = f32::NAN;
        for i in 0..spec.max_iterations {
            solve_step(&g, i);
            if (i + 1) % 10 == 0 {
                let e = compute_exploitability(&g);
                expl = 100.0 * e / pot;
                if expl <= spec.target_pct { break; }
            }
        }
        finalize(&mut g);
        g.cache_normalized_weights();
        let (o, p) = (classes(&g, 0), classes(&g, 1));
        // Conferência: as duas partes somam o pote (sem rake).
        let total = |v: &Value| v["ev"].as_array().unwrap().iter().zip(v["w"].as_array().unwrap())
            .map(|(e, w)| e.as_f64().unwrap() * w.as_f64().unwrap()).sum::<f64>()
            / v["w"].as_array().unwrap().iter().map(|w| w.as_f64().unwrap()).sum::<f64>();
        println!("  exploitability {expl:.2}% · EV médio OOP {:.2} + IP {:.2} (pote {}) · {}s", total(&o), total(&p), job.pot, started.elapsed().as_secs());
        results.push(json!({
            "key": job.key, "board": job.board, "weight": job.weight, "pot": job.pot, "exploitability_pct": expl,
            "seconds": started.elapsed().as_secs(), "oop": o, "ip": p,
        }));
        fs::write(out, serde_json::to_string(&results).unwrap()).map_err(|e| e.to_string())?;
    }
    Ok(())
}
