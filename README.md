# Fintech Usage Billing & Double-Entry Metering Engine (`usage-billing-metering-engine`)

[![CI](https://github.com/alabahri/usage-billing-metering-engine/actions/workflows/ci.yml/badge.svg)](https://github.com/alabahri/usage-billing-metering-engine/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Node.js 24](https://img.shields.io/badge/Node.js-24_WAL-339933?style=flat-square&logo=nodedotjs&logoColor=white)
![Vitest](https://img.shields.io/badge/Tests-5%2F5_Passing-10B981?style=flat-square)
![License: MIT](https://img.shields.io/badge/License-MIT-1E293B?style=flat-square)

A high-integrity **double-entry usage metering & prepaid billing engine** in strict TypeScript on Node 24 (`node:sqlite` WAL), featuring **integer micro-USD pricing (`BigInt` tier math)**, **atomic overdraft serialization**, **idempotent event ingestion**, **immutable compensating reversals**, **HMAC webhook verification**, and **Prometheus telemetry**.

---

## Measured Double-Entry Ledger Throughput & Latency

Captured directly from [`benchmarks/ledger-bench.ts`](benchmarks/ledger-bench.ts) (`npm run bench`) executing **4,000 real idempotent double-entry usage metering transactions** against disk-backed SQLite WAL (`BEGIN IMMEDIATE` + 2 balanced `ledger_lines` + balance lock + full post-run `verifyLedgerInvariant()`):

| Metric | Measured Value |
|---|---|
| **Environment** | Node `v24.11.1` · Windows x64 · Disk SQLite WAL |
| **Workload** | `4,000` metered events (`+100` warmup) · `4,101` verified balanced journal entries |
| **Sustained Throughput** | **`602.3 tx/sec`** (`6,640.7 ms` total) |
| **Median Latency (`p50`)** | **`1.514 ms`** |
| **Tail Latency (`p95` / `p99`)** | **`2.170 ms`** / **`4.416 ms`** |
| **Zero-Sum Invariant Audit** | `valid: true` (`totalDebitsMicroUsd === totalCreditsMicroUsd`, `0` balance mismatches) |

---

## Architecture & Double-Entry Flow

![Architecture](docs/architecture.png)

```mermaid
flowchart LR
  EV[POST /v1/events/meter] --> PR[BigInt Micro-USD Graduated Tier Engine]
  PR --> TX[SQLite WAL BEGIN IMMEDIATE Lock]
  TX --> IDM{idempotency_key Exists?}
  IDM -- Same Hash --> REP[200 REPLAYED Cached Outcome]
  IDM -- Diff Hash --> ERR409[409 IDEMPOTENCY_CONFLICT]
  IDM -- New --> BAL{balance >= cost?}
  BAL -- No --> ERR402[402 INSUFFICIENT_CREDITS]
  BAL -- Yes --> JE[Write Balanced Debit/Credit Legs + Update Balance]
  JE --> INV[/v1/ledger/verify Zero-Sum Audit + /metrics/]
```

---

## Engineering Highlights

| Capability | Implementation | File |
|---|---|---|
| **Exact Micro-USD Tier Math** | `BigInt` graduated pricing across volume tiers (`1 USD = 1,000,000 microUsd`); zero IEEE-754 drift | [`src/domain/pricing.ts`](src/domain/pricing.ts) |
| **Double-Entry Zero-Sum Ledger** | Balanced `debit`/`credit` legs (`platform_treasury`, `customer_prepaid:<id>`, `platform_revenue:<metric>`) + invariant verifier | [`src/ledger/billingLedger.ts`](src/ledger/billingLedger.ts) |
| **20-Way Concurrency Safety** | `BEGIN IMMEDIATE` serializes writers; 20 concurrent `$10` charges against `$50` balance commit strictly 5 and block 15 (`$0` final balance) | [`tests/ledger-and-concurrency.test.ts`](tests/ledger-and-concurrency.test.ts) |
| **Immutable Reversals & Invoices** | Refunds append flipped-side compensating entries without deleting ledger history; period invoice rollup | [`src/ledger/billingLedger.ts`](src/ledger/billingLedger.ts) |
| **HMAC Webhook Verification** | Timing-safe `t=<ts>,v1=<hex>` signature verification with replay window tolerance | [`src/security/webhookSignature.ts`](src/security/webhookSignature.ts) |

---

## Quick Start

```bash
git clone https://github.com/alabahri/usage-billing-metering-engine.git
cd usage-billing-metering-engine
npm install
npm run typecheck
npm test
npm run build
npm run bench
```

### REST API Endpoints (`npm start` or `docker compose up -d --build`)
- `POST /v1/accounts` · `POST /v1/accounts/:id/credits` · `GET /v1/accounts/:id/balance`
- `POST /v1/events/meter` · `POST /v1/accounts/:id/invoices/close`
- `GET /v1/ledger/verify` · `GET /metrics` · `GET /healthz`

See [ADR-001: Integer Micro-USD Double-Entry Accounting & Serialized Overdraft Prevention](docs/ADR-001-double-entry-micro-usd-ledger.md).

---

## Author & License

Built by **Ala Bahri** · [GitHub](https://github.com/alabahri) · Released under the [MIT License](LICENSE).
