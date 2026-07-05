/**
 * lib/config/tokens-arc.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Arc Testnet Token Configuration
 * Maps token symbols ↔ contract addresses ↔ USD rates
 * ─────────────────────────────────────────────────────────────────────────────
 */

// ── Token Contract Addresses (Arc Testnet) ────────────────────────────────────

export const ARC_TOKEN_CONTRACTS = {
  USDC: '0x3600000000000000000000000000000000000000',
  EURC: '0x89B50855Aa3bE2F677cD6303Cec089B5F319D72a',
  cirBTC: '0xf0C4a4CE82A5746AbAAd9425360Ab04fbBA432BF',
} as const;

/**
 * Wrapped-USDC (WUSDC) — NOT a TokenSymbol. Users never swap "WUSDC"
 * directly; it exists only because native USDC is Arc's gas-token asset
 * (confirmed: https://www.circle.com/blog/calling-smart-contracts-with-circle-wallets
 * — "Arc ... use[s] stablecoins as the native gas token") and Pool A's
 * Curve-style constant-product math can't safely hold that asset directly,
 * so the pool holds a WETH9-style wrapped representation instead.
 *
 * Verified on arcscan 2026-07-02 as "Wrapped USDC (WUSDC)" with the ERC-20
 * verified checkmark. WUSDC's own contract (Write Contract tab) exposes a
 * WETH9-identical interface: `deposit()` (payable, no params — amount comes
 * from msg.value / Circle's `amount` field) and `withdraw(uint256 wad)`.
 * 1:1 backed BUT NOT decimal-equivalent to native USDC: agent-executor.ts's
 * live coins(i)/coins(j) + decimals() RPC reads against Pool A (same
 * 2026-07-02 verification pass) found WUSDC is **18 decimals**, not 6 — this
 * comment previously said 6 ("matches native USDC") as a stale copy-paste
 * from native USDC's own decimals, and was wrong. See agent-executor.ts
 * ~L176-242 for the full reconciliation.
 *
 * NOTE: this constant/comment is documentation only — no swap math anywhere
 * in this codebase trusts a hardcoded decimals figure for WUSDC. Every
 * base-unit conversion for the WUSDC leg calls the real `decimals()` on
 * `WUSDC_CONTRACT_ADDRESS` live via RPC (getErc20Decimals() in
 * agent-executor.ts, cached per-address for the process lifetime), so this
 * comment being wrong never silently mis-scaled a real trade — it only
 * mis-informed anyone reading it. Keeping it accurate here purely so it
 * doesn't contradict agent-executor.ts's own findings.
 */
export const WUSDC_CONTRACT_ADDRESS = '0x911b4000D3422F482F4062a913885f7b035382Df';

// ── Reverse Mapping: Contract Address → Token Symbol ────────────────────────

const CONTRACTS_TO_SYMBOLS: Record<string, TokenSymbol> = {
  '0x3600000000000000000000000000000000000000': 'USDC',
  '0x89b50855aa3be2f677cd6303cec089b5f319d72a': 'EURC',
  '0xf0c4a4ce82a5746abaad9425360ab04fbba432bf': 'cirBTC',
};

// ── Token Metadata ────────────────────────────────────────────────────────────

export interface TokenInfo {
  symbol: TokenSymbol;
  name: string;
  decimals: number;
  contract: string;
  usdRate: number;
  emoji: string;
}

export type TokenSymbol = 'USDC' | 'EURC' | 'cirBTC';

export const TOKEN_INFO: Record<TokenSymbol, TokenInfo> = {
  USDC: {
    symbol: 'USDC',
    name: 'USD Coin',
    decimals: 6,
    contract: ARC_TOKEN_CONTRACTS.USDC,
    usdRate: 1.0,
    emoji: '🇺🇸',
  },
  EURC: {
    symbol: 'EURC',
    name: 'EUR Coin',
    decimals: 6,
    contract: ARC_TOKEN_CONTRACTS.EURC,
    usdRate: 1.08,
    emoji: '🇪🇺',
  },
  cirBTC: {
    symbol: 'cirBTC',
    name: 'Circle Bitcoin',
    decimals: 8,
    contract: ARC_TOKEN_CONTRACTS.cirBTC,
    usdRate: 67000,
    emoji: '🪙',
  },
};

