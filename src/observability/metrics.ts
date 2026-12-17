export class BillingMetrics {
  private meteredTotal = 0;
  private replayedTotal = 0;
  private overdraftBlocks = 0;
  private creditsGrantedTotal = 0;
  private revenueMicroUsd = 0;

  recordMeter(status: "METERED" | "REPLAYED", costMicroUsd: number): void {
    if (status === "REPLAYED") {
      this.replayedTotal += 1;
    } else {
      this.meteredTotal += 1;
      this.revenueMicroUsd += costMicroUsd;
    }
  }

  recordOverdraftBlocked(): void {
    this.overdraftBlocks += 1;
  }

  recordGrant(status: "GRANTED" | "REPLAYED"): void {
    if (status === "GRANTED") this.creditsGrantedTotal += 1;
  }

  renderPrometheusText(): string {
    return [
      "# HELP billing_usage_events_total Usage metering calls by idempotency outcome.",
      "# TYPE billing_usage_events_total counter",
      `billing_usage_events_total{status="metered"} ${this.meteredTotal}`,
      `billing_usage_events_total{status="replayed"} ${this.replayedTotal}`,
      "# HELP billing_overdraft_rejections_total Insufficient-credit rejections enforcing zero negative balances.",
      "# TYPE billing_overdraft_rejections_total counter",
      `billing_overdraft_rejections_total ${this.overdraftBlocks}`,
      "# HELP billing_credit_grants_total Credit grant transactions committed.",
      "# TYPE billing_credit_grants_total counter",
      `billing_credit_grants_total ${this.creditsGrantedTotal}`,
      "# HELP billing_revenue_micro_usd_total Total integer micro-USD metered revenue.",
      "# TYPE billing_revenue_micro_usd_total counter",
      `billing_revenue_micro_usd_total ${this.revenueMicroUsd}`,
    ].join("\n") + "\n";
  }
}
