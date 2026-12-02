//! Timing helper for the `#[ignore]`d `bench_*` tests (hot-path checks for
//! the release profile's per-package opt-level; see progress/opt-z-measurement.md).
//! Run: `cargo test --release --lib -- --ignored --nocapture --test-threads=1 bench_`
//! Each line: `BENCH|name|median_us|p99_us|mean_us` per call.

use std::hint::black_box;
use std::time::Instant;

/// Times `f`: `warm` unmeasured batches, then `samples` batches of `batch`
/// calls; prints the median, p99 and mean time per call in microseconds.
pub fn bench(name: &str, batch: usize, samples: usize, mut f: impl FnMut()) {
    for _ in 0..(samples / 10).max(3) {
        for _ in 0..batch {
            f();
        }
    }
    let mut t: Vec<f64> = Vec::with_capacity(samples);
    for _ in 0..samples {
        let s = Instant::now();
        for _ in 0..batch {
            f();
        }
        black_box(&mut f);
        t.push(s.elapsed().as_secs_f64() * 1e6 / batch as f64);
    }
    t.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let med = t[t.len() / 2];
    let p99 = t[((t.len() as f64 * 0.99) as usize).min(t.len() - 1)];
    let mean = t.iter().sum::<f64>() / t.len() as f64;
    println!("BENCH|{name}|{med:.4}|{p99:.4}|{mean:.4}");
}

/// A cheap deterministic noise generator (no rand dependency needed).
pub struct Lcg(pub u64);
impl Lcg {
    pub fn next(&mut self) -> u32 {
        self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (self.0 >> 33) as u32
    }
    pub fn f(&mut self) -> f32 {
        self.next() as f32 / (1u32 << 31) as f32 * 2.0 - 1.0
    }
}
