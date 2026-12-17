import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { BillingLedger } from "../src/ledger/billingLedger.js";
import { openBillingDatabase } from "../src/storage/database.js";

function percentile(sorted: number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx] ?? 0;
}

function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "billing-bench-"));
  const dbPath = path.join(tmpDir, "ledger-bench.db");
  const db = openBillingDatabase(dbPath);
  const ledger = new BillingLedger(db);

  ledger.createAccount("bench-acct", "High-Volume Enterprise Account");
  ledger.grantCredits("bench-acct", 1_000_000_000_000, "bench-seed", "Seed $1M test credit");

  const iterations = 4000;
  const latencies: number[] = [];

  for (let i = 0; i < 100; i++) {
    ledger.meterUsage({
      eventId: `warmup-${i}`,
      accountId: "bench-acct",
      metric: "llm.tokens",
      quantity: 10_000,
    });
  }

  const t0 = performance.now();
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    const res = ledger.meterUsage({
      eventId: `bench-evt-${i}`,
      accountId: "bench-acct",
      metric: "llm.tokens",
      quantity: 15_000,
    });
    if (res.status !== "METERED") throw new Error("Unexpected status");
    latencies.push(performance.now() - start);
  }
  const totalMs = performance.now() - t0;

  const invariant = ledger.verifyLedgerInvariant();
  if (!invariant.valid) throw new Error(`Ledger invariant violated: ${JSON.stringify(invariant)}`);

  latencies.sort((a, b) => a - b);
  const txPerSec = (iterations / (totalMs / 1000)).toFixed(1);
  console.log("=== Double-Entry Usage Metering Benchmark (SQLite WAL BEGIN IMMEDIATE + 2-Leg Journal + Balance Lock) ===");
  console.log(`Runtime: Node ${process.version} | Platform: ${process.platform}/${process.arch}`);
  console.log(`Transactions: ${iterations} (+100 warmup) | Journal Entries Verified: ${invariant.totalEntries}`);
  console.log(`Total Time: ${totalMs.toFixed(1)} ms | Throughput: ${txPerSec} tx/sec`);
  console.log(
    `Latency: p50=${percentile(latencies, 50).toFixed(3)}ms | p95=${percentile(latencies, 95).toFixed(3)}ms | p99=${percentile(latencies, 99).toFixed(3)}ms`
  );

  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

main();