// ── Utility Functions ─────────────────────────────────────────────────────────

/**
 * Get token symbol from contract address
 * Case-insensitive matching
 */
export function getTokenSymbolFromContract(contractAddress: string): TokenSymbol | null {
  const normalized = contractAddress.toLowerCase();
  return CONTRACTS_TO_SYMBOLS[normalized] ?? null;
}

/**
 * Get token info from symbol
 */
export function getTokenInfo(symbol: TokenSymbol): TokenInfo {
  const info = TOKEN_INFO[symbol];
  if (!info) {
    throw new Error(`Unknown token: ${symbol}`);
  }
  return info;
}

/**
 * Get contract address from token symbol
 */
export function getContractAddress(symbol: TokenSymbol): string {
  const contract = ARC_TOKEN_CONTRACTS[symbol];
  if (!contract) {
    throw new Error(`Unknown token: ${symbol}`);
  }
  return contract;
}

/**
 * Convert amount to USD
 */
export function toUsdValue(amount: number, symbol: TokenSymbol): number {
  const info = getTokenInfo(symbol);
  return amount * info.usdRate;
}

/**
 * Validate token symbol
 */
export function isValidToken(symbol: string): symbol is TokenSymbol {
  return symbol in TOKEN_INFO;
}

/**
 * List all supported tokens
 */
export function getSupportedTokens(): TokenSymbol[] {
  return Object.keys(TOKEN_INFO) as TokenSymbol[];
}

/**
 * Format token amount with symbol
 */
export function formatTokenAmount(amount: number, symbol: TokenSymbol): string {
  const info = getTokenInfo(symbol);
  return `${amount.toFixed(info.decimals === 8 ? 8 : 2)} ${info.emoji} ${symbol}`;
}

/**
 * Parse token from text (handles case-insensitive, with/without spaces)
 * Examples: "USDC", "usdc", "USD Coin", "usd-coin"
 */
export function parseToken(input: string): TokenSymbol | null {
  const normalized = input.toUpperCase().trim();

  // Direct match
  if (isValidToken(normalized)) {
    return normalized as TokenSymbol;
  }

  // Partial match
  const partialMatch = Object.keys(TOKEN_INFO).find(key =>
    key.toUpperCase().includes(normalized) || normalized.includes(key.toUpperCase())
  );

  return partialMatch ? (partialMatch as TokenSymbol) : null;
}

// ── Swap Pair Validation ──────────────────────────────────────────────────────

/**
 * Check if swap pair is valid (from !== to)
 */
export function isValidSwapPair(from: TokenSymbol, to: TokenSymbol): boolean {
  return from !== to && isValidToken(from) && isValidToken(to);
}

/**
 * Get swap path (currently direct, can extend for routing)
 */
export function getSwapPath(from: TokenSymbol, to: TokenSymbol): TokenSymbol[] {
  if (!isValidSwapPair(from, to)) {
    throw new Error(`Invalid swap pair: ${from} → ${to}`);
  }
  return [from, to];
}

// ── Curve Pool Registry (Arc Testnet) ─────────────────────────────────────────
//
// IMPORTANT — ADDRESS VERIFICATION REQUIRED
// ─────────────────────────────────────────
// Every address below marked TODO_VERIFY is an UNVERIFIED placeholder. Do not
// deploy or run real-fund transactions against these pools until each address
// has been independently confirmed against Circle's / Curve's own dashboard
// or on-chain block explorer — NOT copy-pasted from a chat message or ticket.
// A wrong pool address here means approve() grants spend allowance to an
// arbitrary contract, and exchange() sends funds wherever that contract
// decides. There is no way to detect a wrong-but-well-formed address from
// the shape of the code alone.
//
// Only three pairs exist in this protocol; EURC↔cirBTC has no direct pool
// and must route through USDC as an intermediary (see getSwapRoute below).

