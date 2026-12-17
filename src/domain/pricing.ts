export interface PricingTier {
  upToUnits: number | null; // null = infinity (catch-all final tier)
  microUsdPerBlock: number; // integer micro-USD (1 USD = 1,000,000 microUsd)
  blockSize: number; // e.g., 1000 tokens or 1 API call
}

export interface TierBreakdownItem {
  tierIndex: number;
  unitsBilled: number;
  microUsdPerBlock: number;
  blockSize: number;
  costMicroUsd: number;
}

export interface PricingCalculationResult {
  quantity: number;
  totalMicroUsd: number;
  breakdown: TierBreakdownItem[];
}

export const DEFAULT_AI_TOKEN_TIERS: PricingTier[] = [
  { upToUnits: 1_000_000, microUsdPerBlock: 500, blockSize: 1000 }, // $0.50 / 1M up to 1M
  { upToUnits: 10_000_000, microUsdPerBlock: 350, blockSize: 1000 }, // $0.35 / 1M for 1M..10M
  { upToUnits: null, microUsdPerBlock: 200, blockSize: 1000 }, // $0.20 / 1M above 10M
];

/**
 * Exact integer micro-USD graduated tier pricing calculator.
 * Uses integer math (`Math.ceil((tierUnits * rate) / blockSize)` via integer division)
 * to eliminate IEEE-754 floating-point drift on financial ledgers.
 */
export function calculateTieredCost(
  quantity: number,
  tiers: PricingTier[]
): PricingCalculationResult {
  if (!Number.isInteger(quantity) || quantity < 0) {
    throw new Error(`Invalid quantity '${quantity}': must be a non-negative integer.`);
  }
  if (tiers.length === 0) {
    throw new Error("Pricing tiers array must not be empty.");
  }

  let remaining = quantity;
  let prevCap = 0;
  let totalMicroUsd = 0;
  const breakdown: TierBreakdownItem[] = [];

  for (let i = 0; i < tiers.length && remaining > 0; i++) {
    const tier = tiers[i]!;
    if (!Number.isInteger(tier.microUsdPerBlock) || tier.microUsdPerBlock < 0) {
      throw new Error(`Tier ${i} microUsdPerBlock must be a non-negative integer.`);
    }
    if (!Number.isInteger(tier.blockSize) || tier.blockSize <= 0) {
      throw new Error(`Tier ${i} blockSize must be a positive integer.`);
    }

    let tierUnits = remaining;
    if (tier.upToUnits !== null) {
      if (tier.upToUnits <= prevCap) {
        throw new Error(`Tier ${i} upToUnits (${tier.upToUnits}) must strictly exceed previous tier (${prevCap}).`);
      }
      const capacity = tier.upToUnits - prevCap;
      tierUnits = Math.min(remaining, capacity);
      prevCap = tier.upToUnits;
    }

    // Integer ceiling: (tierUnits * microUsdPerBlock + blockSize - 1) / blockSize
    const numerator = BigInt(tierUnits) * BigInt(tier.microUsdPerBlock);
    const denom = BigInt(tier.blockSize);
    const costBig = tierUnits === 0 ? 0n : (numerator + denom - 1n) / denom;
    const costMicroUsd = Number(costBig);

    totalMicroUsd += costMicroUsd;
    breakdown.push({
      tierIndex: i,
      unitsBilled: tierUnits,
      microUsdPerBlock: tier.microUsdPerBlock,
      blockSize: tier.blockSize,
      costMicroUsd,
    });
    remaining -= tierUnits;
  }

  if (remaining > 0) {
    throw new Error("Pricing tiers did not include an unbounded final tier (upToUnits: null).");
  }

  return { quantity, totalMicroUsd, breakdown };
}
