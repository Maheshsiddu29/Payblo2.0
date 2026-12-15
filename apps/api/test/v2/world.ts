import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { generateKeyPair, getAddressFromPublicKey, getBase58Decoder, getTransactionDecoder, getTransactionEncoder, partiallySignTransaction } from "@solana/kit";
import {
  CLUSTER_PROFILES,
  type ReferencePrice,
  parsePaymentIntentView,
  parsePublicRequestStatus,
  parseQuoteSet,
} from "@payblo/shared/v2";
import type { V2Context } from "../../src/v2/context.ts";
import { associatedTokenAccount } from "../../src/v2/intents.ts";
import type { PriceSource } from "../../src/v2/market/coingecko.ts";
import { registerV2Routes } from "../../src/v2/routes.ts";
import type { SolanaRpcPort } from "../../src/v2/solana/rpc.ts";
import { createFailoverRpc } from "../../src/v2/solana/failover-rpc.ts";
import { FakeLedger } from "./fake-ledger.ts";

/**
 * Test harness: the v2 routes over a database pool, a ledger (in-memory or a
 * local validator) and a controllable clock. Keys are generated in memory
 * for each test and never leave it.
 */

export const ORIGIN = "https://pay.example.com";
export const USDC = CLUSTER_PROFILES["solana-devnet"].settlementAssets[0]!.mint;

export type Wallet = { address: string; keyPair: Awaited<ReturnType<typeof generateKeyPair>>; token: string };


/**
 * A fixed CoinGecko source for tests.
 *
 * Inputs:
 *   usdcPrice - USDC price, or null for an outage.
 *   ageSeconds - Age of the observation.
 *
 * Returns:
 *   The price source.
 *
 * Errors: None.
 */
export function prices(usdcPrice: string | null, ageSeconds = 30): PriceSource {
  return {
    async read(keys, now) {
      const map = new Map<string, ReferencePrice>();
      const observedAt = new Date(now.getTime() - ageSeconds * 1000).toISOString();
      const entries: Record<string, string | null> = { "usd-coin": usdcPrice, solana: "57.5" };
      for (const key of keys) {
        const price = entries[key];
        if (price === null || price === undefined) continue;
        map.set(key, { source: "coingecko", assetKey: key, mint: null, usdPrice: price as never, observedAt: observedAt as never,
          fetchedAt: now.toISOString() as never, stale: ageSeconds > 120 });
      }
      return map;
    },
  };
}

