import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export function openBillingDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      account_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      allow_overdraft INTEGER NOT NULL DEFAULT 0,
      balance_micro_usd INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS journal_entries (
      entry_id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      payload_hash TEXT NOT NULL,
      entry_type TEXT NOT NULL CHECK (entry_type IN ('credit_grant', 'usage_charge', 'reversal')),
      account_id TEXT NOT NULL,
      description TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (account_id) REFERENCES accounts(account_id) ON DELETE RESTRICT
    );

    CREATE TABLE IF NOT EXISTS ledger_lines (
      line_id INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id TEXT NOT NULL,
      ledger_account TEXT NOT NULL,
      side TEXT NOT NULL CHECK (side IN ('debit', 'credit')),
      amount_micro_usd INTEGER NOT NULL CHECK (amount_micro_usd > 0),
      FOREIGN KEY (entry_id) REFERENCES journal_entries(entry_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS usage_events (
      event_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      metric TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      cost_micro_usd INTEGER NOT NULL,
      entry_id TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (account_id) REFERENCES accounts(account_id) ON DELETE RESTRICT
    );

    CREATE TABLE IF NOT EXISTS invoices (
      invoice_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      period_start TEXT NOT NULL,
      period_end TEXT NOT NULL,
      total_micro_usd INTEGER NOT NULL,
      event_count INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('finalized')),
      created_at TEXT NOT NULL,
      FOREIGN KEY (account_id) REFERENCES accounts(account_id) ON DELETE RESTRICT
    );
  `);

  return db;
}
