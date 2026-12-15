import { type SolanaAddress, V2ValidationError } from "./codec.ts";

/**
 * Solana clusters Payblo 2.0 can address. Every stored record, quote,
 * transaction and receipt carries one of these, and nothing crosses between
 * them.
 */
export const Cluster = {
  DEVNET: "solana-devnet",
  MAINNET: "solana-mainnet",
} as const;

export type Cluster = (typeof Cluster)[keyof typeof Cluster];

export const CLUSTERS: readonly Cluster[] = [Cluster.DEVNET, Cluster.MAINNET];

/** A settlement asset Payblo pays out in on one cluster. */
export type SettlementAsset = {
  symbol: string;
  mint: SolanaAddress;
  decimals: number;
  /** Owning token program. Token-2022 mints are not accepted for settlement. */
  tokenProgram: SolanaAddress;
};

export type ClusterProfile = {
  cluster: Cluster;
  /** CAIP-2 chain id (genesis-hash reference). Never put in a sign-in message. */
  caip2: string;
  /**
   * Chain ID written in the Sign In With Solana message. The SIWS grammar
   * accepts only the named aliases, and Phantom refuses any other value
   * before it shows a prompt.
   */
  siwsChainId: "solana:devnet" | "solana:mainnet";
  /** Genesis hash. The API refuses to start if its RPC reports another. */
  genesisHash: string;
  /** Settlement assets accepted as recipient currency on this cluster. */
  settlementAssets: readonly SettlementAsset[];
  /** True when balances on this cluster are real money. */
  realFunds: boolean;
};

/** SPL Token program. Token-2022 is a different program and is not accepted. */
export const SPL_TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" as SolanaAddress;
export const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL" as SolanaAddress;
export const SYSTEM_PROGRAM = "11111111111111111111111111111111" as SolanaAddress;
export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111" as SolanaAddress;
export const MEMO_PROGRAM = "MemoSq4gqABAXKb2qWK1ncKjtYa3sYgKt4yN2xUb3xK" as SolanaAddress;
export const WRAPPED_SOL_MINT = "So11111111111111111111111111111111111111112" as SolanaAddress;

/**
 * Cluster facts. Genesis hashes and USDC mints were read from public RPC on
 * 12 December 2026: each USDC mint is an initialised SPL Token mint with six
 * decimals on its own cluster and a plain system account on the other, so a
 * mint also identifies the cluster.
 */
export const CLUSTER_PROFILES: Readonly<Record<Cluster, ClusterProfile>> = {
  [Cluster.DEVNET]: {
    cluster: Cluster.DEVNET,
    caip2: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
    siwsChainId: "solana:devnet",
    genesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
    settlementAssets: [
      {
        symbol: "USDC",
        mint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU" as SolanaAddress,
        decimals: 6,
        tokenProgram: SPL_TOKEN_PROGRAM,
      },
    ],
    realFunds: false,
  },
  [Cluster.MAINNET]: {
    cluster: Cluster.MAINNET,
    caip2: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    siwsChainId: "solana:mainnet",
    genesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
    settlementAssets: [
      {
        symbol: "USDC",
        mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" as SolanaAddress,
        decimals: 6,
        tokenProgram: SPL_TOKEN_PROGRAM,
      },
    ],
    realFunds: true,
  },
};

/**
 * Parses a cluster identifier.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The cluster.
 *
 * Errors:
 *   V2ValidationError - If value is not a supported cluster id.
 */
export function parseCluster(value: unknown, path: string): Cluster {
  if (typeof value !== "string" || !(CLUSTERS as readonly string[]).includes(value)) {
    throw new V2ValidationError(path, `must be one of ${CLUSTERS.join(", ")}`);
  }
  return value as Cluster;
}

/**
 * Finds the settlement asset for a mint on one cluster.
 *
 * Inputs:
 *   cluster - Cluster the payment is on.
 *   mint - Mint named by the request or URL.
 *
 * Returns:
 *   The asset, or null when the mint is not a settlement asset on that
 *   cluster. A mainnet mint on devnet, or the reverse, returns null.
 *
 * Errors: None.
 */
export function settlementAssetFor(cluster: Cluster, mint: string): SettlementAsset | null {
  return CLUSTER_PROFILES[cluster].settlementAssets.find((asset) => asset.mint === mint) ?? null;
}

/**
 * Finds which cluster a settlement mint belongs to. Used to keep a scanned
 * Solana Pay URL, which carries no cluster, from being paid on the wrong one.
 *
 * Inputs:
 *   mint - Mint address from a URL or request.
 *
 * Returns:
 *   The single cluster on which the mint is a settlement asset, or null.
 *
 * Errors: None.
 */
export function clusterOfSettlementMint(mint: string): Cluster | null {
  const matches = CLUSTERS.filter((cluster) => settlementAssetFor(cluster, mint) !== null);
  return matches.length === 1 ? (matches[0] ?? null) : null;
}
