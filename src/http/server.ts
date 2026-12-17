import http from "node:http";
import { z } from "zod";
import { BillingError, type BillingLedger } from "../ledger/billingLedger.js";
import type { BillingMetrics } from "../observability/metrics.js";

const createAccountSchema = z.object({
  accountId: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  allowOverdraft: z.boolean().default(false),
});

const grantCreditsSchema = z.object({
  amountMicroUsd: z.number().int().positive(),
  idempotencyKey: z.string().min(1).max(128),
  description: z.string().max(200).optional(),
});

const meterSchema = z.object({
  eventId: z.string().min(1).max(128),
  accountId: z.string().min(1).max(64),
  metric: z.string().min(1).max(64),
  quantity: z.number().int().nonnegative(),
});

const invoiceSchema = z.object({
  periodStart: z.string().min(1),
  periodEnd: z.string().min(1),
});

function readJson(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("Invalid JSON body."));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

export function createBillingHttpServer(ledger: BillingLedger, metrics: BillingMetrics): http.Server {
  return http.createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const urlPath = (req.url ?? "/").split("?")[0] ?? "/";

    try {
      if (method === "GET" && urlPath === "/healthz") {
        return sendJson(res, 200, { status: "ok", service: "usage-billing-metering-engine" });
      }
      if (method === "GET" && urlPath === "/metrics") {
        res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
        return res.end(metrics.renderPrometheusText());
      }
      if (method === "GET" && urlPath === "/v1/ledger/verify") {
        const report = ledger.verifyLedgerInvariant();
        return sendJson(res, report.valid ? 200 : 409, report);
      }

      if (method === "POST" && urlPath === "/v1/accounts") {
        const body = createAccountSchema.parse(await readJson(req));
        const account = ledger.createAccount(body.accountId, body.name, body.allowOverdraft);
        return sendJson(res, 201, { account });
      }

      const creditsMatch = /^\/v1\/accounts\/([^/]+)\/credits$/.exec(urlPath);
      if (method === "POST" && creditsMatch) {
        const accountId = decodeURIComponent(creditsMatch[1]!);
        const body = grantCreditsSchema.parse(await readJson(req));
        const out = ledger.grantCredits(accountId, body.amountMicroUsd, body.idempotencyKey, body.description);
        metrics.recordGrant(out.status);
        return sendJson(res, out.status === "REPLAYED" ? 200 : 201, out);
      }

      const balMatch = /^\/v1\/accounts\/([^/]+)\/balance$/.exec(urlPath);
      if (method === "GET" && balMatch) {
        const accountId = decodeURIComponent(balMatch[1]!);
        const acct = ledger.getAccount(accountId);
        if (!acct) return sendJson(res, 404, { error: "ACCOUNT_NOT_FOUND" });
        return sendJson(res, 200, { account: acct });
      }

      if (method === "POST" && urlPath === "/v1/events/meter") {
        const body = meterSchema.parse(await readJson(req));
        try {
          const out = ledger.meterUsage(body);
          metrics.recordMeter(out.status, out.costMicroUsd);
          return sendJson(res, out.status === "REPLAYED" ? 200 : 201, out);
        } catch (err) {
          if (err instanceof BillingError && err.code === "INSUFFICIENT_CREDITS") {
            metrics.recordOverdraftBlocked();
          }
          throw err;
        }
      }

      const invMatch = /^\/v1\/accounts\/([^/]+)\/invoices\/close$/.exec(urlPath);
      if (method === "POST" && invMatch) {
        const accountId = decodeURIComponent(invMatch[1]!);
        const body = invoiceSchema.parse(await readJson(req));
        const invoice = ledger.closeInvoice(accountId, body.periodStart, body.periodEnd);
        return sendJson(res, 201, { invoice });
      }

      return sendJson(res, 404, { error: "NOT_FOUND" });
    } catch (err) {
      if (err instanceof BillingError) {
        return sendJson(res, err.httpStatus, { error: err.code, message: err.message });
      }
      if (err instanceof z.ZodError) {
        return sendJson(res, 400, { error: "VALIDATION_ERROR", issues: err.issues });
      }
      const msg = err instanceof Error ? err.message : "Bad request";
      return sendJson(res, 400, { error: "BAD_REQUEST", message: msg });
    }
  });
}
