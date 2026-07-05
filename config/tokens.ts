/**
 * config/tokens.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Single source of truth for every token the Agentic Payment Layer handles
 * on Circle Arc testnet.  Adding a new token = one entry in TOKEN_REGISTRY.
 * ─────────────────────────────────────────────────────────────────────────────
 */

// ── Types ────────────────────────────────────────────────────────────────────

export type TokenSymbol = 'USDC' | 'EURC' | 'cirBTC';

export interface TokenConfig {
  /** Human-readable ticker */
  symbol: TokenSymbol;
  /** On-chain contract address on Arc testnet */
  contractAddress: string;
  /** Number of decimal places (used for amount normalisation) */
  decimals: number;
  /** Minimum swap amount in token units */
  minSwapAmount: number;
  /** Maximum swap amount per single tx (safety cap) */
  maxSwapAmount: number;
  /** Rough USD peg — updated via price oracle in production */
  mockUsdPrice: number;
  /** Circle internal token ID (used in SDK calls) */
  circleTokenId: string;
  /** Whether this token is currently active for swaps */
  enabled: boolean;
}

// ── Registry ─────────────────────────────────────────────────────────────────

/**
 * TOKEN_REGISTRY
 *
 * Arc testnet addresses are placeholders — replace with values from:
 *   https://developers.circle.com/stablecoins/docs/arc-testnet
 *
 * To add cirEUR, cirSOL, etc. simply append a new entry here.
 */
export const TOKEN_REGISTRY: Record<TokenSymbol, TokenConfig> = {
  USDC: {
    symbol: 'USDC',
    contractAddress: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', // Arc testnet USDC
    decimals: 6,
    minSwapAmount: 1,
    maxSwapAmount: 1_000_000,
    mockUsdPrice: 1.0,
    circleTokenId: 'arc-usdc',
    enabled: true,
  },
  EURC: {
    symbol: 'EURC',
    contractAddress: '0x08210F9170F89Ab7658F0B5E3fF39b0E03C2E8A', // Arc testnet EURC
    decimals: 6,
    minSwapAmount: 1,
    maxSwapAmount: 500_000,
    mockUsdPrice: 1.08, // EUR/USD peg approximation
    circleTokenId: 'arc-eurc',
    enabled: true,
  },
  cirBTC: {
    symbol: 'cirBTC',
    contractAddress: '0x3A5F5b5A8f2E7c9D1B4E6F0A2C8D3E7B5A9F1C4', // Arc testnet cirBTC
    decimals: 8,
    minSwapAmount: 0.0001,
    maxSwapAmount: 10,
    mockUsdPrice: 67_000, // Approximate BTC price
    circleTokenId: 'arc-cirbtc',
    enabled: true,
  },
} as const;

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Retrieve a token config or throw — never silently returns undefined */
export function getToken(symbol: TokenSymbol): TokenConfig {
  const cfg = TOKEN_REGISTRY[symbol];
  if (!cfg) throw new Error(`Unknown token: ${symbol}`);
  if (!cfg.enabled) throw new Error(`Token ${symbol} is currently disabled`);
  return cfg;
}

/** All enabled token symbols */
export function enabledTokens(): TokenSymbol[] {
  return (Object.keys(TOKEN_REGISTRY) as TokenSymbol[]).filter(
    (s) => TOKEN_REGISTRY[s].enabled,
  );
}

/**
 * Convert a human-readable float amount to the smallest on-chain unit
 * (e.g. 1.5 USDC → 1_500_000 with decimals=6)
 */
export function toBaseUnits(amount: number, symbol: TokenSymbol): bigint {
  const { decimals } = getToken(symbol);
  return BigInt(Math.round(amount * 10 ** decimals));
}

/** Inverse of toBaseUnits */
export function fromBaseUnits(baseAmount: bigint, symbol: TokenSymbol): number {
  const { decimals } = getToken(symbol);
  return Number(baseAmount) / 10 ** decimals;
}

/** Approximate USD value of an amount of any supported token */
export function toUsdValue(amount: number, symbol: TokenSymbol): number {
  return amount * getToken(symbol).mockUsdPrice;
}

/** Convert between two tokens via USD equivalence (mock oracle) */
export function convertAmount(
  amount: number,
  fromSymbol: TokenSymbol,
  toSymbol: TokenSymbol,
): number {
  const fromUsd = toUsdValue(amount, fromSymbol);
  const toUsd = getToken(toSymbol).mockUsdPrice;
  return fromUsd / toUsd;
}

// ── Swap Route Graph ──────────────────────────────────────────────────────────

/**
 * DIRECT_PAIRS defines which token pairs have a direct pool.
 * Pairs NOT listed here require multi-hop routing.
 *
 *   USDC  ↔  EURC   ✓  (Arc native pair)
 *   USDC  ↔  cirBTC ✗  (routed via EURC for better liquidity)
 *   EURC  ↔  cirBTC ✓  (Arc native pair)
 */
export const DIRECT_PAIRS: Array<[TokenSymbol, TokenSymbol]> = [
  ['USDC', 'EURC'],
  ['EURC', 'cirBTC'],
];

export function hasDirectPool(a: TokenSymbol, b: TokenSymbol): boolean {
  return DIRECT_PAIRS.some(
    ([x, y]) => (x === a && y === b) || (x === b && y === a),
  );
}
