import { describe, expect, it } from "vitest";
import { calculateTieredCost, DEFAULT_AI_TOKEN_TIERS } from "../src/domain/pricing.js";
import { signWebhookPayload, verifyWebhookSignature } from "../src/security/webhookSignature.js";

describe("Integer Micro-USD Tiered Pricing & HMAC Webhook Signatures", () => {
  it("calculates exact graduated tier pricing without floating-point drift", () => {
    // 500,000 tokens in Tier 1 ($0.50 / 1M => 500 microUsd per 1k = 250,000 microUsd = $0.25)
    const tier1 = calculateTieredCost(500_000, DEFAULT_AI_TOKEN_TIERS);
    expect(tier1.totalMicroUsd).toBe(250_000);

    // 2,000,000 tokens:
    // First 1,000,000 @ 500/1k = 500,000 microUsd
    // Next  1,000,000 @ 350/1k = 350,000 microUsd
    // Total = 850,000 microUsd ($0.85 exact)
    const multi = calculateTieredCost(2_000_000, DEFAULT_AI_TOKEN_TIERS);
    expect(multi.totalMicroUsd).toBe(850_000);
    expect(multi.breakdown.length).toBe(2);

    // Zero units costs 0
    expect(calculateTieredCost(0, DEFAULT_AI_TOKEN_TIERS).totalMicroUsd).toBe(0);
  });

  it("verifies signed webhooks and blocks tampered payloads, wrong secrets, and stale replays", () => {
    const secret = "whsec_test_secret_123456";
    const body = JSON.stringify({ eventId: "evt_1", quantity: 1000 });
    const header = signWebhookPayload(body, secret, 1_700_000_000);

    expect(verifyWebhookSignature(body, header, secret, { nowSeconds: 1_700_000_050 }).valid).toBe(true);
    expect(verifyWebhookSignature(body + " ", header, secret, { nowSeconds: 1_700_000_050 }).valid).toBe(false);
    expect(verifyWebhookSignature(body, header, "wrong_secret", { nowSeconds: 1_700_000_050 }).valid).toBe(false);
    expect(verifyWebhookSignature(body, header, secret, { nowSeconds: 1_700_000_500, maxAgeSeconds: 300 }).valid).toBe(false);
  });
});