export interface CurvePoolConfig {
  /**
   * Which on-chain interface this pool actually speaks. Added 2026-07-03
   * after an Arcscan trace of a real USDC->cirBTC swap showed it routing
   * through `UniversalRouter` + `SynthraV3Pool` — a Uniswap-V3-style
   * interface, NOT Curve's `exchange(i,j,dx,min_dy)` — even though this
   * pool lives in the same CURVE_POOLS registry as Pool A. The name
   * `CurvePoolConfig` predates that discovery and is now a misnomer for
   * this entry; kept as-is to avoid a churny rename across every import
   * site, but `kind` is the field that actually governs dispatch now.
   *   - 'curve': agent-executor.ts's executeCurveHop() — approve() + Curve
   *     exchange() against `address` below, using CURVE_POOL_READ_ABI.
   *   - 'universal-router-v3': agent-executor.ts's executeV3Hop() ->
   *     executeV3SwapExactIn() — Permit2 + UniversalRouter.execute(),
   *     using AgentExecutor.UNIVERSAL_ROUTER_ADDRESS (NOT `address` below —
   *     see that field's own doc).
   */
  kind: 'curve' | 'universal-router-v3';
  /**
   * Curve pool contract address on Arc Testnet — for `kind: 'curve'`, this
   * IS the contract executeCurveHop() calls exchange()/coins() against.
   * For `kind: 'universal-router-v3'`, this is INFORMATIONAL ONLY (human
   * label + logs) — the actual execution target is the shared
   * `AgentExecutor.UNIVERSAL_ROUTER_ADDRESS`, not this per-pool address,
   * because Universal Router hops are routed by the router itself rather
   * than called directly on the pool contract.
   */
  address: string;
  /** Curve `exchange(int128 i, int128 j, uint256 dx, uint256 min_dy)` token indices, keyed by symbol */
  tokenIndex: Partial<Record<TokenSymbol, number>>;
  /** Human label for logs/errors */
  label: string;
  /**
   * When this pool actually holds/expects a DIFFERENT on-chain contract than
   * `ARC_TOKEN_CONTRACTS[symbol]` for a given leg — e.g. Pool A holds WUSDC,
   * not native USDC, as its USDC-side coin (confirmed via coins(i) on
   * 2026-07-02: Pool A's balances didn't reconcile with native USDC under
   * any decimal conversion, and arcscan showed the pool actually holding a
   * "Wrapped USDC" balance) — declare the real address here. The agent
   * executor uses this both to verify coins(i)/coins(j) against the correct
   * expected address AND to know which leg needs a deposit()-style wrap
   * before approve()/exchange(). Absent = pool uses the symbol's native
   * ARC_TOKEN_CONTRACTS address directly, no wrap needed.
   */
  underlyingOverride?: Partial<Record<TokenSymbol, string>>;
  /**
   * Required when `kind === 'universal-router-v3'`. REPLACES the old single
   * `v3FeeTier` field (removed 2026-07-03) — a live Arcscan trace of tx
   * 0x9b98a60574521aaa47417d23b5d0b5d8a69594eb94423ab0b1f92b6972527602
   * (10 USDC -> cirBTC) showed this pair is NOT one pool with one fee tier;
   * it's a single UniversalRouter.execute() call that internally routes
   * through 3 chained SynthraV3Pool `Swap` events: USDC->EURC->(WUSDC-ish
   * intermediate)->cirBTC. Each hop is its own pool with its own fee tier,
   * so one number can't represent this pair.
   *
   * Every `poolAddress` and `feeTier` below is CONFIRMED via Arcscan's
   * Read Contract tab, calling `fee()` directly on each pool contract
   * (2026-07-03) — not decoded from path bytes, not guessed:
   *   - 0x1c02648cf14Ece64Afc1af141C177760AEc7013a.fee() -> 3000
   *   - 0xc4Abb91884094972FC6634c0D91Bb9f9332277f1.fee() -> 500
   *   - 0xa231458f45727CbFa45c1181b25CccB911ca163a.fee() -> 3000
   *
   * The intermediate token between hop 2 and hop 3 is INFERRED, not yet
   * independently confirmed, to be WUSDC (see `tokenOutAddressOverride` /
   * `tokenInAddressOverride` on those hops below for the full basis of
   * that inference and its TODO_VERIFY).
   */
  v3Hops?: V3HopConfig[];
}

