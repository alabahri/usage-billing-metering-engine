# ADR-001: Integer Micro-USD Double-Entry Accounting & Serialized Overdraft Prevention

- **Status:** Accepted
- **Date:** 2026-12-17
- **Author:** Ala Bahri

---

## Context

Usage-based AI and SaaS billing systems fail financially in three subtle ways:
1. **IEEE-754 Floating-Point Drift:** Adding `$0.0005` token charges repeatedly across millions of events accumulates rounding discrepancies (`0.1 + 0.2 !== 0.3`).
2. **Race-Condition Overdrafts:** Concurrent requests reading `balance = $50` simultaneously can all pass validation before debiting, pushing customer balances negative.
3. **Mutated History on Refunds:** Deleting or overwriting rows breaks financial auditability.

---

## Decision

1. **Integer Micro-USD Arithmetic (`1 USD = 1,000,000 microUsd`):**
   - [`src/domain/pricing.ts`](../src/domain/pricing.ts) computes graduated volume tier prices using `BigInt` integer ceiling division (`(tierUnits * microUsdPerBlock + blockSize - 1n) / blockSize`), completely eliminating float rounding errors.

2. **Double-Entry Zero-Sum Ledger (`src/ledger/billingLedger.ts`):**
   - Every mutation writes balanced `debit` and `credit` rows to `ledger_lines` tied to a `journal_entries` parent record inside a `BEGIN IMMEDIATE` SQLite WAL transaction.
   - `verifyLedgerInvariant()` enforces both global/per-entry zero-sum balance (`SUM(debit) === SUM(credit)`) AND exact account-level reconciliation (`accounts.balance_micro_usd === SUM(credit) - SUM(debit)` on `customer_prepaid:<accountId>`).
   - Corrections never delete history—`reverseEntry()` appends an immutable compensating reversal journal entry flipping debit/credit sides.

3. **Serialized Concurrency & Idempotency:**
   - `BEGIN IMMEDIATE` acquires an exclusive write lock before inspecting `balance_micro_usd` or inserting `idempotency_key` (`meter:<eventId>`). Verified via a 20-way concurrent burst against `$50`: strictly 5 succeed and 15 reject with `402 INSUFFICIENT_CREDITS` (`$0` final balance).
