import { createHmac, timingSafeEqual } from "node:crypto";

const PREFIX = "sha256=";

/**
 * Checks the `x-hub-signature-256` header of a webhook.
 * The HMAC is computed over the raw bytes of the body. The compare is constant-time.
 * Returns false for any bad input and never throws.
 */
export function verifyWebhookSignature(secret: string, body: Buffer | string, header: string | undefined): boolean {
  try {
    if (typeof secret !== "string" || secret === "" || typeof header !== "string") return false;
    const expected = Buffer.from(PREFIX + createHmac("sha256", secret).update(body).digest("hex"), "utf8");
    const actual = Buffer.from(header, "utf8");
    // timingSafeEqual throws on different lengths, so check the length first.
    if (actual.length !== expected.length) return false;
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}
