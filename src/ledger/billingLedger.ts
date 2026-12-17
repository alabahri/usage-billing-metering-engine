import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { calculateTieredCost, DEFAULT_AI_TOKEN_TIERS, type PricingTier } from "../domain/pricing.js";

export class BillingError extends Error {
  constructor(
    public readonly code:
      | "ACCOUNT_NOT_FOUND"
      | "ACCOUNT_EXISTS"
      | "INVALID_AMOUNT"
      | "INSUFFICIENT_CREDITS"
      | "IDEMPOTENCY_CONFLICT"
      | "ENTRY_NOT_FOUND"
      | "ALREADY_REVERSED",
    public readonly httpStatus: number,
    message: string
  ) {
    super(message);
    this.name = "BillingError";
  }
}

function canonicalHash(value: unknown): string {
  const keys = value && typeof value === "object" && !Array.isArray(value)
    ? Object.keys(value as Record<string, unknown>).sort()
    : null;
  const serialized = keys
    ? JSON.stringify(value, keys)
    : JSON.stringify(value);
  return crypto.createHash("sha256").update(serialized, "utf8").digest("hex");
}

export interface AccountRow {
  account_id: string;
  name: string;
  currency: string;
  allow_overdraft: number;
  balance_micro_usd: number;
  created_at: string;
}

export interface MeterUsageInput {
  eventId: string;
  accountId: string;
  metric: string;
  quantity: number;
  tiers?: PricingTier[];
  timestampIso?: string;
}

export interface MeterUsageOutcome {
  status: "METERED" | "REPLAYED";
  eventId: string;
  entryId: string | null;
  costMicroUsd: number;
  balanceMicroUsd: number;
}

export interface LedgerInvariantReport {
  valid: boolean;
  totalEntries: number;
  totalDebitsMicroUsd: number;
  totalCreditsMicroUsd: number;
  unbalancedEntries: string[];
  balanceMismatches: Array<{
    accountId: string;
    storedBalance: number;
    ledgerDerivedBalance: number;
  }>;
}

export class BillingLedger {
  constructor(private readonly db: DatabaseSync) {}

