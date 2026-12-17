import { describe, expect, it } from "vitest";
import type { PricingTier } from "../src/domain/pricing.js";
import { BillingError, BillingLedger } from "../src/ledger/billingLedger.js";
import { openBillingDatabase } from "../src/storage/database.js";

const FLAT_10_USD_PER_CALL: PricingTier[] = [
  { upToUnits: null, microUsdPerBlock: 10_000_000, blockSize: 1 },
];

describe("Double-Entry Ledger Invariants, Reversals & Concurrency Safety", () => {
  it("enforces idempotency, conflict detection, immutable reversals, and zero-sum double-entry invariant", () => {
    const db = openBillingDatabase(":memory:");
    const ledger = new BillingLedger(db);

    ledger.createAccount("acct-1", "Acme SaaS");
    const grant = ledger.grantCredits("acct-1", 50_000_000, "grant-001", "Initial top-up $50");
    expect(grant.status).toBe("GRANTED");
    expect(grant.balanceMicroUsd).toBe(50_000_000);

    // Replay grant returns same entryId cleanly
    const grantReplay = ledger.grantCredits("acct-1", 50_000_000, "grant-001", "Initial top-up $50");
    expect(grantReplay.status).toBe("REPLAYED");
    expect(grantReplay.entryId).toBe(grant.entryId);

    // Meter 10M USD charge ($10)
    const charge = ledger.meterUsage({
      eventId: "evt-100",
      accountId: "acct-1",
      metric: "agent.run",
      quantity: 1,
      tiers: FLAT_10_USD_PER_CALL,
    });
    expect(charge.status).toBe("METERED");
    expect(charge.balanceMicroUsd).toBe(40_000_000);

    // Idempotent replay
    const replay = ledger.meterUsage({
      eventId: "evt-100",
      accountId: "acct-1",
      metric: "agent.run",
      quantity: 1,
      tiers: FLAT_10_USD_PER_CALL,
    });
    expect(replay.status).toBe("REPLAYED");
    expect(replay.balanceMicroUsd).toBe(40_000_000);

    // Conflicting payload with same eventId -> 409 IDEMPOTENCY_CONFLICT
    expect(() =>
      ledger.meterUsage({
        eventId: "evt-100",
        accountId: "acct-1",
        metric: "agent.run",
        quantity: 2,
        tiers: FLAT_10_USD_PER_CALL,
      })
    ).toThrowError(BillingError);

    // Immutable reversal restores $10 without deleting journal rows
    const rev = ledger.reverseEntry(charge.entryId!, "rev-evt-100", "Duplicate upstream trigger");
    expect(rev.balanceMicroUsd).toBe(50_000_000);

    const inv = ledger.verifyLedgerInvariant();
    expect(inv.valid).toBe(true);
    expect(inv.totalDebitsMicroUsd).toBe(inv.totalCreditsMicroUsd);
    expect(inv.unbalancedEntries).toEqual([]);
    expect(inv.balanceMismatches).toEqual([]);

    db.close();
  });

  it("prevents negative balance across a 20-way concurrent overdraft storm against $50 balance", async () => {
    const db = openBillingDatabase(":memory:");
    const ledger = new BillingLedger(db);
    ledger.createAccount("acct-storm", "Burst Client");
    ledger.grantCredits("acct-storm", 50_000_000, "grant-storm-50", "$50 credit");

    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        Promise.resolve().then(() =>
          ledger.meterUsage({
            eventId: `storm-evt-${i}`,
            accountId: "acct-storm",
            metric: "gpu.minute",
            quantity: 1,
            tiers: FLAT_10_USD_PER_CALL, // $10 per unit
          })
        )
      )
    );

    const succeeded = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    expect(succeeded.length).toBe(5);
    expect(rejected.length).toBe(15);
    expect(ledger.getAccount("acct-storm")?.balance_micro_usd).toBe(0);

    const inv = ledger.verifyLedgerInvariant();
    expect(inv.valid).toBe(true);
    db.close();
  });
});