export interface V3HopConfig {
  /**
   * This specific hop's pool contract address. CONFIRMED via `fee()` Read
   * Contract call on Arcscan (2026-07-03) — see `CurvePoolConfig.v3Hops`
   * doc for the exact trail. This is a REAL execution target (unlike
   * `CurvePoolConfig.address`, which is informational-only for V3 pools):
   * it's baked into the packed multi-hop `path` bytes that
   * agent-executor.ts's encodeV3Path() builds and UniversalRouter actually
   * routes through — a wrong address here sends the swap through the
   * wrong pool, silently, if that pool happens to exist for the same
   * token pair.
   */
  poolAddress: string;
  /** Input token symbol for this hop, as tracked by the wallet-facing route (before any underlying-address override below). */
  tokenIn: TokenSymbol;
  /** Output token symbol for this hop. */
  tokenOut: TokenSymbol;
  /** CONFIRMED via this pool's `fee()` Read Contract call on Arcscan (2026-07-03) — see `CurvePoolConfig.v3Hops` doc. */
  feeTier: number;
  /**
   * Override the on-chain contract address actually used for `tokenIn` on
   * THIS hop, when it differs from `ARC_TOKEN_CONTRACTS[tokenIn]` — mirrors
   * `CurvePoolConfig.underlyingOverride`'s purpose but per-hop instead of
   * per-pair, since a multi-hop V3 route can wrap/unwrap mid-route in a way
   * a single Curve pool never does.
   */
  tokenInAddressOverride?: string;
  /**
   * Override the on-chain contract address actually used for `tokenOut` on
   * THIS hop. STILL TODO_VERIFY as of 2026-07-03 for hop 2 below: inferred
   * to be WUSDC_CONTRACT_ADDRESS from (a) the reference tx showing two
   * Transfer events for the identical amount between these two pools, one
   * at 18-decimal precision and one at 6-decimal precision — matching
   * WUSDC's documented "1:1 backed but NOT decimal-equivalent" behavior
   * above — and (b) Pool A already being confirmed to hold WUSDC (not
   * native USDC) as its USDC-side coin. NOT yet confirmed by directly
   * calling `token0()`/`token1()` on the hop-2 and hop-3 pool addresses,
   * which would settle it definitively. Treat this override as a
   * reasonable working hypothesis, not a confirmed fact, until that check
   * is done.
   */
  tokenOutAddressOverride?: string;
}