  createAccount(accountId: string, name: string, allowOverdraft = false): AccountRow {
    const existing = this.getAccount(accountId);
    if (existing) {
      throw new BillingError("ACCOUNT_EXISTS", 409, `Account '${accountId}' already exists.`);
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO accounts (account_id, name, currency, allow_overdraft, balance_micro_usd, created_at)
         VALUES (?, ?, 'USD', ?, 0, ?)`
      )
      .run(accountId, name, allowOverdraft ? 1 : 0, now);
    return this.getAccount(accountId)!;
  }

  getAccount(accountId: string): AccountRow | null {
    const row = this.db
      .prepare("SELECT * FROM accounts WHERE account_id = ? LIMIT 1")
      .get(accountId) as unknown as AccountRow | undefined;
    return row ?? null;
  }

  grantCredits(
    accountId: string,
    amountMicroUsd: number,
    idempotencyKey: string,
    description = "Prepaid credit grant"
  ): { status: "GRANTED" | "REPLAYED"; entryId: string; balanceMicroUsd: number } {
    if (!Number.isInteger(amountMicroUsd) || amountMicroUsd <= 0) {
      throw new BillingError("INVALID_AMOUNT", 400, "Credit grant amountMicroUsd must be a positive integer.");
    }

    const payloadHash = canonicalHash({ accountId, amountMicroUsd, description });
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const existingEntry = this.db
        .prepare("SELECT entry_id, payload_hash, entry_type FROM journal_entries WHERE idempotency_key = ? LIMIT 1")
        .get(idempotencyKey) as { entry_id: string; payload_hash: string; entry_type: string } | undefined;

      if (existingEntry) {
        if (existingEntry.entry_type !== "credit_grant" || existingEntry.payload_hash !== payloadHash) {
          throw new BillingError(
            "IDEMPOTENCY_CONFLICT",
            409,
            `Idempotency key '${idempotencyKey}' already bound to a different grant.`
          );
        }
        const acct = this.getAccount(accountId)!;
        this.db.exec("COMMIT;");
        return {
          status: "REPLAYED",
          entryId: existingEntry.entry_id,
          balanceMicroUsd: acct.balance_micro_usd,
        };
      }

      const acct = this.getAccount(accountId);
      if (!acct) {
        throw new BillingError("ACCOUNT_NOT_FOUND", 404, `Account '${accountId}' not found.`);
      }

      const entryId = `je_${crypto.randomUUID()}`;
      const now = new Date().toISOString();
      const customerLedgerAcct = `customer_prepaid:${accountId}`;

      this.db
        .prepare(
          `INSERT INTO journal_entries (entry_id, idempotency_key, payload_hash, entry_type, account_id, description, created_at)
           VALUES (?, ?, ?, 'credit_grant', ?, ?, ?)`
        )
        .run(entryId, idempotencyKey, payloadHash, accountId, description, now);

      const lineStmt = this.db.prepare(
        "INSERT INTO ledger_lines (entry_id, ledger_account, side, amount_micro_usd) VALUES (?, ?, ?, ?)"
      );
      lineStmt.run(entryId, "platform_treasury", "debit", amountMicroUsd);
      lineStmt.run(entryId, customerLedgerAcct, "credit", amountMicroUsd);

      this.db
        .prepare("UPDATE accounts SET balance_micro_usd = balance_micro_usd + ? WHERE account_id = ?")
        .run(amountMicroUsd, accountId);

      const updated = this.getAccount(accountId)!;
      this.db.exec("COMMIT;");
      return {
        status: "GRANTED",
        entryId,
        balanceMicroUsd: updated.balance_micro_usd,
      };
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  meterUsage(input: MeterUsageInput): MeterUsageOutcome {
    const tiers = input.tiers ?? DEFAULT_AI_TOKEN_TIERS;
    const cost = calculateTieredCost(input.quantity, tiers);
    const idempotencyKey = `meter:${input.eventId}`;
    const payloadHash = canonicalHash({
      eventId: input.eventId,
      accountId: input.accountId,
      metric: input.metric,
      quantity: input.quantity,
    });

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const existingEntry = this.db
        .prepare("SELECT entry_id, payload_hash, entry_type FROM journal_entries WHERE idempotency_key = ? LIMIT 1")
        .get(idempotencyKey) as { entry_id: string; payload_hash: string; entry_type: string } | undefined;

      if (existingEntry) {
        if (existingEntry.entry_type !== "usage_charge" || existingEntry.payload_hash !== payloadHash) {
          throw new BillingError(
            "IDEMPOTENCY_CONFLICT",
            409,
            `Usage event '${input.eventId}' already exists with different payload.`
          );
        }
        const prevEvent = this.db
          .prepare("SELECT cost_micro_usd FROM usage_events WHERE event_id = ?")
          .get(input.eventId) as { cost_micro_usd: number };
        const acct = this.getAccount(input.accountId)!;
        this.db.exec("COMMIT;");
        return {
          status: "REPLAYED",
          eventId: input.eventId,
          entryId: existingEntry.entry_id,
          costMicroUsd: prevEvent.cost_micro_usd,
          balanceMicroUsd: acct.balance_micro_usd,
        };
      }

      // Check zero-cost usage event dedup too
      const existingZeroEvent = this.db
        .prepare("SELECT account_id, metric, quantity, cost_micro_usd FROM usage_events WHERE event_id = ? LIMIT 1")
        .get(input.eventId) as
        | { account_id: string; metric: string; quantity: number; cost_micro_usd: number }
        | undefined;
      if (existingZeroEvent) {
        if (
          existingZeroEvent.account_id !== input.accountId ||
          existingZeroEvent.metric !== input.metric ||
          existingZeroEvent.quantity !== input.quantity
        ) {
          throw new BillingError(
            "IDEMPOTENCY_CONFLICT",
            409,
            `Usage event '${input.eventId}' already exists with different payload.`
          );
        }
        const acct = this.getAccount(input.accountId)!;
        this.db.exec("COMMIT;");
        return {
          status: "REPLAYED",
          eventId: input.eventId,
          entryId: null,
          costMicroUsd: existingZeroEvent.cost_micro_usd,
          balanceMicroUsd: acct.balance_micro_usd,
        };
      }

      const acct = this.getAccount(input.accountId);
      if (!acct) {
        throw new BillingError("ACCOUNT_NOT_FOUND", 404, `Account '${input.accountId}' not found.`);
      }

      if (acct.allow_overdraft === 0 && acct.balance_micro_usd < cost.totalMicroUsd) {
        throw new BillingError(
          "INSUFFICIENT_CREDITS",
          402,
          `Insufficient credits on '${input.accountId}': balance=${acct.balance_micro_usd} microUsd, required=${cost.totalMicroUsd} microUsd.`
        );
      }

      const now = input.timestampIso ?? new Date().toISOString();
      let entryId: string | null = null;

      if (cost.totalMicroUsd > 0) {
        entryId = `je_${crypto.randomUUID()}`;
        this.db
          .prepare(
            `INSERT INTO journal_entries (entry_id, idempotency_key, payload_hash, entry_type, account_id, description, created_at)
             VALUES (?, ?, ?, 'usage_charge', ?, ?, ?)`
          )
          .run(
            entryId,
            idempotencyKey,
            payloadHash,
            input.accountId,
            `Usage charge: ${input.metric} (${input.quantity} units)`,
            now
          );

        const lineStmt = this.db.prepare(
          "INSERT INTO ledger_lines (entry_id, ledger_account, side, amount_micro_usd) VALUES (?, ?, ?, ?)"
        );
        lineStmt.run(entryId, `customer_prepaid:${input.accountId}`, "debit", cost.totalMicroUsd);
        lineStmt.run(entryId, `platform_revenue:${input.metric}`, "credit", cost.totalMicroUsd);

        this.db
          .prepare("UPDATE accounts SET balance_micro_usd = balance_micro_usd - ? WHERE account_id = ?")
          .run(cost.totalMicroUsd, input.accountId);
      }

      this.db
        .prepare(
          `INSERT INTO usage_events (event_id, account_id, metric, quantity, cost_micro_usd, entry_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.eventId,
          input.accountId,
          input.metric,
          input.quantity,
          cost.totalMicroUsd,
          entryId,
          now
        );

      const updated = this.getAccount(input.accountId)!;
      this.db.exec("COMMIT;");
      return {
        status: "METERED",
        eventId: input.eventId,
        entryId,
        costMicroUsd: cost.totalMicroUsd,
        balanceMicroUsd: updated.balance_micro_usd,
      };
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  reverseEntry(
    originalEntryId: string,
    idempotencyKey: string,
    reason: string
  ): { reversalEntryId: string; balanceMicroUsd: number } {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const existingRev = this.db
        .prepare("SELECT entry_id, account_id FROM journal_entries WHERE idempotency_key = ? LIMIT 1")
        .get(idempotencyKey) as { entry_id: string; account_id: string } | undefined;
      if (existingRev) {
        const acct = this.getAccount(existingRev.account_id)!;
        this.db.exec("COMMIT;");
        return { reversalEntryId: existingRev.entry_id, balanceMicroUsd: acct.balance_micro_usd };
      }

      const orig = this.db
        .prepare("SELECT * FROM journal_entries WHERE entry_id = ? LIMIT 1")
        .get(originalEntryId) as { entry_id: string; account_id: string; entry_type: string } | undefined;
      if (!orig) {
        throw new BillingError("ENTRY_NOT_FOUND", 404, `Journal entry '${originalEntryId}' not found.`);
      }

      const lines = this.db
        .prepare("SELECT ledger_account, side, amount_micro_usd FROM ledger_lines WHERE entry_id = ?")
        .all(originalEntryId) as Array<{
        ledger_account: string;
        side: "debit" | "credit";
        amount_micro_usd: number;
      }>;

      const reversalEntryId = `je_rev_${crypto.randomUUID().slice(0, 12)}`;
      const now = new Date().toISOString();

      this.db
        .prepare(
          `INSERT INTO journal_entries (entry_id, idempotency_key, payload_hash, entry_type, account_id, description, created_at)
           VALUES (?, ?, ?, 'reversal', ?, ?, ?)`
        )
        .run(
          reversalEntryId,
          idempotencyKey,
          canonicalHash({ originalEntryId, reason }),
          orig.account_id,
          `Reversal of ${originalEntryId}: ${reason}`,
          now
        );

      const lineStmt = this.db.prepare(
        "INSERT INTO ledger_lines (entry_id, ledger_account, side, amount_micro_usd) VALUES (?, ?, ?, ?)"
      );
      const customerLedgerAcct = `customer_prepaid:${orig.account_id}`;
      let customerBalanceDelta = 0;

      for (const l of lines) {
        const flippedSide = l.side === "debit" ? "credit" : "debit";
        lineStmt.run(reversalEntryId, l.ledger_account, flippedSide, l.amount_micro_usd);
        if (l.ledger_account === customerLedgerAcct) {
          customerBalanceDelta += flippedSide === "credit" ? l.amount_micro_usd : -l.amount_micro_usd;
        }
      }

      if (customerBalanceDelta !== 0) {
        this.db
          .prepare("UPDATE accounts SET balance_micro_usd = balance_micro_usd + ? WHERE account_id = ?")
          .run(customerBalanceDelta, orig.account_id);
      }

      const acct = this.getAccount(orig.account_id)!;
      this.db.exec("COMMIT;");
      return { reversalEntryId, balanceMicroUsd: acct.balance_micro_usd };
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  closeInvoice(accountId: string, periodStart: string, periodEnd: string) {
    const acct = this.getAccount(accountId);
    if (!acct) {
      throw new BillingError("ACCOUNT_NOT_FOUND", 404, `Account '${accountId}' not found.`);
    }

    const agg = this.db
      .prepare(
        `SELECT COALESCE(SUM(cost_micro_usd), 0) AS total_micro_usd, COUNT(*) AS event_count
         FROM usage_events
         WHERE account_id = ? AND created_at >= ? AND created_at <= ?`
      )
      .get(accountId, periodStart, periodEnd) as { total_micro_usd: number; event_count: number };

    const invoiceId = `inv_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO invoices (invoice_id, account_id, period_start, period_end, total_micro_usd, event_count, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'finalized', ?)`
      )
      .run(invoiceId, accountId, periodStart, periodEnd, agg.total_micro_usd, agg.event_count, now);

    return {
      invoiceId,
      accountId,
      periodStart,
      periodEnd,
      totalMicroUsd: agg.total_micro_usd,
      eventCount: agg.event_count,
      status: "finalized" as const,
      createdAt: now,
    };
  }

  verifyLedgerInvariant(): LedgerInvariantReport {
    const totals = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN side = 'debit' THEN amount_micro_usd ELSE 0 END), 0) AS total_debits,
           COALESCE(SUM(CASE WHEN side = 'credit' THEN amount_micro_usd ELSE 0 END), 0) AS total_credits
         FROM ledger_lines`
      )
      .get() as { total_debits: number; total_credits: number };

    const entryCount = (
      this.db.prepare("SELECT COUNT(*) AS cnt FROM journal_entries").get() as { cnt: number }
    ).cnt;

    const unbalancedRows = this.db
      .prepare(
        `SELECT entry_id
         FROM ledger_lines
         GROUP BY entry_id
         HAVING SUM(CASE WHEN side = 'debit' THEN amount_micro_usd ELSE 0 END)
             != SUM(CASE WHEN side = 'credit' THEN amount_micro_usd ELSE 0 END)`
      )
      .all() as Array<{ entry_id: string }>;

    const accounts = this.db.prepare("SELECT account_id, balance_micro_usd FROM accounts").all() as Array<{
      account_id: string;
      balance_micro_usd: number;
    }>;

    const balanceMismatches: LedgerInvariantReport["balanceMismatches"] = [];
    const balStmt = this.db.prepare(
      `SELECT COALESCE(SUM(CASE WHEN side = 'credit' THEN amount_micro_usd ELSE -amount_micro_usd END), 0) AS derived
       FROM ledger_lines WHERE ledger_account = ?`
    );

    for (const a of accounts) {
      const derivedRow = balStmt.get(`customer_prepaid:${a.account_id}`) as { derived: number };
      if (derivedRow.derived !== a.balance_micro_usd) {
        balanceMismatches.push({
          accountId: a.account_id,
          storedBalance: a.balance_micro_usd,
          ledgerDerivedBalance: derivedRow.derived,
        });
      }
    }

    const valid =
      totals.total_debits === totals.total_credits &&
      unbalancedRows.length === 0 &&
      balanceMismatches.length === 0;

    return {
      valid,
      totalEntries: entryCount,
      totalDebitsMicroUsd: totals.total_debits,
      totalCreditsMicroUsd: totals.total_credits,
      unbalancedEntries: unbalancedRows.map((r) => r.entry_id),
      balanceMismatches,
    };
  }
}
