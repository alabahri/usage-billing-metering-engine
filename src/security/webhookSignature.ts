import crypto from "node:crypto";

export function signWebhookPayload(
  rawBody: string,
  secret: string,
  timestampSeconds = Math.floor(Date.now() / 1000)
): string {
  const signedPayload = `${timestampSeconds}.${rawBody}`;
  const sigHex = crypto
    .createHmac("sha256", secret)
    .update(signedPayload, "utf8")
    .digest("hex");
  return `t=${timestampSeconds},v1=${sigHex}`;
}

export function verifyWebhookSignature(
  rawBody: string,
  header: string | undefined,
  secret: string,
  options: { nowSeconds?: number; maxAgeSeconds?: number } = {}
): { valid: boolean; reason?: string } {
  if (!header) {
    return { valid: false, reason: "Missing signature header." };
  }

  let timestampStr = "";
  let sigHex = "";
  for (const part of header.split(",")) {
    const [k, v] = part.split("=", 2);
    if (k?.trim() === "t" && v) timestampStr = v.trim();
    if (k?.trim() === "v1" && v) sigHex = v.trim();
  }

  if (!timestampStr || !sigHex) {
    return { valid: false, reason: "Malformed signature header (expected t=...,v1=...)." };
  }

  const ts = Number(timestampStr);
  if (!Number.isFinite(ts)) {
    return { valid: false, reason: "Invalid timestamp in signature header." };
  }

  const nowSec = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const maxAge = options.maxAgeSeconds ?? 300;
  if (Math.abs(nowSec - ts) > maxAge) {
    return { valid: false, reason: `Webhook timestamp outside ${maxAge}s replay window.` };
  }

  const expectedHex = crypto
    .createHmac("sha256", secret)
    .update(`${timestampStr}.${rawBody}`, "utf8")
    .digest("hex");

  const providedBuf = Buffer.from(sigHex, "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return { valid: false, reason: "Signature mismatch." };
  }

  return { valid: true };
}