// Canonical pair key is always alphabetically-independent — we key by an
// explicit pair id rather than relying on ordering, and look it up via
// getPoolForPair() below so callers never have to worry about direction.
export const CURVE_POOLS: Record<'USDC_EURC' | 'USDC_cirBTC', CurvePoolConfig> = {
  USDC_EURC: {
    kind: 'curve',
    // Confirmed by project owner (2026-07-02). Not independently verifiable
    // from this environment — re-confirm against Circle's own pool registry
    // if this codebase changes hands or gets deployed somewhere new.
    address: '0x74d80eE400D3026FDd2520265cC98300710b25D4',
    // CORRECTED 2026-07-02: was previously { USDC: 0, EURC: 1 }, which was
    // backwards. Live coins(0)/coins(1) reads against this exact pool
    // address (cross-checked against a manual arcscan "Read Contract" call,
    // both returned identical results) showed coins(0) = EURC's real
    // contract address and coins(1) = WUSDC's real contract address. i/j
    // MUST match the pool's actual on-chain order — get_dy()/exchange() use
    // these as raw integer indices, so a flipped index silently quotes/trades
    // the wrong leg without necessarily erroring.
    tokenIndex: { EURC: 0, USDC: 1 },
    underlyingOverride: { USDC: WUSDC_CONTRACT_ADDRESS },
    label: 'Pool A (USDC <-> EURC)',
  },
  USDC_cirBTC: {
    // CONFIRMED 2026-07-03 via Arcscan trace of a real 10 USDC -> cirBTC
    // swap (raw input MethodID 0x3593564c = UniversalRouter.execute()) —
    // see agent-executor.ts's "Uniswap-V3-style execution branch" doc block
    // for the full trail. This is NOT a Curve pool despite living in this
    // registry; `kind` is what routes agent-executor.ts to the correct
    // branch (executeV3Hop(), not executeCurveHop()).
    kind: 'universal-router-v3',
    // TODO_VERIFY: still unconfirmed. Do NOT replace this with a fabricated
    // "looks valid" hex string, even for local testing — a made-up address
    // sitting in this registry is indistinguishable from a real one later.
    // Use executeSwapViaCircle(..., { dryRun: true }) to exercise the full
    // routing matrix (including this pair) without needing a real address.
    // NOTE: for kind:'universal-router-v3' this address is informational
    // only (see CurvePoolConfig.address doc) — execution uses
    // AgentExecutor.UNIVERSAL_ROUTER_ADDRESS instead, which has its own
    // separate TODO_VERIFY guardrail in agent-executor.ts.
    address: 'TODO_VERIFY_POOL_B_ADDRESS_NOT_CONFIRMED',
    tokenIndex: { USDC: 0, cirBTC: 1 },
    label: 'Pool B (USDC <-> cirBTC)',
    // CONFIRMED 3-hop route, 2026-07-03 — see V3HopConfig / CurvePoolConfig
    // doc blocks above for the full evidence trail (reference tx +
    // fee()-call confirmations). executeV3Hop() hard-refuses to trade if
    // this is undefined/empty, same guardrail pattern as before.
    v3Hops: [
      {
        // fee() confirmed via Arcscan Read Contract (2026-07-03).
        poolAddress: '0x1c02648cf14Ece64Afc1af141C177760AEc7013a',
        tokenIn: 'USDC',
        tokenOut: 'EURC',
        feeTier: 3000,
      },
      {
        // fee() confirmed via Arcscan Read Contract (2026-07-03).
        poolAddress: '0xc4Abb91884094972FC6634c0D91Bb9f9332277f1',
        tokenIn: 'EURC',
        tokenOut: 'USDC',
        feeTier: 500,
        // CONFIRMED 2026-07-04 via getOnChainV3ChainedQuote()'s live
        // token0()/token1() diagnostic: this pool's real token0 is native
        // USDC (0x3600...0000), NOT WUSDC. The previous WUSDC override was
        // a wrong carried-over assumption from Pool A (the Curve pool,
        // which does use WUSDC) — this V3 pool trades native USDC directly.
        // Override removed; tokenOut now resolves to ARC_TOKEN_CONTRACTS.USDC.
      },
      {
        // fee() confirmed via Arcscan Read Contract (2026-07-03).
        poolAddress: '0xa231458f45727CbFa45c1181b25CccB911ca163a',
        tokenIn: 'USDC',
        tokenOut: 'cirBTC',
        feeTier: 3000,
        // CONFIRMED 2026-07-04 via getOnChainV3ChainedQuote()'s live
        // token0()/token1() diagnostic: this pool's real token0 is native
        // USDC (0x3600...0000), NOT WUSDC — same finding as hop 1 above.
        // All three hops in this route trade native USDC directly; WUSDC
        // is not involved anywhere in this V3 chain. Override removed;
        // tokenIn now resolves to ARC_TOKEN_CONTRACTS.USDC.
      },
    ],
  },
};

/** The only token every existing pool is paired against — used as the multi-hop bridge. */
export const BRIDGE_TOKEN: TokenSymbol = 'USDC';

/**
 * True if `a` and `b` have a direct Curve pool (order-independent).
 */
export function hasDirectPool(a: TokenSymbol, b: TokenSymbol): boolean {
  if (a === b) return false;
  return Boolean(getPoolForPair(a, b));
}

/**
 * Look up the pool config for an unordered pair, or null if no direct pool exists.
 */
export function getPoolForPair(a: TokenSymbol, b: TokenSymbol): CurvePoolConfig | null {
  const pairs = Object.values(CURVE_POOLS);
  return (
    pairs.find(
      (p) => p.tokenIndex[a] !== undefined && p.tokenIndex[b] !== undefined,
    ) ?? null
  );
}

