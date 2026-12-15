// FE-M6.4 physical acceptance: per-payment stage timings from the devnet acceptance database (read-only session).
// Server stages come from Core's own timestamps; browser stages from the client timings the app reports.
// Usage: node stage-report.mts [minutes=120]
import { createRequire } from "node:module";
const require = createRequire("/private/tmp/payblo-m6/core-fc0e313/apps/api/package.json");
const { Client } = require("pg");
const minutes = Number(process.argv[2] ?? "120");
const db = new Client({ connectionString: "postgres://m6_local@127.0.0.1:55546/payblo_fe64_devnet", options: "-c default_transaction_read_only=on" });
await db.connect();
const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
const ms = (a?: Date | null, b?: Date | null) => (a && b ? Math.round(b.getTime() - a.getTime()) : null);
const intents = await q(`SELECT i.intent_id, i.kind, i.state, i.created_at, r.label, r.created_at AS invoice_created_at, r.request_id
  FROM v2_payment_intents i LEFT JOIN v2_payment_requests r ON r.request_id = i.payment_request_id
  WHERE i.created_at > now() - make_interval(mins => $1) ORDER BY i.created_at`, [minutes]);
const report = [];
for (const intent of intents) {
  const [quote] = await q(`SELECT min(created_at) AS at FROM v2_funding_quotes WHERE intent_id = $1`, [intent.intent_id]);
  const [tx] = await q(`SELECT created_at, signed_at, first_submitted_at, confirmed_at, finalized_at, signature FROM v2_transactions
    WHERE intent_id = $1 AND signature IS NOT NULL ORDER BY created_at DESC LIMIT 1`, [intent.intent_id]);
  const [receipt] = await q(`SELECT created_at, confirmed_at, finalized_at, commitment FROM v2_receipts WHERE intent_id = $1 AND status = 'ACTIVE'
    ORDER BY (commitment = 'finalized') DESC LIMIT 1`, [intent.intent_id]);
  const notified = intent.request_id ? (await q(`SELECT min(created_at) FILTER (WHERE payload->>'payment' = 'CONFIRMED') AS confirmed,
      min(created_at) FILTER (WHERE payload->>'payment' = 'FINALIZED') AS finalized FROM v2_status_events
    WHERE stream = 'request' AND subject_id = $1`, [intent.request_id]))[0] : null;
  const client = Object.fromEntries((await q(`SELECT metric, duration_ms FROM v2_client_timings WHERE intent_id = $1`, [intent.intent_id]))
    .map((row: { metric: string; duration_ms: number }) => [row.metric, row.duration_ms]));
  report.push({
    intent: intent.intent_id, kind: intent.kind, invoice: intent.label, state: intent.state, signature: tx?.signature ?? null,
    serverMs: {
      invoiceCreatedToCheckoutOpened: ms(intent.invoice_created_at, intent.created_at),
      checkoutOpenedToFundingQuote: ms(intent.created_at, quote?.at),
      preparedToSigned: ms(tx?.created_at, tx?.signed_at),
      signedToSubmitted: ms(tx?.signed_at, tx?.first_submitted_at),
      submittedToConfirmed: ms(tx?.first_submitted_at, tx?.confirmed_at ?? receipt?.confirmed_at),
      submittedToFinalized: ms(tx?.first_submitted_at, tx?.finalized_at ?? receipt?.finalized_at),
      finalizedToMerchantPaidEvent: ms(receipt?.finalized_at, notified?.finalized),
      confirmedToMerchantConfirmedEvent: ms(receipt?.confirmed_at, notified?.confirmed),
    },
    browserMs: client,
  });
}
await db.end();
console.log(JSON.stringify(report, null, 1));
