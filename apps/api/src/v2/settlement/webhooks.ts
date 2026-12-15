import { createHash } from "node:crypto";
import { checkRapydWebhook, rapydWebhookEvent, rapydWebhookHeaderShape, rapydWebhookRecognition } from "../../providers/rapyd.ts";
import type { V2Context } from "../context.ts";
import { type PayoutOutcome, readAuthoritative } from "./payouts.ts";

/**
 * Rapyd payout callbacks.
 *
 * Authenticated with the existing verification (salt, timestamp and signature
 * headers; HMAC over the registered URL, the exact raw body and both keys;
 * 300-second window). A callback never sets a payout state: it is recorded
 * once per provider event id and triggers an authoritative provider read of
 * the payout it names. Replays and duplicates are acknowledged without a
 * second read; out-of-order callbacks are harmless because only the provider's
 * current record, checked against the stored request, moves the state, and
 * states only move forward. A missing callback changes nothing: the worker
 * polls every open payout.
 */

/**
 * Result of one callback. `diagnostic` is for the server log only (never the response): a refusal or
 * non-recognition category with bounded, sanitized header facts. It never contains a salt, signature,
 * key, raw body or beneficiary data.
 */
export type WebhookResult = { status: number; body: Record<string, unknown>; diagnostic?: Record<string, unknown> };

/**
 * Handles one callback.
 *
 * Inputs:
 *   ctx - Service context.
 *   rawBody - Exact request bytes as text.
 *   headers - Request headers.
 *
 * Returns:
 *   HTTP status and a small JSON body. Never echoes the payload.
 *
 * Errors: None (failures map to a status).
 */
export async function handleRapydWebhook(ctx: V2Context, rawBody: string, headers: Record<string, unknown>): Promise<WebhookResult> {
  const settlement = ctx.settlement;
  if (settlement == null || settlement.config.webhookUrl === null || settlement.webhookCredentials === null) {
    return { status: 503, body: { received: false, reason: "NOT_CONFIGURED" } };
  }
  const nowSeconds = Math.floor(ctx.now().getTime() / 1000);
  const checked = checkRapydWebhook({ ...settlement.webhookCredentials, url: settlement.config.webhookUrl }, rawBody, headers, nowSeconds);
  if (!checked.ok) {
    return { status: 401, body: { received: false, reason: "PROVIDER_SIGNATURE_INVALID" },
      diagnostic: { outcome: "REJECTED", reason: checked.reason, headers: rapydWebhookHeaderShape(headers, rawBody.length, nowSeconds) } };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: { received: false, reason: "INVALID_JSON" } };
  }
  const event = rapydWebhookEvent(parsed);
  if (event === null) {
    return { status: 200, body: { received: true, outcome: "IGNORED" }, diagnostic: { outcome: "IGNORED", recognition: rapydWebhookRecognition(parsed) } };
  }
  const type = String((parsed as { type?: unknown }).type).slice(0, 64);
  const payout = (await ctx.pool.query<{ payout_id: string }>(
    `SELECT payout_id FROM v2_usd_payouts WHERE merchant_reference = $1 AND pool_id = $2`, [event.transferId, settlement.config.poolId])).rows[0];
  const inserted = await ctx.pool.query<{ event_id: string }>(
    `INSERT INTO v2_usd_payout_events (provider, provider_event_id, event_type, merchant_reference, payout_id, payload_sha256, provider_timestamp, received_at)
     VALUES ('rapyd', $1, $2, $3, $4, $5, $6, $7) ON CONFLICT (provider, provider_event_id) DO NOTHING RETURNING event_id`,
    [event.id, type, event.transferId, payout?.payout_id ?? null, createHash("sha256").update(rawBody).digest(), Number(headers.timestamp), ctx.now()]);
  if (inserted.rows[0] === undefined) return { status: 200, body: { received: true, outcome: "DUPLICATE" } };
  let outcome: PayoutOutcome | "UNKNOWN_REFERENCE" | "READ_FAILED";
  if (payout === undefined) {
    outcome = "UNKNOWN_REFERENCE";
  } else {
    try {
      outcome = await readAuthoritative(ctx, payout.payout_id);
    } catch {
      outcome = "READ_FAILED";
    }
  }
  await ctx.pool.query(`UPDATE v2_usd_payout_events SET processed_at = $2, outcome = $3 WHERE event_id = $1`, [inserted.rows[0].event_id, ctx.now(), outcome]);
  return { status: 200, body: { received: true, outcome } };
}