/** A test world: fresh routes, ledger and clock over the shared scratch schema. */
export class World {
  ledger = new FakeLedger();
  clock = new Date("2026-12-12T10:00:00.000Z");
  readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }
  app!: FastifyInstance;
  ctx!: V2Context;
  /** Every request answered 500, with its trace id and the underlying error: the evidence behind any 500. */
  readonly errors: { traceId: string | null; url: string; error: unknown }[] = [];
  feePayer: string | null = null;

  async init(options: {
    sponsored?: boolean; verifiers?: number; usdcPrice?: string | null; hourlyCap?: number;
    rpc?: SolanaRpcPort[]; genesisOverride?: string; realClock?: boolean;
    /** Wire ctx.rpc as the server does: bounded read-only failover over the endpoints (no pauses, no log). */
    failover?: boolean;
    /** Restart simulation: reuse another world's ledger, clock and fee payer with fresh routes and context. */
    restartOf?: World;
  } = {}): Promise<this> {
    let feePayer: V2Context["feePayer"] = null;
    if (options.restartOf !== undefined) {
      this.ledger = options.restartOf.ledger;
      this.clock = options.restartOf.clock;
      feePayer = options.restartOf.ctx.feePayer;
      this.feePayer = options.restartOf.feePayer;
    } else if (options.sponsored ?? true) {
      const keyPair = await generateKeyPair();
      feePayer = { address: String(await getAddressFromPublicKey(keyPair.publicKey)), keyPair };
      if (options.rpc === undefined) this.ledger.setLamports(feePayer.address, 1_000_000_000n);
      this.feePayer = feePayer.address;
    }
    const verifiers: SolanaRpcPort[] = options.rpc ?? [this.ledger, ...Array.from({ length: (options.verifiers ?? 2) - 1 }, (_, i) => this.ledger.endpoint(`fake-${i + 2}`))];
    this.ctx = {
      pool: this.pool, cluster: "solana-devnet",
      rpc: options.failover === true ? createFailoverRpc(verifiers, { sleep: async () => undefined, log: () => undefined }) : verifiers[0]!,
      verifierRpcs: verifiers,
      ...(options.genesisOverride === undefined ? {} : { expectedGenesisOverride: options.genesisOverride }),
      prices: prices(options.usdcPrice === undefined ? "0.999884" : options.usdcPrice), feePayer,
      config: {
        webOrigin: ORIGIN, domain: "pay.example.com",
        sponsorLimits: { maxFeeLamportsPerTransaction: 25_000n, maxComputeUnitLimit: 40_000, maxComputeUnitPriceMicroLamports: 500_000n,
          maxSponsoredPerWalletPerHour: options.hourlyCap ?? 5, maxSponsoredPerWalletPerDay: 20 },
        dailyBudgetLamports: 1_000_000n, computeUnitLimit: 20_000, computeUnitPriceMicroLamports: 100_000n,
        usdPricing: { maxDeviationBps: 100, maxObservationAgeSeconds: 600 }, finalityGraceMs: 60_000,
      },
      now: () => (options.realClock === true ? new Date() : this.clock),
    };
    this.app = Fastify();
    // Only requests answered 500 are recorded: handled errors (409, 503, ...) are expected answers, not failures.
    this.app.addHook("onError", async (request, _reply, error) => {
      (request as { m6Error?: unknown }).m6Error = error;
    });
    this.app.addHook("onResponse", async (request, reply) => {
      if (reply.statusCode === 500) {
        this.errors.push({ traceId: (request as { v2TraceId?: string }).v2TraceId ?? null, url: request.url, error: (request as { m6Error?: unknown }).m6Error });
      }
    });
    registerV2Routes(this.app, this.ctx);
    return this;
  }

  tick(ms: number): void {
    this.clock = new Date(this.clock.getTime() + ms);
  }

  /** Creates a wallet with a USDC account holding `usdc` atomic units, signed in. */
  async wallet(usdc: bigint, lamports = 0n, keyPairIn?: Awaited<ReturnType<typeof generateKeyPair>>): Promise<Wallet> {
    const keyPair = keyPairIn ?? await generateKeyPair();
    const address = String(await getAddressFromPublicKey(keyPair.publicKey));
    if (keyPairIn === undefined) {
      this.ledger.setToken(await associatedTokenAccount(address, USDC), address, USDC, usdc);
      this.ledger.setLamports(address, lamports);
    }
    const challenge = await this.call("POST", "/v2/auth/challenges", null, { cluster: "solana-devnet", walletAddress: address });
    assert.equal(challenge.status, 201);
    const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", keyPair.privateKey, new TextEncoder().encode(challenge.json.message)));
    const session = await this.call("POST", "/v2/auth/sessions", null, {
      challengeId: challenge.json.challengeId, cluster: "solana-devnet", walletAddress: address, signature: getBase58Decoder().decode(signature),
    });
    assert.equal(session.status, 201, JSON.stringify(session.json));
    return { address, keyPair, token: session.json.sessionToken };
  }

  async call(method: "GET" | "POST" | "DELETE", url: string, wallet: Wallet | null, body?: unknown, key: string | null = randomUUID()) {
    const headers: Record<string, string> = { origin: ORIGIN };
    if (wallet !== null) headers.authorization = `Bearer ${wallet.token}`;
    if (key !== null) headers["idempotency-key"] = key;
    const response = await this.app.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body as object }) });
    return { status: response.statusCode, json: response.body.length === 0 ? null : JSON.parse(response.body), headers: response.headers };
  }

  /** Merchant creates a single-use USDC invoice. */
  async invoice(merchant: Wallet, amountAtomic = "4500000", expiresInSeconds = 900) {
    const created = await this.call("POST", "/v2/payment-requests", merchant, {
      cluster: "solana-devnet", purpose: "MERCHANT", usage: "SINGLE_USE", amountMode: "FIXED", amountAtomic, mint: USDC,
      label: "Corner Coffee", expiresInSeconds,
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    return created.json;
  }

  /** Customer opens the invoice: intent and quotes. Returns intent id and the available quote. */
  async checkout(customer: Wallet, reference: string) {
    const intent = await this.call("POST", "/v2/payment-intents", customer, {
      cluster: "solana-devnet", kind: "MERCHANT", recipient: { type: "PAYMENT_REQUEST", reference },
    });
    assert.equal(intent.status, 201, JSON.stringify(intent.json));
    parsePaymentIntentView(intent.json);
    const quotes = await this.call("POST", `/v2/payment-intents/${intent.json.intentId}/quotes`, customer, {});
    assert.equal(quotes.status, 200, JSON.stringify(quotes.json));
    const set = parseQuoteSet(quotes.json);
    return { intentId: intent.json.intentId as string, quoteId: set.recommendation.quoteId as string, set };
  }

  async prepare(customer: Wallet, intentId: string, quoteId: string) {
    return this.call("POST", `/v2/payment-intents/${intentId}/prepare`, customer, { quoteId, payerWallet: customer.address });
  }

  /** The wallet signs the prepared transaction (sign only). */
  async sign(customer: Wallet, base64: string): Promise<string> {
    const transaction = getTransactionDecoder().decode(Buffer.from(base64, "base64"));
    const signed = await partiallySignTransaction([customer.keyPair], transaction);
    return Buffer.from(getTransactionEncoder().encode(signed)).toString("base64");
  }

  async submit(customer: Wallet, intentId: string, preparedTransactionId: string, signedTransaction: string, key: string = randomUUID()) {
    return this.call("POST", `/v2/payment-intents/${intentId}/submit`, customer, { preparedTransactionId, signedTransaction }, key);
  }

  async status(reference: string) {
    const response = await this.call("GET", `/v2/payment-requests/by-reference/${reference}/status`, null, undefined, null);
    return parsePublicRequestStatus(response.json);
  }

  async intent(customer: Wallet, intentId: string) {
    const response = await this.call("GET", `/v2/payment-intents/${intentId}`, customer, undefined, null);
    assert.equal(response.status, 200, JSON.stringify(response.json));
    return parsePaymentIntentView(response.json);
  }
}