/**
 * Resolve the real on-chain contract address a given pool leg expects.
 * Returns `pool.underlyingOverride[symbol]` if set (e.g. Pool A's USDC leg
 * -> WUSDC), otherwise falls back to the symbol's native ARC_TOKEN_CONTRACTS
 * address. Use this everywhere a pool interaction needs "the address to
 * approve/verify against", instead of calling getContractAddress(symbol)
 * directly — the latter ignores wrapped-representation pools like Pool A.
 */
export function getPoolUnderlyingAddress(pool: CurvePoolConfig, symbol: TokenSymbol): string {
  return pool.underlyingOverride?.[symbol] ?? getContractAddress(symbol);
}

/**
 * True if this leg of this pool requires wrapping the native token into a
 * different on-chain representation before approve()/exchange() (e.g. USDC
 * -> WUSDC on Pool A). False means trade the symbol's native contract as-is.
 */
export function poolLegRequiresWrap(pool: CurvePoolConfig, symbol: TokenSymbol): boolean {
  return pool.underlyingOverride?.[symbol] !== undefined;
}

/**
 * Resolve the Curve `(i, j)` indices for swapping `from -> to` on a given pool.
 * Throws if either token isn't part of that pool.
 */
export function getExchangeIndices(
  pool: CurvePoolConfig,
  from: TokenSymbol,
  to: TokenSymbol,
): { i: number; j: number } {
  const i = pool.tokenIndex[from];
  const j = pool.tokenIndex[to];
  if (i === undefined || j === undefined) {
    throw new Error(
      `Pool ${pool.label} does not support ${from} -> ${to} (tokenIndex=${JSON.stringify(pool.tokenIndex)})`,
    );
  }
  return { i, j };
}

/**
 * Compute the hop-by-hop swap plan for any supported pair:
 *  - Direct pool exists  -> single hop
 *  - No direct pool (EURC <-> cirBTC) -> two hops bridged through USDC
 *
 * This is the one place that encodes the "Case 1 / 2 / 3" routing matrix —
 * everything downstream (agent-executor) just walks the returned hop list,
 * so adding a 4th token later only requires adding pools here.
 */
export interface SwapHop {
  from: TokenSymbol;
  to: TokenSymbol;
  pool: CurvePoolConfig;
  i: number;
  j: number;
}

export function getSwapRoute(from: TokenSymbol, to: TokenSymbol): SwapHop[] {
  if (from === to) {
    throw new Error(`Invalid swap: from and to are both ${from}`);
  }

  const direct = getPoolForPair(from, to);
  if (direct) {
    const { i, j } = getExchangeIndices(direct, from, to);
    return [{ from, to, pool: direct, i, j }];
  }

  // Multi-hop: bridge through USDC (from -> USDC -> to).
  if (from !== BRIDGE_TOKEN && to !== BRIDGE_TOKEN) {
    const leg1Pool = getPoolForPair(from, BRIDGE_TOKEN);
    const leg2Pool = getPoolForPair(BRIDGE_TOKEN, to);
    if (leg1Pool && leg2Pool) {
      const leg1 = getExchangeIndices(leg1Pool, from, BRIDGE_TOKEN);
      const leg2 = getExchangeIndices(leg2Pool, BRIDGE_TOKEN, to);
      return [
        { from, to: BRIDGE_TOKEN, pool: leg1Pool, i: leg1.i, j: leg1.j },
        { from: BRIDGE_TOKEN, to, pool: leg2Pool, i: leg2.i, j: leg2.j },
      ];
    }
  }

  throw new Error(`No route available: ${from} -> ${to}`);
}

// ── Fee Configuration ─────────────────────────────────────────────────────────

export const SWAP_FEES = {
  platformFeeBps: 30, // 0.30%
  agentFeeMode: 'bps' as const,
  agentFeeBps: 10, // 0.10% for telegram bot
} as const;

// ── Export All ────────────────────────────────────────────────────────────────

export const TOKEN_CONFIG = {
  contracts: ARC_TOKEN_CONTRACTS,
  info: TOKEN_INFO,
  fees: SWAP_FEES,
  supportedTokens: getSupportedTokens(),
} as const;

export default TOKEN_CONFIG;
