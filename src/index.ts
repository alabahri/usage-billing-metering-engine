import { createBillingHttpServer } from "./http/server.js";
import { BillingLedger } from "./ledger/billingLedger.js";
import { BillingMetrics } from "./observability/metrics.js";
import { openBillingDatabase } from "./storage/database.js";

const PORT = Number(process.env.PORT ?? 3200);
const DB_PATH = process.env.DB_PATH ?? "./data/billing-ledger.db";

const db = openBillingDatabase(DB_PATH);
const ledger = new BillingLedger(db);
const metrics = new BillingMetrics();
const server = createBillingHttpServer(ledger, metrics);

server.listen(PORT, "0.0.0.0", () => {
  console.log(`usage-billing-metering-engine listening on :${PORT} (db=${DB_PATH})`);
});

const shutdown = () => {
  server.close(() => {
    db.close();
    process.exit(0);
  });
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
