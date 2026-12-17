import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createBillingHttpServer } from "../src/http/server.js";
import { BillingLedger } from "../src/ledger/billingLedger.js";
import { BillingMetrics } from "../src/observability/metrics.js";
import { openBillingDatabase } from "../src/storage/database.js";

describe("Billing HTTP REST API End-to-End", () => {
  it("handles account lifecycle, credit grant, metered events, invoice close, invariant check & Prometheus metrics", async () => {
    const db = openBillingDatabase(":memory:");
    const ledger = new BillingLedger(db);
    const metrics = new BillingMetrics();
    const server = createBillingHttpServer(ledger, metrics);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      const accRes = await fetch(`${base}/v1/accounts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId: "cust-http-1", name: "HTTP Test Co" }),
      });
      expect(accRes.status).toBe(201);

      const grantRes = await fetch(`${base}/v1/accounts/cust-http-1/credits`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amountMicroUsd: 5_000_000, idempotencyKey: "topup-1" }),
      });
      expect(grantRes.status).toBe(201);

      // Meter 2,000,000 tokens ($0.85 = 850,000 microUsd)
      const meterRes = await fetch(`${base}/v1/events/meter`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          eventId: "http-evt-1",
          accountId: "cust-http-1",
          metric: "llm.tokens",
          quantity: 2_000_000,
        }),
      });
      expect(meterRes.status).toBe(201);
      const meterJson = (await meterRes.json()) as { costMicroUsd: number; balanceMicroUsd: number };
      expect(meterJson.costMicroUsd).toBe(850_000);
      expect(meterJson.balanceMicroUsd).toBe(4_150_000);

      const invRes = await fetch(`${base}/v1/accounts/cust-http-1/invoices/close`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          periodStart: "2020-01-01T00:00:00.000Z",
          periodEnd: "2099-01-01T00:00:00.000Z",
        }),
      });
      expect(invRes.status).toBe(201);
      const invJson = (await invRes.json()) as { invoice: { totalMicroUsd: number; eventCount: number } };
      expect(invJson.invoice.totalMicroUsd).toBe(850_000);
      expect(invJson.invoice.eventCount).toBe(1);

      const verifyRes = await fetch(`${base}/v1/ledger/verify`);
      expect(verifyRes.status).toBe(200);
      const verifyJson = (await verifyRes.json()) as { valid: boolean };
      expect(verifyJson.valid).toBe(true);

      const promRes = await fetch(`${base}/metrics`);
      const promText = await promRes.text();
      expect(promText).toContain('billing_usage_events_total{status="metered"} 1');
      expect(promText).toContain("billing_revenue_micro_usd_total 850000");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });
});
