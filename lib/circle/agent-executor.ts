/**
 * lib/circle/agent-executor.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Kinetix — Circle Arc Testnet Agent Executor
 *
 * Service này thay thế hoàn toàn phần Mock Circle call trong route.ts (Step 9).
 * Kết nối Circle App Kit SDK để ký và gửi lệnh swap thực từ Developer Controlled
 * Wallet của Agent trên Arc Testnet.
 *
 * Môi trường yêu cầu trong .env.local:
 *   CIRCLE_API_KEY=TEST_API_KEY:xxx...
 *   CIRCLE_ENTITY_SECRET=0x...      (64 hex chars, giữ bí mật tuyệt đối)
 *   CIRCLE_WALLET_SET_ID=xxx        (Wallet Set chứa agent wallets)
 *   CIRCLE_ENV=sandbox              (sandbox | production)
 *   ARC_RPC_URL=https://...         (JSON-RPC endpoint for the SAME chain as
 *                                     `defaultBlockchain` below — used ONLY for
 *                                     read-only get_dy() pre-trade quoting,
 *                                     never for signing. NEW as of the
 *                                     get_dy() fix — was not required before.)
 *
 * Tài liệu tham khảo:
 *   https://developers.circle.com/w3s/docs/developer-controlled-wallets-quickstart
 *   https://developers.circle.com/w3s/docs/circle-programmable-wallets-sdk
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { randomUUID } from 'crypto';

import {
  initiateDeveloperControlledWalletsClient,
} from '@circle-fin/developer-controlled-wallets';

// The Circle Developer Controlled Wallets SDK is a write/signing client only —
// it has no method for arbitrary contract `view` calls, so it cannot answer
// "what would get_dy(i, j, dx) return right now on Pool A?". That requires a
// direct JSON-RPC read against the chain, independent of Circle entirely.
// `ethers` is used here as a minimal, well-audited ABI-encoding/decoding
// layer for that read call. If this project doesn't already depend on
// `ethers` (v6), add it: `npm install ethers`.
import { Contract, JsonRpcProvider, parseUnits, formatUnits } from 'ethers';

import {
  getPoolUnderlyingAddress,
  poolLegRequiresWrap,
  getSwapRoute,
  ARC_TOKEN_CONTRACTS,
  type SwapHop,
  type V3HopConfig,
} from '../config/tokens-arc';
import { multiCurrencyRouter } from './multi-currency-router';

// ── Environment Validation ────────────────────────────────────────────────────

function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value || !value.trim()) {
    throw new Error(
      `[AgentExecutor] Missing required environment variable: ${key}. ` +
        `Please set it in .env.local before running.`,
    );
  }
  return value.trim();
}

// ── Types ─────────────────────────────────────────────────────────────────────

export type SupportedToken = 'USDC' | 'EURC' | 'cirBTC';
export type SwapStatus = 'PENDING' | 'SUBMITTED' | 'CONFIRMED' | 'FAILED';

/**
 * Fired the instant a hop's exchange() tx is submitted to Circle — i.e. the
 * moment `exchangeTxId` exists — and BEFORE this method polls it to a
 * terminal state. Use it to write the pending DB row immediately, so a
 * webhook that arrives mid-poll always has a record to match against.
 */
export interface ExchangeSubmittedEvent {
  idempotencyKey: string;
  hopIndex: number;
  totalHops: number;
  from: SupportedToken;
  to: SupportedToken;
  poolLabel: string;
  poolAddress: string;
  /** Store this as automated_swaps.circle_tx_id for THIS hop. */
  exchangeTxId: string;
  amountInBaseUnits: string;
  minOutBaseUnits: string;
  walletId: string;
}

export type OnExchangeSubmitted = (
  event: ExchangeSubmittedEvent,
) => void | Promise<void>;

/**
 * Input để thực thi một lệnh swap qua Circle Arc.
 */
export interface SwapExecutionInput {
  /** Circle Developer Controlled Wallet ID của agent */
  walletId: string;
  /** Token nguồn */
  fromToken: SupportedToken;
  /** Token đích */
  toToken: SupportedToken;
  /** Số lượng token nguồn (đã trừ phí nền tảng) */
  fromAmount: number;
  /** Idempotency key để Circle de-duplicate (dùng lại key từ DB) */
  idempotencyKey: string;
  /** Slippage tối đa chấp nhận được (%, mặc định 0.5%) */
  maxSlippagePercent?: number;
}

/**
 * Kết quả trả về sau khi gửi lệnh swap lên Circle.
 */
export interface SwapExecutionResult {
  /** Circle transaction / swap ID — dùng để track trên webhook */
  circleTxId: string;
  /** Trạng thái tức thời sau khi gửi */
  status: SwapStatus;
  /** Tổng lượng token đích ước tính (từ Circle routing) */
  estimatedOutputAmount: number;
  /** Route path Circle đã chọn */
  routePath: SupportedToken[];
  /** Timestamp Circle xác nhận nhận lệnh */
  submittedAt: string;
  /** Raw response từ Circle để debug */
  rawResponse: Record<string, unknown>;
}

/**
 * Token contract address trên Circle Arc Testnet.
 * Cập nhật theo tài liệu chính thức tại:
 * https://developers.circle.com/w3s/docs/supported-blockchains-and-currencies
 *
 * NOTE (2026-07-03): the 'ETH-SEPOLIA' addresses below are Circle's generic
 * Ethereum Sepolia testnet faucet USDC/EURC contracts — a COMPLETELY
 * different deployment than Arc's own USDC/EURC (Arc uses USDC as its
 * native gas asset at 0x3600...0000, see tokens-arc.ts's ARC_TOKEN_CONTRACTS
 * — a different address entirely). They're kept here only in case this
 * class is ever pointed at real Sepolia; do not use them for anything Arc.
 * Now that `defaultBlockchain` defaults to 'ARC-TESTNET' (see constructor),
 * an 'ARC-TESTNET' entry is required here or resolveTokenAddress() throws
 * for every token. Values below are copied from tokens-arc.ts's
 * ARC_TOKEN_CONTRACTS (the confirmed source of truth already used by the
 * Curve-hop execution path) rather than re-derived, so the two can't drift
 * apart silently.
 */
const TOKEN_CONTRACT_ADDRESSES: Record<SupportedToken, Record<string, string>> = {
  USDC: {
    'ARC-TESTNET': '0x3600000000000000000000000000000000000000',
    'ETH-SEPOLIA': '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
    'AVAX-FUJI': '0x5425890298aed601595a70AB815c96711a31Bc65',
    'MATIC-AMOY': '0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582',
  },
  EURC: {
    'ARC-TESTNET': '0x89B50855Aa3bE2F677cD6303Cec089B5F319D72a',
    'ETH-SEPOLIA': '0x08210F9170F89Ab7658F0B5E3fF39b0E03C2Bef',
    'AVAX-FUJI': '0xc891EB4cbdEFf6e073e859e987815Ed1505c2ACD',
    'MATIC-AMOY': '0x6c1e7bdb2D71acE55FE3B553e0B1e04eCFC2FBD4',
  },
  cirBTC: {
    // Real Arc Testnet address, from tokens-arc.ts's ARC_TOKEN_CONTRACTS.
    'ARC-TESTNET': '0xf0C4a4CE82A5746AbAAd9425360Ab04fbBA432BF',
    'ETH-SEPOLIA': '0x0000000000000000000000000000000000000001', // placeholder — cirBTC only exists on Arc
  },
};

/**
 * Mapping token sang denomination thập phân.
 * USDC/EURC dùng 6 decimals; cirBTC dùng 8.
 */
const TOKEN_DECIMALS: Record<SupportedToken, number> = {
  USDC: 6,
  EURC: 6,
  cirBTC: 8,
};

/**
 * Minimal read-only ABI for the Curve-style pools in CURVE_POOLS
 * (tokens-arc.ts). Only the functions actually called from this file are
 * declared — `get_dy` for pre-trade quoting/slippage floor, `balances` kept
 * available for future debugging (e.g. hypothesis-2 liquidity checks from
 * the handoff doc) but not currently called.
 */
const CURVE_POOL_READ_ABI = [
  'function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)',
  'function balances(uint256 i) view returns (uint256)',
  'function coins(uint256 i) view returns (address)',
] as const;

/**
 * Minimal read-only ABI for the Uniswap-V3-style pools behind Pool B
 * (SynthraV3Pool). `slot0()` is the standard UniswapV3Pool layout — used
 * here for a SPOT-PRICE quote (see getOnChainV3ChainedQuote() below) since
 * there is no Quoter contract wired in yet. `token0()`/`token1()` are read
 * per-hop to determine which side of the pool `sqrtPriceX96` prices
 * against, rather than assuming a fixed order.
 */
const V3_POOL_READ_ABI = [
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
] as const;

/**
 * Minimal ERC-20 ABI used to read a token's REAL on-chain decimals(), rather
 * than trusting a per-symbol assumption from tokens-arc.ts's TOKEN_INFO.
 * This matters specifically because Pool A's "USDC" leg is actually WUSDC,
 * which is a genuinely different ERC-20 with its OWN decimals — confirmed
 * 2026-07-02 via a direct RPC script (no UI, no ambiguity):
 *   coins(0) = EURC,  decimals() = 6
 *   coins(1) = WUSDC, decimals() = 18
 * Native USDC and WUSDC are NOT decimal-equivalent even though 1 USDC wraps
 * to 1 WUSDC in human terms — get_dy()/exchange() need base units computed
 * against WUSDC's real 18 decimals, not native USDC's 6. Reading this live
 * (cached) instead of hardcoding "18" means the code self-corrects if this
 * ever changes or if Pool B's cirBTC-USDC pool has yet another wrapped
 * asset with different decimals again.
 */
const ERC20_DECIMALS_ABI = ['function decimals() view returns (uint8)'] as const;

/**
 * WETH9-style wrap contract signature (WUSDC on Arc Testnet uses this exact
 * shape — confirmed via arcscan "Write Contract" tab 2026-07-02: `deposit`
 * takes no parameters and is not listed with an input field, alongside a
 * `fallback` marked payable and a `withdraw(uint256 wad)` — the standard
 * WETH9 pattern). `deposit()` takes its amount from the transaction's native
 * value, NOT from an ABI parameter — see wrapNativeToWusdc() below for how
 * that value is supplied via Circle's `amount` field.
 */
const WRAP_CONTRACT_ABI_FUNCTION_SIGNATURE = 'deposit()';

/**
 * WETH9-style unwrap signature — the counterpart to
 * WRAP_CONTRACT_ABI_FUNCTION_SIGNATURE above. `withdraw(uint256 wad)` burns
 * `wad` of the wrapped token (WUSDC) from the caller and returns native
 * value 1:1 by wei/base-unit count — this is the standard WETH9 contract
 * shape, and arcscan's Write Contract tab lists `withdraw(uint256 wad)`
 * alongside `deposit()` for WUSDC (see the note above `deposit()`).
 *
 * UNVERIFIED ASSUMPTION, flagged the same way as this file's other
 * inferences: `wad` is read here as the exact WUSDC balance delta,
 * i.e. in WUSDC's own real decimals (18, confirmed via decimals() reads
 * elsewhere in this file). Whether the native value `withdraw()` sends
 * back is then interpreted by Arc as 6-decimal native USDC directly, or
 * needs a further rescale, has NOT been confirmed on-chain — unlike the
 * WUSDC-decimals fact itself. If a post-unwrap balance check ever comes up
 * short/long by a factor of 10^12, this is the first assumption to revisit.
 */
const WUSDC_UNWRAP_ABI_FUNCTION_SIGNATURE = 'withdraw(uint256)';

/** Minimal read-only ABI for balanceOf(), used to measure the exact WUSDC
 * balance delta produced by a swap's exchange() call, rather than trusting
 * the swap's realized-output figure (which is denominated per
 * resolvedCoins.toDecimals and meant for accounting/display, not as an
 * exact wei-precise input to a subsequent withdraw() call). */
const ERC20_BALANCE_ABI = ['function balanceOf(address account) view returns (uint256)'] as const;

/**
 * Inferred from get_dy(0,1,1000000) on Pool A returning 1414645234323506986
 * — cross-checked identical between this code's RPC call and a manual
 * arcscan "Read Contract" call, so the raw number itself is confirmed
 * correct. The 18-decimal interpretation of that number is still an
 * inference (ratio to a plausible output is exactly 10^12 = 10^(18-6)), not
 * a source-code-confirmed fact. See getOnChainDy() for full reasoning.
 */
// NOTE: a "POOL_INTERNAL_PRECISION_DECIMALS = 18" constant used to live here,
// backing a rescaleFromAssumedPoolPrecision() step on get_dy() output. Both
// are gone as of 2026-07-02: confirmed via direct RPC reads that Pool A's
// coins use their own real, DIFFERENT decimals (EURC=6, WUSDC=18) rather
// than a shared 18-decimal pool-wide precision. See getOnChainDy() and
// resolveAndVerifyPoolCoins() for the corrected, per-coin-decimals approach.

// ── Utility Functions ─────────────────────────────────────────────────────────

/**
 * Chuyển số thập phân sang string integer cho Circle API.
 * Ví dụ: 25.5 USDC (6 decimals) => "25500000"
 */
function toBaseUnits(amount: number, token: SupportedToken): string {
  const decimals = TOKEN_DECIMALS[token];
  const multiplier = Math.pow(10, decimals);
  // Dùng BigInt để tránh floating point rounding error
  const baseUnits = BigInt(Math.round(amount * multiplier));
  return baseUnits.toString();
}

/**
 * Chuyển base units từ Circle về number thập phân.
 */
function fromBaseUnits(baseUnits: string, token: SupportedToken): number {
  const decimals = TOKEN_DECIMALS[token];
  return Number(baseUnits) / Math.pow(10, decimals);
}

/**
 * Tính slippage tolerance dạng BPS từ phần trăm.
 * Ví dụ: 0.5% => 50 BPS
 */
function percentToBps(percent: number): number {
  return Math.round(percent * 100);
}

// ── AgentExecutor Class ───────────────────────────────────────────────────────

export class AgentExecutor {
  private readonly client: ReturnType<typeof initiateDeveloperControlledWalletsClient>;
  private readonly walletSetId: string;
  private readonly defaultBlockchain: string;
  /**
   * Lazily-initialized JSON-RPC read client, used only by getOnChainDy().
   * Separate from `this.client` (Circle's signing client) on purpose — this
   * one never signs or submits anything, it only reads pool state.
   */
  private readOnlyProvider: JsonRpcProvider | null = null;
  /** Cache of on-chain decimals() reads, keyed by lowercased contract address. Avoids a redundant RPC call every time the same pool coin is touched within a process lifetime. */
  private erc20DecimalsCache: Map<string, number> = new Map();
  /**
   * Cache of Circle walletId -> on-chain blockchain address, keyed by
   * walletId. Needed because `balanceOf()` (used by the post-swap unwrap
   * step) requires the wallet's real chain address — Circle's `walletId`
   * is an internal Circle identifier, NOT an address, and cannot be passed
   * directly to a contract read call.
   */
  private walletAddressCache: Map<string, string> = new Map();

  /**
   * @param blockchain Blockchain Arc Testnet mặc định (ví dụ: 'ARC-TESTNET')
   *
   * CHANGED 2026-07-03: was 'ETH-SEPOLIA'. Circle Developer Console
   * confirmed the actual funded AGENT_WALLET_ID's "Network" field reads
   * "Arc Testnet" (not Sepolia), and Circle's own blog example
   * (circle.com/blog/calling-smart-contracts-with-circle-wallets) uses
   * `blockchains: ["ARC-TESTNET"]` as a real, working enum value for
   * createWallets(). The previous 'ETH-SEPOLIA' default was carried over
   * from an earlier assumption that Circle Sandbox routed that key
   * internally to Arc — the Console screenshot shows that assumption no
   * longer matches (or never matched) the actual wallet's chain, so this
   * now uses the value Circle itself reports for this wallet.
   */
  constructor(blockchain = 'ARC-TESTNET') {
    const apiKey = requireEnv('CIRCLE_API_KEY');
    const entitySecret = requireEnv('CIRCLE_ENTITY_SECRET');
    this.walletSetId = requireEnv('CIRCLE_WALLET_SET_ID');
    this.defaultBlockchain = blockchain;

    // Kiểm tra định dạng entity secret (phải là 64 hex chars)
    const cleanSecret = entitySecret.startsWith('0x')
      ? entitySecret.slice(2)
      : entitySecret;

    if (!/^[0-9a-fA-F]{64}$/.test(cleanSecret)) {
      throw new Error(
        '[AgentExecutor] CIRCLE_ENTITY_SECRET must be a 64-character hex string ' +
          '(with or without 0x prefix). Generate one via the Circle Developer Console.',
      );
    }

    /**
     * Circle Developer Controlled Wallets SDK initialization.
     * SDK tự động xử lý MPC signing (Ciphertext registration + Entity Secret Ciphertext).
     *
     * Tài liệu:
     * https://developers.circle.com/w3s/docs/developer-controlled-wallets-quickstart#step-3-set-up-the-sdk
     */
    this.client = initiateDeveloperControlledWalletsClient({
      apiKey,
      entitySecret: cleanSecret,
    });

    let sdkVersion = 'unknown';
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      sdkVersion = require('@circle-fin/developer-controlled-wallets/package.json').version;
    } catch {
      // best-effort only — resolving package.json can fail under some bundlers
    }

    console.log(
      `[AgentExecutor] Initialized — blockchain=${this.defaultBlockchain}, ` +
        `walletSetId=${this.walletSetId}, env=${process.env.CIRCLE_ENV ?? 'sandbox'}, ` +
        `sdkVersion=${sdkVersion}`,
    );
  }

  // ── Public Methods ──────────────────────────────────────────────────────────

  /**
   * Thực thi swap token thông qua Circle Arc Testnet DEX.
   *
   * Flow:
   * 1. Lấy quote từ Circle routing engine
   * 2. Validate slippage
   * 3. Ký và submit transaction bằng Developer Controlled Wallet (MPC)
   * 4. Trả về circleTxId để track qua webhook
   */
  async executeSwap(input: SwapExecutionInput): Promise<SwapExecutionResult> {
    const {
      walletId,
      fromToken,
      toToken,
      fromAmount,
      idempotencyKey,
      maxSlippagePercent = 0.5,
    } = input;

    console.log(
      `[AgentExecutor] Starting swap execution | ` +
        `${fromAmount} ${fromToken} → ${toToken} | wallet=${walletId} | key=${idempotencyKey}`,
    );

    // STEP 1: Lấy quote swap từ Circle routing engine
    const quote = await this.getSwapQuote({
      walletId,
      fromToken,
      toToken,
      fromAmount,
      maxSlippagePercent,
    });

    console.log(
      `[AgentExecutor] Quote received | ` +
        `estimatedOutput=${quote.outputAmount} ${toToken} | ` +
        `priceImpact=${quote.priceImpactPercent}% | routeId=${quote.routeId}`,
    );

    // STEP 2: Validate slippage không vượt ngưỡng
    if (quote.priceImpactPercent > maxSlippagePercent) {
      throw new AgentExecutorError(
        `Price impact ${quote.priceImpactPercent}% exceeds max slippage ${maxSlippagePercent}%`,
        'SLIPPAGE_EXCEEDED',
        { quote },
      );
    }

    // STEP 3: Submit swap transaction bằng MPC signing
    const txResult = await this.submitSwapTransaction({
      walletId,
      fromToken,
      toToken,
      fromAmount,
      quote,
      idempotencyKey,
    });

    console.log(
      `[AgentExecutor] ✓ Swap submitted | circleTxId=${txResult.circleTxId} | status=${txResult.status}`,
    );

    return {
      circleTxId: txResult.circleTxId,
      status: txResult.status,
      estimatedOutputAmount: quote.outputAmount,
      routePath: quote.routePath,
      submittedAt: new Date().toISOString(),
      rawResponse: txResult.rawResponse,
    };
  }

  // ── Direct Curve Pool Execution (bypasses Circle's own swap/router abstraction) ──

  /**
   * Execute a swap between ANY supported pair (USDC, EURC, cirBTC) by calling
   * the verified Curve pools directly — no aggregator/router contract in the
   * path. Handles both single-hop pairs and the EURC<->cirBTC pair, which has
   * no direct pool and is routed through USDC as an intermediary.
   *
   * Routing matrix (see getSwapRoute in lib/config/tokens-arc.ts):
   *   Case 1: USDC <-> EURC    — 1 hop on Pool A
   *   Case 2: USDC <-> cirBTC  — 1 hop on Pool B
   *   Case 3: EURC <-> cirBTC  — 2 hops: EURC->USDC (Pool A), USDC->cirBTC (Pool B)
   *
   * Per hop: approve() -> poll to terminal -> exchange() -> poll to terminal.
   *
   * Slippage protection: `min_dy` for each hop is derived from a live
   * `get_dy(i, j, dx)` read against the pool itself (see getOnChainDy()
   * below), not from `multiCurrencyRouter`'s mock spot rate table. The mock
   * rate table is still used, but ONLY inside `estimateHopOutputMock()` for
   * the `dryRun: true` path, which is explicitly network-free by design (see
   * `dryRun` doc below) — it has no bearing on real slippage protection.
   *
   * This closes out the INSUFFICIENT_TOKEN root cause from the handoff doc:
   * `min_dy` used to be computed from a mock rate that could (and did) sit
   * above what the pool could actually pay out, causing exchange() to revert.
   */
  async executeSwapViaCircle(params: {
    walletId: string;
    tokenIn: SupportedToken;
    tokenOut: SupportedToken;
    amountIn: number;
    idempotencyKey: string;
    /** Max acceptable slippage per hop, percent. Default 0.5%. */
    maxSlippagePercent?: number;
    /**
     * If true: resolve the route, compute per-hop amounts, and return them
     * WITHOUT calling approve()/exchange() or touching the network at all.
     * Use this to exercise the full Case 1/2/3 routing matrix in local
     * tests/CI for pairs whose pool address isn't verified yet (e.g.
     * USDC<->cirBTC right now) — it never hits the TODO_VERIFY guardrail
     * because it never attempts a real transaction.
     */
    dryRun?: boolean;
    /** Fires per-hop the instant that hop's exchangeTxId exists. See
     * ExchangeSubmittedEvent above. */
    onExchangeSubmitted?: OnExchangeSubmitted;
  }): Promise<{
    status: SwapStatus | 'DRY_RUN';
    routePath: SupportedToken[];
    hops: Array<{
      from: SupportedToken;
      to: SupportedToken;
      poolLabel: string;
      poolAddress: string;
      approveTxId: string;
      exchangeTxId: string;
      txHash?: string;
      outputAmount: number;
      /** Real gas cost of this hop's exchange() tx, from Circle's transaction record. Undefined on DRY_RUN hops. */
      gasUsed?: number;
      /** Set only when this hop's output leg needed unwrapping (e.g. WUSDC -> native USDC). */
      unwrapTxId?: string;
      unwrapTxHash?: string;
    }>;
    finalOutputAmount: number;
    submittedAt: string;
  }> {
    const {
      walletId,
      tokenIn,
      tokenOut,
      amountIn,
      idempotencyKey,
      maxSlippagePercent = 0.5,
      dryRun = false,
      onExchangeSubmitted,
    } = params;

    if (amountIn <= 0) {
      throw new AgentExecutorError('amountIn must be > 0', 'INVALID_AMOUNT', { amountIn });
    }

    // This single call is the entire "Case 1 / 2 / 3" decision — the route
    // planner in tokens-arc.ts returns 1 hop for direct pairs and 2 hops
    // (bridged through USDC) for EURC<->cirBTC. Nothing else in this method
    // needs to know which case it is.
    const route = getSwapRoute(tokenIn, tokenOut);

    console.log(
      `[AgentExecutor] executeSwapViaCircle${dryRun ? ' [DRY RUN]' : ''} | ` +
        `${amountIn} ${tokenIn} -> ${tokenOut} | hops=${route.length} | ` +
        `path=${route.map((h) => `${h.from}->${h.to}`).join(' -> ')} | ` +
        `wallet=${walletId} | key=${idempotencyKey}`,
    );

    if (dryRun) {
      // Walks the same routing matrix and amount math as the live path, but
      // never calls the Circle SDK and never touches CURVE_POOLS.address —
      // so it works identically whether a pool address is verified yet or not.
      let simAmount = amountIn;
      const simHops = route.map((hop) => {
        // dryRun is explicitly network-free (see doc above), so this stays
        // on the mock rate table — it never calls getOnChainDy().
        const expectedOut = this.estimateHopOutputMock(hop, simAmount);
        const hopEntry = {
          from: hop.from,
          to: hop.to,
          poolLabel: hop.pool.label,
          poolAddress: hop.pool.address,
          approveTxId: 'DRY_RUN',
          exchangeTxId: 'DRY_RUN',
          txHash: undefined,
          outputAmount: expectedOut,
        };
        simAmount = expectedOut;
        return hopEntry;
      });

      return {
        status: 'DRY_RUN',
        routePath: [tokenIn, ...route.map((h) => h.to)],
        hops: simHops,
        finalOutputAmount: simAmount,
        submittedAt: new Date().toISOString(),
      };
    }

    // ── Guardrail: insufficient-balance interceptor ─────────────────────────
    // Runs before any approve()/exchange() call is made for this swap.
    // telegram-bot.ts already has its own balance check, but it's explicitly
    // best-effort/non-fatal there (a failed balance fetch just logs a
    // warning and lets the swap proceed) and it isn't the only caller of
    // this method — putting the real check here means it's enforced
    // regardless of caller, and a failed *balance fetch itself* (network
    // blip, Circle API hiccup) fails the swap loudly instead of silently
    // waving it through, unlike the bot-level check.
    const balances = await this.getWalletBalances(walletId);
    const available = balances.find((b) => b.token === tokenIn)?.amount ?? 0;
    if (amountIn > available) {
      throw new AgentExecutorError(
        `Insufficient ${tokenIn} balance: requested ${amountIn}, wallet holds ${available}. ` +
          `Refusing to initiate approve()/exchange() — this would only burn gas on an ` +
          `estimation failure downstream.`,
        'INSUFFICIENT_BALANCE',
        { walletId, tokenIn, amountIn, available },
      );
    }

    const hopResults: Array<{
      from: SupportedToken;
      to: SupportedToken;
      poolLabel: string;
      poolAddress: string;
      approveTxId: string;
      exchangeTxId: string;
      txHash?: string;
      outputAmount: number;
      /** Real gas cost of this hop's exchange() tx, from Circle's transaction record. */
      gasUsed?: number;
      /** Set only when this hop's output leg needed unwrapping (e.g. WUSDC -> native USDC). */
      unwrapTxId?: string;
      unwrapTxHash?: string;
    }> = [];

    let currentAmount = amountIn;

    for (let hopIndex = 0; hopIndex < route.length; hopIndex++) {
      const hop = route[hopIndex]!;

      // ── Discriminator dispatch ──────────────────────────────────────────
      // hop.pool.kind (tokens-arc.ts) says which on-chain interface this
      // specific hop actually speaks. Added 2026-07-03 after discovering
      // Pool B (USDC<->cirBTC) is Uniswap-V3-style (UniversalRouter +
      // SynthraV3Pool), not Curve, even though it lives in the same
      // CURVE_POOLS registry as Pool A. Routing every hop through the
      // Curve-only path (resolveAndVerifyPoolCoins() calling coins() with
      // CURVE_POOL_READ_ABI) is exactly what produced the confusing ENS
      // error earlier — that Curve ABI call was never going to succeed
      // against a V3 pool, address or no address. This switch is now the
      // single place a hop's kind decides its execution branch; adding a
      // 3rd interface later only requires a 3rd case here.
      let hopEntry: {
        from: SupportedToken;
        to: SupportedToken;
        poolLabel: string;
        poolAddress: string;
        approveTxId: string;
        exchangeTxId: string;
        txHash?: string;
        outputAmount: number;
        gasUsed?: number;
        unwrapTxId?: string;
        unwrapTxHash?: string;
      };

      if (hop.pool.kind === 'curve') {
        hopEntry = await this.executeCurveHop({
          walletId,
          hop,
          hopIndex,
          totalHops: route.length,
          currentAmount,
          maxSlippagePercent,
          idempotencyKey,
          onExchangeSubmitted,
        });
      } else if (hop.pool.kind === 'universal-router-v3') {
        hopEntry = await this.executeV3Hop({
          walletId,
          hop,
          hopIndex,
          totalHops: route.length,
          currentAmount,
          maxSlippagePercent,
          idempotencyKey,
          onExchangeSubmitted,
        });
      } else {
        // Exhaustiveness guard — fires only if a 3rd `kind` value is added
        // to tokens-arc.ts's CurvePoolConfig without a matching branch here.
        const unknownKind: never = hop.pool.kind;
        throw new AgentExecutorError(
          `${hop.pool.label} has an unrecognized pool kind "${unknownKind}" — no execution ` +
            `branch wired up for it. Add a case to the dispatch in executeSwapViaCircle().`,
          'UNKNOWN_POOL_KIND',
          { pool: hop.pool.label, pair: `${hop.from}-${hop.to}` },
        );
      }

      console.log(
        `[AgentExecutor] Hop ${hopIndex} complete | ${currentAmount} ${hop.from} -> ` +
          `${hopEntry.outputAmount} ${hop.to} | pool=${hop.pool.label} | ` +
          `exchangeTxId=${hopEntry.exchangeTxId}`,
      );

      hopResults.push(hopEntry);

      // Output of this hop becomes input of the next hop.
      currentAmount = hopEntry.outputAmount;
    }

    const finalOutputAmount = currentAmount;

    console.log(
      `[AgentExecutor] ✓ executeSwapViaCircle complete | ${amountIn} ${tokenIn} -> ` +
        `${finalOutputAmount} ${tokenOut} | hops=${hopResults.length}`,
    );

    return {
      status: 'CONFIRMED',
      routePath: [tokenIn, ...route.map((h) => h.to)],
      hops: hopResults,
      finalOutputAmount,
      submittedAt: new Date().toISOString(),
    };
  }

  /**
   * Executes one hop through a `kind: 'curve'` pool (Pool A today). This is
   * the exact logic that used to live inline in executeSwapViaCircle()'s
   * loop, extracted unchanged so it can sit next to executeV3Hop() as a
   * sibling branch under the hop.pool.kind dispatch above.
   */
  private async executeCurveHop(params: {
    walletId: string;
    hop: SwapHop;
    hopIndex: number;
    totalHops: number;
    currentAmount: number;
    maxSlippagePercent: number;
    idempotencyKey: string;
    onExchangeSubmitted?: OnExchangeSubmitted;
  }): Promise<{
    from: SupportedToken;
    to: SupportedToken;
    poolLabel: string;
    poolAddress: string;
    approveTxId: string;
    exchangeTxId: string;
    txHash?: string;
    outputAmount: number;
    gasUsed?: number;
    unwrapTxId?: string;
    unwrapTxHash?: string;
  }> {
    const { walletId, hop, hopIndex, totalHops, currentAmount, maxSlippagePercent, idempotencyKey, onExchangeSubmitted } =
      params;

    // Resolve + verify this hop's real on-chain coin addresses AND real
    // decimals ONCE, up front — both the quote (get_dy) and the trade
    // (approve/exchange) below use this same result, so they can never
    // silently disagree with each other. This is also what fixes the
    // dust/zero-quote bug: `fromDecimals` here is WUSDC's real 18, not
    // native USDC's 6, whenever this hop's "from" leg is wrapped.
    const resolvedCoins = await this.resolveAndVerifyPoolCoins(hop);

    const amountInBaseUnits = parseUnits(
      AgentExecutor.toParseableAmountString(currentAmount, resolvedCoins.fromDecimals),
      resolvedCoins.fromDecimals,
    ).toString();

    // Real pre-trade quote, read live off the pool itself — this is what
    // replaces the mock spot rate that caused the INSUFFICIENT_TOKEN
    // revert (see handoff doc §3). `dyBaseUnits` is the pool's own answer
    // to "what would exchange() pay out right now for this exact dx?", so
    // basing min_dy on it (rather than an independent rate table) means
    // min_dy can never be stricter than what the pool can actually deliver
    // at quote time — only real slippage between quote and execution can
    // still cause a revert, which is what min_dy is supposed to guard against.
    const dyBaseUnits = await this.getOnChainDy(hop, BigInt(amountInBaseUnits));

    // SAFETY GUARD: a live quote of exactly 0 must never silently become
    // min_dy=0. min_dy=0 means exchange() will accept ANY output, including
    // a total loss of the input — the opposite of what slippage protection
    // is for. Refuse and surface this loudly instead of trading blind. Now
    // that dx is scaled with the correct real decimals, a genuine 0 here
    // means the pool truly has no usable liquidity in this direction (the
    // dust-input false-positive from wrong decimals is fixed) — still
    // worth a human glance before assuming that, rather than silently
    // continuing.
    if (dyBaseUnits === 0n) {
      throw new AgentExecutorError(
        `${hop.pool.label} returned a live get_dy() quote of exactly 0 for ` +
          `${hop.from}->${hop.to} (i=${hop.i}, j=${hop.j}, dx=${amountInBaseUnits}, ` +
          `input decimals=${resolvedCoins.fromDecimals}) — refusing to trade with min_dy=0, ` +
          `which would accept any output including total loss. If get_dy(${hop.i}, ${hop.j}, ` +
          `${amountInBaseUnits}) also returns 0 via a direct RPC call, this pool/direction ` +
          `genuinely has no usable liquidity right now.`,
        'ZERO_QUOTE_REFUSED',
        { pool: hop.pool.label, pair: `${hop.from}-${hop.to}`, i: hop.i, j: hop.j, dx: amountInBaseUnits },
      );
    }

    // Integer bps math on the bigint directly — avoids the float
    // round-trip (bigint -> Number -> multiply -> back to bigint) that
    // toBaseUnits()/fromBaseUnits() would otherwise introduce here.
    const slippageBps = BigInt(percentToBps(maxSlippagePercent));
    if (slippageBps < 0n || slippageBps > 10_000n) {
      throw new AgentExecutorError(`maxSlippagePercent out of range: ${maxSlippagePercent}%`, 'INVALID_SLIPPAGE', {
        maxSlippagePercent,
      });
    }
    const minOutBaseUnitsBig = (dyBaseUnits * (10_000n - slippageBps)) / 10_000n;
    const minOutBaseUnits = minOutBaseUnitsBig.toString();

    // Decimal form of the live quote — used only for logs and as the
    // fallback "expected output" if the confirmed tx receipt doesn't
    // surface a realized amount (see realizedOutput below). NOT used for
    // min_dy itself, which stays in exact base units end-to-end. Uses the
    // REAL output-coin decimals (resolvedCoins.toDecimals), not a
    // symbol-based assumption.
    const expectedOut = Number(formatUnits(dyBaseUnits, resolvedCoins.toDecimals));

    console.log(
      `[AgentExecutor] Hop ${hopIndex}: live get_dy quote | ` +
        `${hop.pool.label} | dx=${amountInBaseUnits} -> dy=${dyBaseUnits.toString()} ` +
        `${hop.to} | slippage=${maxSlippagePercent}% -> min_dy=${minOutBaseUnits}`,
    );

    const hopResult = await this.executeApproveAndExchange({
      walletId,
      hop,
      resolvedCoins,
      amountDecimal: currentAmount.toString(),
      amountInBaseUnits,
      minOutBaseUnits,
      idempotencyKeyBase: idempotencyKey,
      hopIndex,
      totalHops,
      onExchangeSubmitted,
    });

    // The exact realized output amount comes from the confirmed tx receipt
    // (token transfer log), not from our pre-trade estimate. If the SDK
    // response doesn't surface it, fall back to the pre-trade estimate so
    // downstream hops still have a usable number, and flag it clearly.
    const realizedOutput = hopResult.realizedOutputAmount ?? expectedOut;

    return {
      from: hop.from,
      to: hop.to,
      poolLabel: hop.pool.label,
      poolAddress: hop.pool.address,
      approveTxId: hopResult.approveTxId,
      exchangeTxId: hopResult.exchangeTxId,
      txHash: hopResult.txHash,
      outputAmount: realizedOutput,
      gasUsed: hopResult.gasUsed,
      unwrapTxId: hopResult.unwrapTxId,
      unwrapTxHash: hopResult.unwrapTxHash,
    };
  }

  /**
   * Executes one hop through a `kind: 'universal-router-v3'` pool (Pool B
   * today). Sibling of executeCurveHop() under the hop.pool.kind dispatch
   * in executeSwapViaCircle().
   *
   * This wires the DISPATCH correctly — the whole point of this change —
   * but deliberately still refuses to complete a real trade, behind two
   * separate, clearly-labeled guardrails:
   *   1. `hop.pool.v3Hops` unconfirmed/empty (tokens-arc.ts still needs
   *      `undefined` for Pool B).
   *   2. No live on-chain V3 quote source is wired in yet. Curve pools have
   *      get_dy() (CURVE_POOL_READ_ABI) to compute a trustworthy min_dy;
   *      there is no equivalent V3 quoter call implemented here yet
   *      (would be a Uniswap Quoter contract call, or pool slot0
   *      sqrtPriceX96 math). Guessing a slippage floor from
   *      multiCurrencyRouter's MOCK_POOL_RATES (fake data) or reusing the
   *      Curve get_dy() ABI against a V3 pool (wrong function entirely)
   *      would be exactly the kind of "chọn đại 1 bên" this project has
   *      been explicit about never doing when real funds are at stake — so
   *      this refuses instead.
   * Once both are resolved, replace the final throw below with a real
   * quote read and the call to executeV3SwapExactIn() — the
   * amountInBaseUnits/tokenIn/tokenOut/recipient plumbing above it is
   * already correct and ready to use.
   */
  private async executeV3Hop(params: {
    walletId: string;
    hop: SwapHop;
    hopIndex: number;
    totalHops: number;
    currentAmount: number;
    maxSlippagePercent: number;
    idempotencyKey: string;
    onExchangeSubmitted?: OnExchangeSubmitted;
  }): Promise<{
    from: SupportedToken;
    to: SupportedToken;
    poolLabel: string;
    poolAddress: string;
    approveTxId: string;
    exchangeTxId: string;
    txHash?: string;
    outputAmount: number;
    gasUsed?: number;
    unwrapTxId?: string;
    unwrapTxHash?: string;
  }> {
    const { walletId, hop, hopIndex, totalHops, currentAmount, idempotencyKey, onExchangeSubmitted } = params;

    if (!hop.pool.v3Hops || hop.pool.v3Hops.length === 0) {
      throw new AgentExecutorError(
        `${hop.pool.label} has no confirmed V3 hop route — refusing to trade. Fill in ` +
          `CURVE_POOLS.USDC_cirBTC.v3Hops in tokens-arc.ts with the real pool addresses and ` +
          `fee() values, read off Arcscan's Read Contract tab — not guessed — before retrying.`,
        'V3_HOPS_UNCONFIRMED',
        { pool: hop.pool.label, pair: `${hop.from}-${hop.to}` },
      );
    }

    // ── Runtime Path Inversion ────────────────────────────────────────────
    // hop.pool.v3Hops is configured once, in one direction (e.g.
    // USDC->EURC->USDC->cirBTC for the USDC_cirBTC pool). If the user is
    // trading the *other* direction (cirBTC->USDC), we detect that here and
    // invert the chain at runtime instead of throwing V3_HOPS_MISMATCH.
    //
    //   Forward: hop.from == firstHop.tokenIn            → use hops as-is
    //   Reverse: hop.from == lastHop.tokenOut             → invert
    //   Neither: config genuinely doesn't match this leg → real bug, throw
    const configuredFirstHop = hop.pool.v3Hops[0];
    const configuredLastHop = hop.pool.v3Hops[hop.pool.v3Hops.length - 1];

    const isForward = configuredFirstHop.tokenIn === hop.from;
    const isReverse = configuredLastHop.tokenOut === hop.from;

    if (!isForward && !isReverse) {
      throw new AgentExecutorError(
        `${hop.pool.label}'s v3Hops chain (${configuredFirstHop.tokenIn}->...->${configuredLastHop.tokenOut}) ` +
          `does not match the requested leg (${hop.from}->${hop.to}) in either direction — ` +
          `refusing to trade a mismatched route. Check tokens-arc.ts v3Hops config.`,
        'V3_HOPS_MISMATCH',
        { pool: hop.pool.label, pair: `${hop.from}-${hop.to}`, configuredChain: hop.pool.v3Hops },
      );
    }

    let effectiveV3Hops: typeof hop.pool.v3Hops;

    if (isForward) {
      effectiveV3Hops = hop.pool.v3Hops;
      console.log(
        `[AgentExecutor] Hop ${hopIndex}: V3 FORWARD path | ${hop.from} → ${hop.to} | ` +
          `hops=${hop.pool.v3Hops.length} (no inversion needed)`,
      );
    } else {
      // Reverse the hop order and flip tokenIn/tokenOut (and their address
      // overrides) within each hop so the chain now reads hop.from -> ... -> hop.to.
      effectiveV3Hops = [...hop.pool.v3Hops].reverse().map((h) => ({
        poolAddress: h.poolAddress,
        tokenIn: h.tokenOut,
        tokenOut: h.tokenIn,
        feeTier: h.feeTier,
        tokenInAddressOverride: h.tokenOutAddressOverride,
        tokenOutAddressOverride: h.tokenInAddressOverride,
      }));

      console.log(
        `[AgentExecutor] Hop ${hopIndex}: V3 REVERSE path detected | ` +
          `${hop.from} → ${hop.to} | config was ${configuredFirstHop.tokenIn}→...→${configuredLastHop.tokenOut} | ` +
          `inverted to ${effectiveV3Hops[0].tokenIn}→...→${effectiveV3Hops[effectiveV3Hops.length - 1].tokenOut} | ` +
          `hops=${effectiveV3Hops.length}`,
      );
    }

    // Sanity-check post-inversion: this is an assert, not a business-logic
    // branch — it should never fire if the inversion above is correct.
    const effectiveFirst = effectiveV3Hops[0];
    const effectiveLast = effectiveV3Hops[effectiveV3Hops.length - 1];
    if (effectiveFirst.tokenIn !== hop.from || effectiveLast.tokenOut !== hop.to) {
      throw new AgentExecutorError(
        `[BUG] After ${isReverse ? 'inverting' : 'keeping'} v3Hops for ${hop.pool.label}, ` +
          `effective chain (${effectiveFirst.tokenIn}→...→${effectiveLast.tokenOut}) still ` +
          `doesn't match requested leg (${hop.from}→${hop.to}). ` +
          `This is an agent-executor.ts bug — file a report with the v3Hops config below.`,
        'V3_HOPS_INVERSION_BUG',
        { pool: hop.pool.label, pair: `${hop.from}-${hop.to}`, effectiveV3Hops },
      );
    }

    // Resolve each hop's token addresses, honoring per-hop overrides
    // (e.g. the inferred-WUSDC intermediate) before falling back to the
    // symbol's native ARC_TOKEN_CONTRACTS address. Uses effectiveV3Hops so
    // this is correct for both forward and reverse legs.
    const resolvedHops = effectiveV3Hops.map((h) => ({
      tokenIn: h.tokenInAddressOverride ?? ARC_TOKEN_CONTRACTS[h.tokenIn],
      feeTier: h.feeTier,
      tokenOut: h.tokenOutAddressOverride ?? ARC_TOKEN_CONTRACTS[h.tokenOut],
    }));

    // ── REVERTED 2026-07-04 ──────────────────────────────────────────────
    // A previous fix here unconditionally wrapped native USDC -> WUSDC
    // before this leg, on the theory that native USDC has no approve() to
    // call (mirroring the Curve path's real wrap requirement). The
    // getOnChainV3ChainedQuote() diagnostic added alongside that fix has
    // now DISPROVEN that theory: hop 0's real pool (0x1c02648cf1...)
    // reported token0 = 0x3600000000000000000000000000000000000000 (native
    // USDC) with a working decimals() = 6 — i.e. native USDC on Arc is
    // itself a real, directly-usable ERC-20 contract for this pool, not a
    // non-ERC20 gas asset requiring a wrapper. The wrap step was removed;
    // approve()/Permit2 now target native USDC directly for hop 0, same as
    // before that fix. The ESTIMATION_ERROR that originally motivated the
    // wrap was very likely just the truncated PERMIT2_ADDRESS_ASSUMED typo
    // fixed the same day, not a missing-approve()-on-native-USDC problem.
    // Do NOT reintroduce this wrap without a getOnChainV3ChainedQuote() log
    // actually showing token0()/token1() as WUSDC_CONTRACT_ADDRESS for this
    // specific pool — see the guard added there, which will now fail loudly
    // instead of silently mispricing if this assumption is ever wrong again.

    const tokenInAddress = resolvedHops[0].tokenIn;
    const tokenOutAddress = resolvedHops[resolvedHops.length - 1].tokenOut;

    // Decimals are read live from the on-chain contract address (not the
    // symbol), so this is automatically correct whether tokenInAddress is
    // USDC (forward leg) or cirBTC (reverse leg).
    const [fromDecimals] = await Promise.all([this.getErc20Decimals(tokenInAddress)]);

    const amountInBaseUnits = parseUnits(
      AgentExecutor.toParseableAmountString(currentAmount, fromDecimals),
      fromDecimals,
    ).toString();

    const hopSummary = effectiveV3Hops
      .map((h) => `${h.tokenIn}--pool:${h.poolAddress}(fee${h.feeTier})-->${h.tokenOut}`)
      .join(' | ');
    console.log(
      `[AgentExecutor] Hop ${hopIndex}: V3 branch dispatched | ${hop.pool.label} | ` +
        `${effectiveV3Hops.length}-hop ${isReverse ? 'INVERTED' : 'forward'} chain: ${hopSummary} | ` +
        `dx=${amountInBaseUnits} (${fromDecimals} decimals) | wallet=${walletId} | key=${idempotencyKey}`,
    );

    // Live pre-trade quote, chained across all hops — see
    // getOnChainV3ChainedQuote()'s doc block for exactly what this is (spot
    // price via slot0()) and is NOT (a real Quoter simulation), and why
    // maxSlippagePercent matters more here than it does for the Curve path.
    // Uses effectiveV3Hops so the quote direction matches the actual trade.
    const quote = await this.getOnChainV3ChainedQuote(effectiveV3Hops, resolvedHops, BigInt(amountInBaseUnits));

    const slippageBps = BigInt(percentToBps(params.maxSlippagePercent));
    if (slippageBps < 0n || slippageBps > 10_000n) {
      throw new AgentExecutorError(`maxSlippagePercent out of range: ${params.maxSlippagePercent}%`, 'INVALID_SLIPPAGE', {
        maxSlippagePercent: params.maxSlippagePercent,
      });
    }
    const minOutBaseUnitsBig = (quote.outputBaseUnits * (10_000n - slippageBps)) / 10_000n;
    const minOutBaseUnits = minOutBaseUnitsBig.toString();

    const [toDecimals, recipientAddress] = await Promise.all([
      this.getErc20Decimals(tokenOutAddress),
      this.getWalletAddress(walletId),
    ]);
    const expectedOut = Number(formatUnits(quote.outputBaseUnits, toDecimals));

    console.log(
      `[AgentExecutor] Hop ${hopIndex}: chained slot0 quote | ${hop.pool.label} | ` +
        `dx=${amountInBaseUnits} -> dy=${quote.outputBaseUnits.toString()} ${hop.to} (spot-price estimate) | ` +
        `slippage=${params.maxSlippagePercent}% -> min_dy=${minOutBaseUnits} | perHop=${JSON.stringify(quote.perHop)}`,
    );

    // AgentExecutor.UNIVERSAL_ROUTER_ADDRESS is now confirmed (2026-07-03) —
    // executeV3SwapExactIn() still re-checks it itself (same guardrail
    // pattern as the Curve path's TODO_VERIFY address checks), so a future
    // regression that blanks it back out still fails loudly here rather
    // than silently sending a swap to an empty/placeholder address.
    const poolAddressSummary = effectiveV3Hops.map((h) => h.poolAddress).join(' -> ');

    // BUGFIX 2026-07-04 (v1): this hook was accepted as a param but never
    // called anywhere in the V3 branch (unlike executeApproveAndExchange(),
    // the Curve-branch equivalent). Net effect: every V3 swap settled for
    // real on-chain but telegram-bot.ts's finalHopSwapId stayed null, so
    // neither the automated_swaps row nor the extended_transaction_history
    // row (the only table the Dashboard reads) ever got written.
    //
    // BUGFIX 2026-07-04 (v2): the v1 fix above called onExchangeSubmitted
    // AFTER `await this.executeV3SwapExactIn(...)` resolved — but that
    // method polls internally until the tx is CONFIRMED/FAILED before
    // returning. So the automated_swaps row (created inside this hook, in
    // telegram-bot.ts) didn't exist yet while Circle's real webhook was
    // already delivering SUBMITTED/CONFIRMED events for this exact tx —
    // they landed as [PATH B] orphans and were never redelivered, leaving
    // the row that got inserted moments later stuck on its PENDING insert
    // default forever despite the swap having already confirmed on-chain.
    //
    // Fix: pass onSwapTxSubmitted into executeV3SwapExactIn so it fires the
    // instant swapTxId exists, BEFORE the internal poll starts — matching
    // exactly when the Curve branch's executeApproveAndExchange() fires its
    // own onExchangeSubmitted (immediately after exchangeTxId, before its
    // own pollTransactionUntilTerminal call).
    const execResult = await this.executeV3SwapExactIn({
      walletId,
      hops: resolvedHops,
      amountInBaseUnits,
      minOutBaseUnits,
      recipientAddress,
      idempotencyKeyBase: idempotencyKey,
      maxSlippagePercent: params.maxSlippagePercent,
      onSwapTxSubmitted: onExchangeSubmitted
        ? async (swapTxId: string) => {
            await onExchangeSubmitted({
              idempotencyKey,
              hopIndex,
              totalHops,
              from: hop.from,
              to: hop.to,
              poolLabel: hop.pool.label,
              poolAddress: poolAddressSummary,
              exchangeTxId: swapTxId,
              amountInBaseUnits,
              minOutBaseUnits,
              walletId,
            });
          }
        : undefined,
    });

    return {
      from: hop.from,
      to: hop.to,
      poolLabel: hop.pool.label,
      poolAddress: poolAddressSummary,
      // Two approvals happen inside executeV3SwapExactIn (ERC20->Permit2,
      // then Permit2->UniversalRouter); this field keeps the ERC20 one,
      // since that's the one this return shape has room for. Both tx IDs
      // are still visible in the console log emitted by
      // executeV3SwapExactIn() itself if the Permit2 one is needed too.
      approveTxId: execResult.approveTxId ?? execResult.permit2ApproveTxId ?? '',
      exchangeTxId: execResult.swapTxId,
      txHash: execResult.txHash,
      outputAmount: expectedOut,
      gasUsed: execResult.gasUsed,
    };
  }

  /**
   * Mock-rate output estimate. As of the get_dy() fix, this is used ONLY by
   * `executeSwapViaCircle(..., { dryRun: true })` — the real live-trade path
   * uses `getOnChainDy()` below instead. Kept around specifically so dryRun
   * can keep exercising the full Case 1/2/3 routing matrix (including the
   * still-unverified Pool B pair) without ever touching the network, per its
   * own doc contract above.
   *
   * ⚠️ Backed by `multiCurrencyRouter.getSpotRate()`, which is mock data
   * (see multi-currency-router.ts MOCK_POOL_RATES). Do not use this for any
   * real slippage floor — that's what getOnChainDy() is for.
   */
  private estimateHopOutputMock(hop: SwapHop, amountIn: number): number {
    const spotRate = multiCurrencyRouter.getSpotRate(hop.from, hop.to);
    return amountIn * spotRate;
  }

  /**
   * Lazily-initialized read-only JSON-RPC provider, separate from the Circle
   * signing client. Requires ARC_RPC_URL — an RPC endpoint on the SAME chain
   * as `this.defaultBlockchain` (Circle's `blockchain` string, e.g.
   * 'ETH-SEPOLIA', isn't itself a usable RPC URL, so this can't be derived
   * from existing config and has to be its own env var).
   */
  private getReadOnlyProvider(): JsonRpcProvider {
    if (!this.readOnlyProvider) {
      const rpcUrl = requireEnv('ARC_RPC_URL');
      this.readOnlyProvider = new JsonRpcProvider(rpcUrl);
    }
    return this.readOnlyProvider;
  }

  /**
   * Live pre-trade quote for a `kind: 'universal-router-v3'` chain, built
   * from each hop pool's own `slot0()` — NOT a Quoter contract call (none
   * is wired in / confirmed to exist for Synthra as of 2026-07-03).
   *
   * WHAT THIS IS: `slot0().sqrtPriceX96` gives the pool's CURRENT spot
   * price (token1/token0, raw base units, scaled by 2^96). Converting that
   * to an expected output via `amountOut = amountIn * (sqrtPriceX96)^2 /
   * 2^192` (or the inverse, depending on which side `tokenIn` is) is exact
   * Q96 fixed-point math — not an approximation of the formula itself.
   * The pool's `fee()` tier (already confirmed per-hop in tokens-arc.ts) is
   * subtracted from the input before that price is applied, matching how
   * Uniswap V3 pools take their fee off the top.
   *
   * WHAT THIS IS NOT: a real Quoter's `quoteExactInput()`. `slot0()` only
   * reports the price AT THE CURRENT TICK — it has no visibility into how
   * much liquidity sits in the ticks the trade would actually walk through.
   * A real Quoter (or the pool itself during actual execution) simulates
   * crossing ticks and accounts for the liquidity actually available at
   * each price level; this spot-price estimate does not, so it is
   * systematically optimistic versus what a trade will really receive,
   * with the gap growing when: (a) trade size is large relative to the
   * pool's liquidity at the current tick, (b) liquidity is thin/concentrated
   * away from the current price, or (c) chained across multiple hops (this
   * pair is 3), where each hop's optimism compounds into the next hop's
   * input. `maxSlippagePercent` is the only thing standing between this
   * optimistic estimate and a reverted/execute-at-a-loss trade — treat it
   * as a real safety margin against a known-imprecise quote, not
   * boilerplate. If a real Quoter or on-chain simulation ever becomes
   * available, prefer it over this.
   *
   * Refuses the same TODO_VERIFY-style guardrail posture as getOnChainDy():
   * every pool address here is one of the fee()-confirmed addresses from
   * tokens-arc.ts's v3Hops, so there's no unverified-address branch to
   * guard against here the way there was for Pool B's `address` field.
   */
  private async getOnChainV3ChainedQuote(
    v3Hops: V3HopConfig[],
    resolvedHops: Array<{ tokenIn: string; feeTier: number; tokenOut: string }>,
    amountInBaseUnits: bigint,
  ): Promise<{ outputBaseUnits: bigint; perHop: Array<{ poolAddress: string; amountInBaseUnits: string; amountOutBaseUnits: string }> }> {
    const provider = this.getReadOnlyProvider();
    const perHop: Array<{ poolAddress: string; amountInBaseUnits: string; amountOutBaseUnits: string }> = [];
    let currentAmountBaseUnits = amountInBaseUnits;
    const Q192 = 2n ** 192n;

    for (let i = 0; i < v3Hops.length; i++) {
      const hopConfig = v3Hops[i]!;
      const resolved = resolvedHops[i]!;

      let sqrtPriceX96: bigint;
      let token0: string;
      let token1: string;
      try {
        const pool = new Contract(hopConfig.poolAddress, V3_POOL_READ_ABI, provider);
        const [slot0, t0, t1] = await Promise.all([pool.slot0(), pool.token0(), pool.token1()]);
        sqrtPriceX96 = BigInt(slot0[0]);
        token0 = String(t0);
        token1 = String(t1);
      } catch (err) {
        this.logSdkError(`getOnChainV3ChainedQuote() slot0()/token0()/token1() on hop ${i} (${hopConfig.poolAddress})`, err);
        throw new AgentExecutorError(
          `Failed to read slot0()/token0()/token1() from hop ${i}'s pool (${hopConfig.poolAddress}): ${(err as Error).message}`,
          'V3_SLOT0_READ_ERROR',
          { hopIndex: i, poolAddress: hopConfig.poolAddress },
        );
      }

      // DIAGNOSTIC (2026-07-04): the Q96 math below is base-unit-to-base-unit
      // and therefore decimals-agnostic IF `resolved.tokenIn`/`resolved.tokenOut`
      // are actually the two real addresses this pool holds. If our
      // tokens-arc.ts override (WUSDC vs native vs some other representation)
      // is wrong for this hop, the math still silently runs — just against
      // the wrong side/wrong token — producing a wildly-off-scale result
      // instead of an obvious error. Logging real token0()/token1() plus
      // their real decimals() here, every run, means the NEXT log dump
      // proves or disproves our address assumptions directly instead of
      // guessing again from an inflated dy.
      const [token0Decimals, token1Decimals] = await Promise.all([
        this.getErc20Decimals(token0),
        this.getErc20Decimals(token1),
      ]);
      console.log(
        `[AgentExecutor] getOnChainV3ChainedQuote | hop ${i} (${hopConfig.poolAddress}) | ` +
          `token0=${token0} (${token0Decimals} dec) | token1=${token1} (${token1Decimals} dec) | ` +
          `assumed tokenIn=${resolved.tokenIn} | assumed tokenOut=${resolved.tokenOut}`,
      );

      const tokenInMatchesToken0 = resolved.tokenIn.toLowerCase() === token0.toLowerCase();
      const tokenInMatchesToken1 = resolved.tokenIn.toLowerCase() === token1.toLowerCase();
      if (!tokenInMatchesToken0 && !tokenInMatchesToken1) {
        // Previously this silently fell into the `else` (treat-as-token1)
        // branch below, which is how a wrong address assumption turned into
        // an astronomically-inflated dy (and a real min_dy no swap could
        // ever satisfy) instead of a loud, obvious failure. Refuse instead.
        throw new AgentExecutorError(
          `Hop ${i} (${hopConfig.poolAddress}): our assumed tokenIn address ` +
            `(${resolved.tokenIn}) matches NEITHER this pool's real token0 ` +
            `(${token0}) nor token1 (${token1}). tokens-arc.ts's ` +
            `tokenIn/tokenInAddressOverride for this hop is wrong — fix it ` +
            `against these real addresses before retrying, rather than ` +
            `letting the price math silently run against the wrong token.`,
          'V3_TOKEN_ADDRESS_MISMATCH',
          { hopIndex: i, poolAddress: hopConfig.poolAddress, assumedTokenIn: resolved.tokenIn, token0, token1 },
        );
      }
      const inputIsToken0 = tokenInMatchesToken0;

      // Symmetric sanity check on the OUTPUT side: whichever side tokenIn
      // isn't, tokenOut must be — otherwise tokens-arc.ts has tokenIn and
      // tokenOut pointing at the same side, or at some third address, either
      // of which would also silently mis-price this hop.
      const expectedTokenOut = inputIsToken0 ? token1 : token0;
      if (resolved.tokenOut.toLowerCase() !== expectedTokenOut.toLowerCase()) {
        throw new AgentExecutorError(
          `Hop ${i} (${hopConfig.poolAddress}): our assumed tokenOut address ` +
            `(${resolved.tokenOut}) does not match this pool's real ` +
            `${inputIsToken0 ? 'token1' : 'token0'} (${expectedTokenOut}). ` +
            `tokens-arc.ts's tokenOut/tokenOutAddressOverride for this hop is wrong.`,
          'V3_TOKEN_ADDRESS_MISMATCH',
          { hopIndex: i, poolAddress: hopConfig.poolAddress, assumedTokenOut: resolved.tokenOut, expectedTokenOut },
        );
      }

      // Fee comes off the input before the price curve applies — feeTier is
      // in hundredths of a bip (e.g. 3000 = 0.30%), so denominator is 1e6.
      const FEE_DENOMINATOR = 1_000_000n;
      const amountInAfterFee = (currentAmountBaseUnits * (FEE_DENOMINATOR - BigInt(hopConfig.feeTier))) / FEE_DENOMINATOR;

      const priceQ192 = sqrtPriceX96 * sqrtPriceX96; // token1/token0, scaled by 2^192
      const amountOutBaseUnits = inputIsToken0
        ? (amountInAfterFee * priceQ192) / Q192
        : (amountInAfterFee * Q192) / priceQ192;

      if (amountOutBaseUnits === 0n) {
        throw new AgentExecutorError(
          `Hop ${i} (${hopConfig.poolAddress}, ${hopConfig.tokenIn}->${hopConfig.tokenOut}) produced a ` +
            `spot-price quote of exactly 0 for dx=${currentAmountBaseUnits.toString()} — refusing to ` +
            `chain a zero-output hop into the next leg.`,
          'V3_ZERO_QUOTE_REFUSED',
          { hopIndex: i, poolAddress: hopConfig.poolAddress, dx: currentAmountBaseUnits.toString() },
        );
      }

      perHop.push({
        poolAddress: hopConfig.poolAddress,
        amountInBaseUnits: currentAmountBaseUnits.toString(),
        amountOutBaseUnits: amountOutBaseUnits.toString(),
      });
      console.log(
        `[AgentExecutor] getOnChainV3ChainedQuote | hop ${i} (${hopConfig.poolAddress}) | ` +
          `dx=${currentAmountBaseUnits.toString()} -> dy=${amountOutBaseUnits.toString()} ` +
          `(spot price, fee=${hopConfig.feeTier})`,
      );
      currentAmountBaseUnits = amountOutBaseUnits;
    }

    return { outputBaseUnits: currentAmountBaseUnits, perHop };
  }

  /**
   * Live pre-trade quote: reads `get_dy(i, j, dx)` directly off the target
   * Curve pool. This is what `min_dy` is now based on (see
   * executeSwapViaCircle above) — it replaces the mock-rate slippage floor
   * that was the confirmed root cause of the ORIGINAL INSUFFICIENT_TOKEN
   * revert in the handoff doc (§3, hypothesis 1).
   *
   * DECIMAL CONVENTION — confirmed selector/params, inferred precision:
   * get_dy(0, 1, 1000000) on Pool A returns 1414645234323506986. This raw
   * value is now cross-checked two ways: this code's ethers call, and a
   * manual "Read Contract" call on arcscan against the same pool address —
   * both return the identical number. That confirms the function selector
   * (0x5e0d443f), argument encoding, and RPC decoding here are all correct;
   * the pool itself is the source of this number, not a decoding bug.
   * What's still inferred (not read from verified source): why the number
   * is that large. If EURC's real decimals (6) were the return convention,
   * 1414645234323506986 would be ~1.4e12 EURC for 1 USDC — impossible. The
   * ratio down to a plausible ~1.4 EURC is exactly 10^12 = 10^(18-6), which
   * points to this pool returning get_dy() at a fixed 18-decimal internal
   * precision (WAD-style) rather than in the output token's native
   * decimals. `rescaleFromAssumedPoolPrecision()` below divides that back
   * out. This is a one-data-point inference, not a source-code-confirmed
   * fact — if a later swap's realized output doesn't match the rescaled
   * quote, that convention is the first thing to revisit.
   *
   * Refuses the same TODO_VERIFY-address pools that executeApproveAndExchange
   * refuses, for the same reason: an unverified address is untrustworthy for
   * reads just as much as for writes — a wrong contract can return whatever
   * `get_dy`-shaped number it wants.
   */
  private async getOnChainDy(hop: SwapHop, dxBaseUnits: bigint): Promise<bigint> {
    if (hop.pool.address.startsWith('TODO_VERIFY')) {
      throw new AgentExecutorError(
        `${hop.pool.label} has an unverified placeholder address — refusing to read ` +
          `get_dy() against it. Confirm the address in tokens-arc.ts before quoting or ` +
          `trading this pair.`,
        'UNVERIFIED_POOL_ADDRESS',
        { pool: hop.pool.label, pair: `${hop.from}-${hop.to}` },
      );
    }

    try {
      const provider = this.getReadOnlyProvider();
      const pool = new Contract(hop.pool.address, CURVE_POOL_READ_ABI, provider);
      const dyRaw: bigint = await pool.get_dy(hop.i, hop.j, dxBaseUnits);

      // NO rescale here. Confirmed 2026-07-02 via direct RPC script (no UI):
      // get_dy() returns its result in the OUTPUT coin's own real decimals
      // (EURC's coin returns 6-decimal units, WUSDC's coin returns 18-decimal
      // units) — this is a normal per-token-decimals pool, not a shared
      // 18-decimal WAD precision as an earlier session incorrectly inferred
      // from a single data point. `dxBaseUnits` passed in here MUST already
      // be scaled using the INPUT coin's real decimals (see the caller in
      // executeSwapViaCircle, which uses resolveAndVerifyPoolCoins().fromDecimals)
      // — get_dy() has no way to sanity-check that for us; a wrongly-scaled
      // dx (e.g. native USDC's 6 decimals for what is actually an 18-decimal
      // WUSDC leg) silently produces a dust-level input and looks like "no
      // liquidity" (a real 0 return) rather than an obvious error.
      console.log(`[AgentExecutor] getOnChainDy | dx=${dxBaseUnits.toString()} -> raw dy=${dyRaw.toString()}`);

      return dyRaw;
    } catch (err) {
      this.logSdkError(`getOnChainDy() on ${hop.pool.label} (i=${hop.i}, j=${hop.j})`, err);
      throw new AgentExecutorError(
        `Failed to read get_dy() from ${hop.pool.label}: ${(err as Error).message}`,
        'GET_DY_READ_ERROR',
        { pool: hop.pool.label, poolAddress: hop.pool.address, i: hop.i, j: hop.j, dxBaseUnits: dxBaseUnits.toString() },
      );
    }
  }

  /**
   * FIXED 2026-07-04: bridges a JS `number` hop amount (as threaded between
   * hops via `Number(formatUnits(...))`) into a string `parseUnits()` can
   * safely accept.
   *
   * Root cause of the "too many decimals for format" / NUMERIC_FAULT crash:
   * `currentAmount` is carried between hops as a plain `number`, produced by
   * `Number(formatUnits(bigIntBaseUnits, decimals))`. Converting a BigInt
   * ratio through IEEE-754 floating point routinely introduces noise past
   * the token's real decimal precision — e.g. an exact on-chain amount can
   * come back as `1.4153822696111877` (16 fractional digits) even though
   * the destination token only supports 6 or 8. `parseUnits(str, decimals)`
   * refuses any string with MORE fractional digits than `decimals` allows,
   * so `currentAmount.toString()` (which prints the full floating-point
   * noise) crashes on exactly this input.
   *
   * `toFixed(decimals)` rounds/truncates to the target token's own
   * precision before parseUnits() ever sees the string, which is the fix
   * ethers' own docs recommend for this exact situation. This is a
   * pragmatic guard rather than a full fix — the underlying float
   * round-trip between hops can still lose sub-smallest-unit precision —
   * but it stops a cosmetic floating-point artifact from crashing an
   * otherwise-valid swap.
   */
  private static toParseableAmountString(amount: number, decimals: number): string {
    if (!Number.isFinite(amount)) {
      throw new AgentExecutorError(
        `Cannot convert non-finite amount (${amount}) into base units`,
        'INVALID_AMOUNT',
        { amount, decimals },
      );
    }
    return amount.toFixed(decimals);
  }

  /**
   * Wraps `amountBaseUnits` of the wallet's native token (USDC — Arc's gas
   * asset) into the pool's expected wrapped representation (WUSDC), by
   * calling `deposit()` on the wrapped-token contract.
   *
   * Two things this depends on that are now CONFIRMED against Circle's own
   * docs/blog, not inferred from behavior:
   *  1. `createContractExecutionTransaction` accepts a top-level `amount`
   *     field — "the amount of native token that will be sent to the
   *     contract abi execution... payable [functions] only" (Circle API
   *     reference). Circle's own example calls it alongside `abiParameters`
   *     (e.g. `amount: '0'` next to an `approve()` call), confirming it's a
   *     sibling field, not nested inside abiParameters. UNIT FORMAT: like
   *     every other amount/amounts field across Circle's transfer API
   *     (`"6.62607015"`, `".01"`), this is DECIMAL format, NOT base units —
   *     unlike abiParameters, which uses raw base units. Conflating the two
   *     (sending "1000000" meaning 1 USDC in base units) tells Circle to
   *     send 1,000,000 USDC decimal — this was the actual cause of the first
   *     ESTIMATION_ERROR seen on this wrap step; see amountDecimal below.
   *  2. Arc's native gas asset IS USDC itself (Circle's own blog: "Arc ...
   *     use[s] stablecoins as the native gas token, allowing gas fees to be
   *     directly paid in USDC"). That's what makes "send native value" and
   *     "send USDC" the same operation here — on most chains this method
   *     would be wrapping ETH/MATIC/etc., not a stablecoin.
   *  3. `deposit()` itself takes NO abiParameters — confirmed via arcscan's
   *     Write Contract tab showing no input field for it (WETH9 pattern);
   *     the amount comes entirely from the `amount` field above.
   *
   * Deliberately narrow: only wraps, only via `deposit()`, only for the
   * exact amount this hop needs. Does not attempt to unwrap leftover WUSDC
   * back to native USDC after a swap — if that's needed later, it's a
   * separate, explicit method (withdraw(uint256 wad) per the same ABI),
   * not something this method should do implicitly.
   */
  private async wrapNativeToWrapped(params: {
    walletId: string;
    wrappedContractAddress: string;
    amountDecimal: string;
    idempotencyKeyBase: string;
    hopIndex: number;
    hop: SwapHop;
  }): Promise<{ wrapTxId: string; txHash?: string }> {
    const { walletId, wrappedContractAddress, amountDecimal, idempotencyKeyBase, hopIndex, hop } = params;

    // IMPORTANT: Circle's `amount`/`amounts` fields are consistently DECIMAL
    // format across the API (e.g. transfer's `amounts: ["6.62607015"]`,
    // `[".01"]`) — NOT base units. This is a different convention than
    // `abiParameters`, which DOES use raw base units (e.g. burn(uint256)'s
    // abiParameters: ["100"]). `amountDecimal` is passed in directly by the
    // caller as the original human-readable swap amount (e.g. "1" for 1
    // USDC) — NOT derived from amountInBaseUnits here, because that value is
    // now scaled using the POOL COIN's real decimals (18 for WUSDC), and
    // running it back through native USDC's 6 decimals would silently be off
    // by a factor of 10^12 in the wrong direction.

    const wrapIdempotencyKey = randomUUID();
    console.log(
      `[AgentExecutor] Hop ${hopIndex}: wrap ${hop.from} -> WUSDC via deposit() | ` +
        `contract=${wrappedContractAddress} | amount(decimal)=${amountDecimal} | ` +
        `correlates to ${idempotencyKeyBase} | idempotencyKey=${wrapIdempotencyKey}`,
    );

    let wrapResponse: any;
    try {
      wrapResponse = await (this.client as any).createContractExecutionTransaction({
        walletId,
        contractAddress: wrappedContractAddress,
        abiFunctionSignature: WRAP_CONTRACT_ABI_FUNCTION_SIGNATURE,
        abiParameters: [],
        // Decimal format — see note above. This is the one field in this
        // whole call that does NOT follow abiParameters' base-units rule.
        amount: amountDecimal,
        idempotencyKey: wrapIdempotencyKey,
        fee: { type: 'level', config: { feeLevel: 'MEDIUM' } },
      });
    } catch (sdkErr) {
      this.logSdkError(`Hop ${hopIndex} wrap (deposit()) call`, sdkErr);
      throw new AgentExecutorError(
        `Failed to wrap ${hop.from} into WUSDC via deposit() on ${wrappedContractAddress}: ${(sdkErr as Error).message}`,
        'WRAP_DEPOSIT_ERROR',
        { hop: hop.pool.label, wrappedContractAddress, amountDecimal },
      );
    }

    const wrapTxData = wrapResponse.data?.transaction ?? wrapResponse.data;
    const wrapTxId: string = wrapTxData?.id ?? wrapTxData?.transactionId;
    if (!wrapTxId) {
      throw new AgentExecutorError(
        'Circle response missing wrap (deposit) transaction ID',
        'MISSING_TX_ID',
        { rawResponse: wrapTxData },
      );
    }

    const finalStatus = await this.pollTransactionUntilTerminal(wrapTxId);

    console.log(
      `[AgentExecutor] Hop ${hopIndex}: wrap complete | ${amountDecimal} ${hop.from} -> WUSDC | ` +
        `wrapTxId=${wrapTxId}`,
    );

    return { wrapTxId, txHash: finalStatus.txHash };
  }

  /**
   * Counterpart to wrapNativeToWrapped() above: converts `amountBaseUnits`
   * of a wrapped token (e.g. WUSDC) back into the wallet's native asset by
   * calling `withdraw(uint256 wad)` on the wrapped-token contract — the
   * standard WETH9 unwrap pattern.
   *
   * `amountBaseUnits` must be the wrapped token's OWN base units (18 for
   * WUSDC), matching what `withdraw()` expects — see the caution above
   * WUSDC_UNWRAP_ABI_FUNCTION_SIGNATURE about the still-unconfirmed
   * assumption in how Arc interprets the native value this returns.
   *
   * Deliberately mirrors wrapNativeToWrapped()'s structure (idempotency key
   * generation, `fee.config.feeLevel` shape, poll-to-terminal) so both sides
   * of the wrap/unwrap pair behave identically from Circle's perspective.
   */
  private async unwrapWrappedToNative(params: {
    walletId: string;
    wrappedContractAddress: string;
    amountBaseUnits: bigint;
    idempotencyKeyBase: string;
    hopIndex: number;
    hop: SwapHop;
  }): Promise<{ unwrapTxId: string; txHash?: string }> {
    const { walletId, wrappedContractAddress, amountBaseUnits, idempotencyKeyBase, hopIndex, hop } = params;

    const unwrapIdempotencyKey = randomUUID();
    console.log(
      `[AgentExecutor] Hop ${hopIndex}: unwrap WUSDC -> native ${hop.to} via withdraw() | ` +
        `contract=${wrappedContractAddress} | amount(base units)=${amountBaseUnits.toString()} | ` +
        `correlates to ${idempotencyKeyBase} | idempotencyKey=${unwrapIdempotencyKey}`,
    );

    let unwrapResponse: any;
    try {
      unwrapResponse = await (this.client as any).createContractExecutionTransaction({
        walletId,
        contractAddress: wrappedContractAddress,
        abiFunctionSignature: WUSDC_UNWRAP_ABI_FUNCTION_SIGNATURE,
        // Unlike deposit()'s `amount` field, withdraw()'s `wad` is a normal
        // abiParameters entry — there's no native-value transfer INTO this
        // call (the native value only comes OUT, as the token contract's
        // own internal logic) — so this follows abiParameters' base-units
        // convention, not the decimal-string convention wrapNativeToWrapped()
        // uses for `amount` above.
        abiParameters: [amountBaseUnits.toString()],
        idempotencyKey: unwrapIdempotencyKey,
        fee: { type: 'level', config: { feeLevel: 'MEDIUM' } },
      });
    } catch (sdkErr) {
      this.logSdkError(`Hop ${hopIndex} unwrap (withdraw()) call`, sdkErr);
      throw new AgentExecutorError(
        `Failed to unwrap WUSDC into native ${hop.to} via withdraw() on ${wrappedContractAddress}: ${(sdkErr as Error).message}`,
        'UNWRAP_WITHDRAW_ERROR',
        { hop: hop.pool.label, wrappedContractAddress, amountBaseUnits: amountBaseUnits.toString() },
      );
    }

    const unwrapTxData = unwrapResponse.data?.transaction ?? unwrapResponse.data;
    const unwrapTxId: string = unwrapTxData?.id ?? unwrapTxData?.transactionId;
    if (!unwrapTxId) {
      throw new AgentExecutorError(
        'Circle response missing unwrap (withdraw) transaction ID',
        'MISSING_TX_ID',
        { rawResponse: unwrapTxData },
      );
    }

    const finalStatus = await this.pollTransactionUntilTerminal(unwrapTxId);

    console.log(
      `[AgentExecutor] Hop ${hopIndex}: unwrap complete | ${amountBaseUnits.toString()} WUSDC (base units) -> ` +
        `native ${hop.to} | unwrapTxId=${unwrapTxId}`,
    );

    return { unwrapTxId, txHash: finalStatus.txHash };
  }

  /**
   * Resolves a Circle `walletId` to its real on-chain blockchain address,
   * cached per walletId for the life of this process. Reuses the same
   * `client.getWallet()` call already used by getWalletBalances() above —
   * that response's `data.wallet.address` field is the chain address.
   * Needed specifically for the post-swap unwrap step's balanceOf() read,
   * which (unlike Circle's own transaction endpoints) is a raw RPC call and
   * has no notion of a Circle walletId.
   */
  /**
   * Public wrapper around resolveWalletAddress() — needed by telegram-bot.ts's
   * /balance command to render the agent's on-chain address (tap-to-copy +
   * "View on Arcscan" link) without duplicating the getWallet() call or its
   * caching. Same cached value resolveWalletAddress() itself uses internally
   * for the post-swap unwrap balanceOf() read, so the address shown to the
   * user is guaranteed to be the exact same one the executor signs from.
   */
  async getWalletAddress(walletId: string): Promise<string> {
    return this.resolveWalletAddress(walletId);
  }

  private async resolveWalletAddress(walletId: string): Promise<string> {
    const cached = this.walletAddressCache.get(walletId);
    if (cached !== undefined) return cached;

    try {
      const response = await this.client.getWallet({ id: walletId });
      const address: string | undefined = (response.data?.wallet as any)?.address;
      if (!address) {
        throw new AgentExecutorError(
          `Circle getWallet(${walletId}) response missing an address field`,
          'WALLET_ADDRESS_MISSING',
          { walletId, rawResponse: response.data },
        );
      }
      this.walletAddressCache.set(walletId, address);
      return address;
    } catch (err) {
      if (err instanceof AgentExecutorError) throw err;
      throw new AgentExecutorError(
        `Failed to resolve on-chain address for walletId ${walletId}: ${(err as Error).message}`,
        'WALLET_ADDRESS_RESOLVE_ERROR',
        { walletId },
      );
    }
  }

  /**
   * Reads decimals() live off a token contract, cached per address for the
   * life of this process. Never assume a symbol's "canonical" decimals
   * (from tokens-arc.ts's TOKEN_INFO) apply to whatever address a pool
   * actually holds for that leg — Pool A's WUSDC vs. native USDC's 6 vs. 18
   * is exactly the bug this replaces.
   */
  private async getErc20Decimals(tokenAddress: string): Promise<number> {
    const key = tokenAddress.toLowerCase();
    const cached = this.erc20DecimalsCache.get(key);
    if (cached !== undefined) return cached;

    try {
      const provider = this.getReadOnlyProvider();
      const token = new Contract(tokenAddress, ERC20_DECIMALS_ABI, provider);
      const decimals: bigint | number = await token.decimals();
      const decimalsNum = Number(decimals);
      this.erc20DecimalsCache.set(key, decimalsNum);
      return decimalsNum;
    } catch (err) {
      this.logSdkError(`getErc20Decimals() on ${tokenAddress}`, err);
      throw new AgentExecutorError(
        `Failed to read decimals() from ${tokenAddress}: ${(err as Error).message}`,
        'DECIMALS_READ_ERROR',
        { tokenAddress },
      );
    }
  }

  /**
   * Reads balanceOf(ownerAddress) live off a token contract. Deliberately
   * uncached (unlike getErc20Decimals, which is a constant fact per
   * address) — a balance changes with every transaction, so the whole
   * point of calling this is to get the current, not a stale, value.
   */
  private async getErc20Balance(tokenAddress: string, ownerAddress: string): Promise<bigint> {
    try {
      const provider = this.getReadOnlyProvider();
      const token = new Contract(tokenAddress, ERC20_BALANCE_ABI, provider);
      const balance: bigint = await token.balanceOf(ownerAddress);
      return balance;
    } catch (err) {
      this.logSdkError(`getErc20Balance() on ${tokenAddress} for ${ownerAddress}`, err);
      throw new AgentExecutorError(
        `Failed to read balanceOf(${ownerAddress}) from ${tokenAddress}: ${(err as Error).message}`,
        'BALANCE_READ_ERROR',
        { tokenAddress, ownerAddress },
      );
    }
  }

  /**
   * Reads `coins(i)` / `coins(j)` directly off the pool and checks them
   * against the addresses tokens-arc.ts expects for `hop.from` / `hop.to`.
   *
   * Why this exists: a live INSUFFICIENT_TOKEN revert on Pool A led to
   * inspecting get_balances() — its raw values didn't reconcile with
   * tokens-arc.ts's hardcoded USDC/EURC addresses under any plausible
   * decimal conversion, and arcscan showed Pool A actually holding a
   * "Wrapped USDC" (WUSDC) balance rather than native USDC. The working
   * theory is that Pool A's token 0 isn't the native USDC contract
   * tokens-arc.ts assumes — meaning approve() was granting allowance on the
   * wrong contract entirely, and exchange()'s transferFrom against the
   * pool's real token 0 had no allowance to draw from.
   *
   * This function turns that theory into a hard, self-verifying check
   * instead of another guess: it asks the pool directly, on every hop,
   * before any write action. It intentionally does NOT auto-adopt whatever
   * address the pool reports — a mismatch throws and refuses the trade, the
   * same "no automated trust of an unverified address" posture the
   * TODO_VERIFY guardrail already enforces elsewhere in this file. If this
   * fires, tokens-arc.ts needs a human to look at the pool's actual coins()
   * addresses and decide what's really going on (wrong address in config?
   * pool genuinely wraps the token? wrong pool entirely?) — not a silent
   * code-level substitution.
   */
  private async resolveAndVerifyPoolCoins(
    hop: SwapHop,
  ): Promise<{ fromAddress: string; toAddress: string; fromDecimals: number; toDecimals: number }> {
    // Same guardrail getOnChainDy() already enforces, applied here too — this
    // was the actual gap that let a real swap request reach RPC with Pool
    // B's still-unconfirmed 'TODO_VERIFY_POOL_B_ADDRESS_NOT_CONFIRMED'
    // placeholder. Without this check, `new Contract(hop.pool.address, ...)`
    // below hands ethers a non-hex string; ethers v6 then assumes it MIGHT
    // be an ENS name and calls provider.resolveName() to find out, which
    // this custom Arc Testnet JsonRpcProvider doesn't support — producing a
    // confusing "network does not support ENS" error three call-frames away
    // from the real problem instead of a clear, actionable one here.
    if (hop.pool.address.startsWith('TODO_VERIFY')) {
      throw new AgentExecutorError(
        `${hop.pool.label} has an unverified placeholder address — refusing to read ` +
          `coins() against it. Confirm the real address in tokens-arc.ts (via Arcscan, ` +
          `not a chat message) before trading this pair. Also note: per the 2026-07-03 ` +
          `Arcscan trace investigation, this specific pair (USDC<->cirBTC) may not even ` +
          `be a Curve pool — it appeared to route through UniversalRouter + a ` +
          `SynthraV3Pool instead, which this Curve-shaped coins()/exchange() call cannot ` +
          `correctly execute regardless of address. See the draft ` +
          `executeV3SwapExactIn() path, which is not yet wired into getSwapRoute()'s ` +
          `hop dispatch.`,
        'UNVERIFIED_POOL_ADDRESS',
        { pool: hop.pool.label, pair: `${hop.from}-${hop.to}`, address: hop.pool.address },
      );
    }

    const provider = this.getReadOnlyProvider();
    const pool = new Contract(hop.pool.address, CURVE_POOL_READ_ABI, provider);

    let onChainFromAddress: string;
    let onChainToAddress: string;
    try {
      [onChainFromAddress, onChainToAddress] = await Promise.all([
        pool.coins(hop.i),
        pool.coins(hop.j),
      ]);
    } catch (err) {
      this.logSdkError(`resolveAndVerifyPoolCoins() coins() call on ${hop.pool.label}`, err);
      throw new AgentExecutorError(
        `Failed to read coins(${hop.i})/coins(${hop.j}) from ${hop.pool.label}: ${(err as Error).message}`,
        'POOL_COINS_READ_ERROR',
        { pool: hop.pool.label, poolAddress: hop.pool.address, i: hop.i, j: hop.j },
      );
    }

    // Use getPoolUnderlyingAddress (not getArcTokenContractAddress directly)
    // so a pool that legitimately holds a wrapped representation of a symbol
    // (e.g. Pool A holds WUSDC for its "USDC" leg) is verified against the
    // CORRECT expected address, not the native token's address. This is the
    // config-driven fix for the WUSDC discovery — see tokens-arc.ts's
    // underlyingOverride on Pool A for the full trail.
    const expectedFromAddress = getPoolUnderlyingAddress(hop.pool, hop.from);
    const expectedToAddress = getPoolUnderlyingAddress(hop.pool, hop.to);

    const fromMatches = onChainFromAddress.toLowerCase() === expectedFromAddress.toLowerCase();
    const toMatches = onChainToAddress.toLowerCase() === expectedToAddress.toLowerCase();

    console.log(
      `[AgentExecutor] resolveAndVerifyPoolCoins | ${hop.pool.label} | ` +
        `coins(${hop.i})=${onChainFromAddress} (expected ${hop.from}=${expectedFromAddress}, ${fromMatches ? 'MATCH' : 'MISMATCH'}) | ` +
        `coins(${hop.j})=${onChainToAddress} (expected ${hop.to}=${expectedToAddress}, ${toMatches ? 'MATCH' : 'MISMATCH'})`,
    );

    if (!fromMatches || !toMatches) {
      throw new AgentExecutorError(
        `${hop.pool.label} token address mismatch between the pool's actual coins() and ` +
          `tokens-arc.ts's config — refusing to trade. This means either tokens-arc.ts has a ` +
          `stale/wrong address for ${hop.from} or ${hop.to}, or this pool trades a wrapped/ ` +
          `different asset than assumed (e.g. WUSDC instead of native USDC). A human needs to ` +
          `confirm the correct address against Circle's own token/pool registry and update ` +
          `tokens-arc.ts — do not patch this by having the code silently adopt whichever address ` +
          `the pool happens to report.`,
        'POOL_TOKEN_ADDRESS_MISMATCH',
        {
          pool: hop.pool.label,
          poolAddress: hop.pool.address,
          i: hop.i,
          j: hop.j,
          onChainFromAddress,
          onChainToAddress,
          expectedFromAddress,
          expectedToAddress,
          fromMatches,
          toMatches,
        },
      );
    }

    // Real decimals for each leg, read directly off the on-chain address —
    // NOT derived from TOKEN_INFO[symbol]. This is what actually fixes the
    // dust/zero-quote bug: Pool A's "USDC" leg is WUSDC (18 decimals), not
    // native USDC (6), and only a live read can be trusted for that.
    const [fromDecimals, toDecimals] = await Promise.all([
      this.getErc20Decimals(onChainFromAddress),
      this.getErc20Decimals(onChainToAddress),
    ]);

    console.log(
      `[AgentExecutor] resolveAndVerifyPoolCoins | ${hop.pool.label} | ` +
        `${hop.from} decimals()=${fromDecimals} | ${hop.to} decimals()=${toDecimals}`,
    );

    return { fromAddress: onChainFromAddress, toAddress: onChainToAddress, fromDecimals, toDecimals };
  }

  /**
   * Execute a single hop: approve() the pool to spend `amountInBaseUnits` of
   * `hop.from`, wait for confirmation, then call `exchange(i, j, dx, min_dy)`
   * on the pool and wait for confirmation.
   *
   * Refuses to run against any pool address still marked TODO_VERIFY in
   * tokens-arc.ts — see the comment block on CURVE_POOLS for why.
   */
  private async executeApproveAndExchange(params: {
    walletId: string;
    hop: SwapHop;
    resolvedCoins: { fromAddress: string; toAddress: string; fromDecimals: number; toDecimals: number };
    amountDecimal: string;
    amountInBaseUnits: string;
    minOutBaseUnits: string;
    idempotencyKeyBase: string;
    hopIndex: number;
    totalHops: number;
    onExchangeSubmitted?: OnExchangeSubmitted;
  }): Promise<{
    approveTxId: string;
    exchangeTxId: string;
    txHash?: string;
    realizedOutputAmount?: number;
    /** Real gas cost of the exchange() tx specifically (matches circle_tx_id stored in automated_swaps for this hop) — from Circle's transaction record, not an estimate. */
    gasUsed?: number;
    /** Set only when this hop's output leg needed unwrapping (e.g. WUSDC -> native USDC). */
    unwrapTxId?: string;
    unwrapTxHash?: string;
  }> {
    const {
      walletId,
      hop,
      resolvedCoins,
      amountDecimal,
      amountInBaseUnits,
      minOutBaseUnits,
      idempotencyKeyBase,
      hopIndex,
      totalHops,
      onExchangeSubmitted,
    } = params;

    if (hop.pool.address.startsWith('TODO_VERIFY')) {
      throw new AgentExecutorError(
        `${hop.pool.label} has an unverified placeholder address — refusing to submit a ` +
          `real transaction against it. Confirm the address in tokens-arc.ts (against Circle's ` +
          `own pool registry, not a copied value) before running live swaps for this pair.`,
        'UNVERIFIED_POOL_ADDRESS',
        { pool: hop.pool.label, pair: `${hop.from}-${hop.to}` },
      );
    }

    // resolvedCoins was already fetched + verified once in the outer loop
    // (executeSwapViaCircle), before the quote was even taken — reused here
    // rather than re-fetched, so the quote and the trade can never silently
    // disagree about which addresses/decimals apply to this hop.
    const fromTokenAddress = resolvedCoins.fromAddress;
    const poolAddress = hop.pool.address;

    // ── Unwrap setup (conditional): if this hop's OUTPUT leg is a wrapped
    // representation (e.g. Pool A pays out WUSDC for a nominal "USDC" leg),
    // snapshot the wallet's WUSDC balance now, BEFORE exchange() runs, so the
    // exact amount minted by this swap can be computed as a balance delta
    // after exchange() confirms — see the unwrap step after Step 2 below.
    // Reuses poolLegRequiresWrap() (already used for the input-side wrap in
    // Step 0) since the same "this leg is really WUSDC" fact applies
    // symmetrically to either side of a hop.
    const needsUnwrap = poolLegRequiresWrap(hop.pool, hop.to);
    let preExchangeWrappedBalance: bigint | undefined;
    let walletAddressForUnwrap: string | undefined;
    if (needsUnwrap) {
      walletAddressForUnwrap = await this.resolveWalletAddress(walletId);
      preExchangeWrappedBalance = await this.getErc20Balance(
        resolvedCoins.toAddress,
        walletAddressForUnwrap,
      );
      console.log(
        `[AgentExecutor] Hop ${hopIndex}: pre-exchange WUSDC balance snapshot | ` +
          `wallet=${walletAddressForUnwrap} | balance=${preExchangeWrappedBalance.toString()}`,
      );
    }

    // ── Step 0 (conditional): wrap native token -> pool's expected wrapped
    // representation ──────────────────────────────────────────────────────
    // Only runs when tokens-arc.ts declares this leg needs it (currently:
    // Pool A's USDC leg -> WUSDC). `fromTokenAddress` above is already
    // resolvedCoins.fromAddress, i.e. whatever coins(i) actually returned —
    // for a wrap leg that's the WUSDC address itself, so approve()/exchange()
    // below need no further changes once this step has minted enough WUSDC
    // into the wallet to cover amountInBaseUnits.
    if (poolLegRequiresWrap(hop.pool, hop.from)) {
      await this.wrapNativeToWrapped({
        walletId,
        wrappedContractAddress: fromTokenAddress,
        amountDecimal,
        idempotencyKeyBase,
        hopIndex,
        hop,
      });
    }

    // ── Step 1: approve(pool, amount) ──────────────────────────────────────
    // MUST be a real UUID v4 — Circle's contract-execution endpoint rejects
    // any non-UUID idempotencyKey with a generic, unhelpful "API parameter
    // invalid" 400. `idempotencyKeyBase` (the human-readable, Telegram-
    // correlated key) stays in our own logs for traceability — it just
    // can't be part of the value Circle itself receives.
    const approveIdempotencyKey = randomUUID();
    console.log(
      `[AgentExecutor] Hop ${hopIndex}: approve ${hop.from} for ${hop.pool.label} | ` +
        `amount=${amountInBaseUnits} | correlates to ${idempotencyKeyBase} | ` +
        `idempotencyKey=${approveIdempotencyKey}`,
    );

    let approveResponse: any;
    try {
      approveResponse = await (this.client as any).createContractExecutionTransaction({
        walletId,
        contractAddress: fromTokenAddress,
        abiFunctionSignature: 'approve(address,uint256)',
        abiParameters: [poolAddress, amountInBaseUnits],
        idempotencyKey: approveIdempotencyKey,
        // NOTE: @circle-fin/developer-controlled-wallets does NOT take a flat
        // `feeLevel` field — it expects the nested `fee.config.feeLevel` shape
        // shown in Circle's own SDK examples. Passing `feeLevel` at the top
        // level leaves `fee` undefined, and the SDK's internal request builder
        // then throws "Cannot read properties of undefined (reading 'config')"
        // while trying to read fee.config. `blockchain` is also dropped here —
        // it's implied by walletId and isn't part of this method's signature.
        fee: { type: 'level', config: { feeLevel: 'MEDIUM' } },
      });
    } catch (sdkErr) {
      this.logSdkError(`Hop ${hopIndex} approve() call`, sdkErr);
      throw sdkErr;
    }

    const approveTxData = approveResponse.data?.transaction ?? approveResponse.data;
    const approveTxId: string = approveTxData?.id ?? approveTxData?.transactionId;
    if (!approveTxId) {
      throw new AgentExecutorError(
        'Circle response missing approve transaction ID',
        'MISSING_TX_ID',
        { rawResponse: approveTxData },
      );
    }

    await this.pollTransactionUntilTerminal(approveTxId);

    // ── Step 2: exchange(i, j, dx, min_dy) ─────────────────────────────────
    const exchangeIdempotencyKey = randomUUID();
    console.log(
      `[AgentExecutor] Hop ${hopIndex}: exchange i=${hop.i} j=${hop.j} on ${hop.pool.label} | ` +
        `dx=${amountInBaseUnits} min_dy=${minOutBaseUnits} | correlates to ${idempotencyKeyBase} | ` +
        `idempotencyKey=${exchangeIdempotencyKey}`,
    );

    let exchangeResponse: any;
    try {
      exchangeResponse = await (this.client as any).createContractExecutionTransaction({
        walletId,
        contractAddress: poolAddress,
        abiFunctionSignature: 'exchange(int128,int128,uint256,uint256)',
        abiParameters: [hop.i, hop.j, amountInBaseUnits, minOutBaseUnits],
        // Same UUID-v4 requirement as approve() above.
        idempotencyKey: exchangeIdempotencyKey,
        // Same fee-shape fix as approve() above.
        fee: { type: 'level', config: { feeLevel: 'MEDIUM' } },
      });
    } catch (sdkErr) {
      this.logSdkError(`Hop ${hopIndex} exchange() call`, sdkErr);
      throw sdkErr;
    }

    const exchangeTxData = exchangeResponse.data?.transaction ?? exchangeResponse.data;
    const exchangeTxId: string = exchangeTxData?.id ?? exchangeTxData?.transactionId;
    if (!exchangeTxId) {
      throw new AgentExecutorError(
        'Circle response missing exchange transaction ID',
        'MISSING_TX_ID',
        { rawResponse: exchangeTxData },
      );
    }

    if (onExchangeSubmitted) {
      try {
        await onExchangeSubmitted({
          idempotencyKey: idempotencyKeyBase,
          hopIndex,
          totalHops,
          from: hop.from,
          to: hop.to,
          poolLabel: hop.pool.label,
          poolAddress,
          exchangeTxId,
          amountInBaseUnits,
          minOutBaseUnits,
          walletId,
        });
      } catch (hookErr) {
        // The exchange() call above already broadcast on-chain — it cannot
        // be un-submitted. A DB failure here must never throw back through
        // the swap; log loudly so a reconciliation job (getTransactionStatus
        // by circleTxId) can catch the orphan.
        console.error(
          `[AgentExecutor] onExchangeSubmitted hook failed for hop ${hopIndex} ` +
            `(exchangeTxId=${exchangeTxId}) — continuing to poll anyway`,
          hookErr,
        );
      }
    }

    const finalStatus = await this.pollTransactionUntilTerminal(exchangeTxId);

    // ── Step 3 (conditional): unwrap WUSDC -> native USDC ──────────────────
    // Runs only when the OUTPUT leg needed the wrapped representation
    // (needsUnwrap / preExchangeWrappedBalance were set up before Step 0
    // above). Measures the EXACT amount this exchange() call minted by
    // diffing the wallet's WUSDC balance now against the pre-exchange
    // snapshot, rather than trusting finalStatus.outputAmount (which may be
    // absent, and which — being derived from a transfer-log parse — is a
    // less direct source of truth than asking the token contract itself).
    let unwrapTxId: string | undefined;
    let unwrapTxHash: string | undefined;
    if (needsUnwrap && preExchangeWrappedBalance !== undefined && walletAddressForUnwrap) {
      const postExchangeWrappedBalance = await this.getErc20Balance(
        resolvedCoins.toAddress,
        walletAddressForUnwrap,
      );
      const wrappedDelta = postExchangeWrappedBalance - preExchangeWrappedBalance;

      console.log(
        `[AgentExecutor] Hop ${hopIndex}: post-exchange WUSDC balance snapshot | ` +
          `wallet=${walletAddressForUnwrap} | balance=${postExchangeWrappedBalance.toString()} | ` +
          `delta=${wrappedDelta.toString()}`,
      );

      if (wrappedDelta > 0n) {
        const unwrapResult = await this.unwrapWrappedToNative({
          walletId,
          wrappedContractAddress: resolvedCoins.toAddress,
          amountBaseUnits: wrappedDelta,
          idempotencyKeyBase,
          hopIndex,
          hop,
        });
        unwrapTxId = unwrapResult.unwrapTxId;
        unwrapTxHash = unwrapResult.txHash;
      } else {
        // A zero/negative delta means exchange() didn't actually mint any
        // WUSDC into this wallet during the window we measured — surface
        // this loudly rather than silently skipping, since it means either
        // the trade produced no output (already guarded against by the
        // ZERO_QUOTE_REFUSED check upstream) or something concurrent
        // touched this wallet's WUSDC balance mid-swap.
        console.error(
          `[AgentExecutor] Hop ${hopIndex}: WUSDC balance delta was ${wrappedDelta.toString()} ` +
            `(non-positive) after exchange() confirmed — skipping unwrap. This wallet's WUSDC ` +
            `may need manual review.`,
        );
      }
    }

    return {
      approveTxId,
      exchangeTxId,
      txHash: finalStatus.txHash,
      realizedOutputAmount:
        finalStatus.outputAmount !== undefined
          ? Number(formatUnits(BigInt(finalStatus.outputAmount), resolvedCoins.toDecimals))
          : undefined,
      // Real gas from Circle's own record of the exchange() tx — NOT the
      // approve() tx's gas, and NOT the unwrap tx's gas (those are separate
      // on-chain transactions with their own cost; conflating them under
      // one number would misattribute cost to the wrong circle_tx_id, since
      // only exchangeTxId is what gets stored as automated_swaps.circle_tx_id).
      gasUsed: finalStatus.gasUsed,
      unwrapTxId,
      unwrapTxHash,
    };
  }

  // ── Uniswap-V3-style execution branch (UniversalRouter / SynthraV3Pool) ──
  //
  // DRAFT — 2026-07-03. This is an outline, not a wired-in production path.
  //
  // Context: an Arcscan trace of a real USDC->cirBTC swap (10 USDC ->
  // 0.000011 cirBTC) showed the tx interacting with a contract labeled
  // "UniversalRouter" (verified checkmark), raw input starting with
  // MethodID 0x3593564c. That selector is confirmed (cross-checked against
  // Uniswap's own Commands.sol/Dispatcher.sol source and multiple
  // independent SDK bindings) to be the canonical Uniswap Universal
  // Router entrypoint: `execute(bytes commands, bytes[] inputs, uint256
  // deadline)`. So whatever "SynthraV3Pool" is, the router in front of it
  // speaks the SAME command-encoding interface as stock Uniswap
  // Universal Router — this is NOT the Curve `exchange(i,j,dx,min_dy)`
  // interface CURVE_POOLS/executeApproveAndExchange() above assumes, and
  // plugging a V3 pool address into that Curve path would call the wrong
  // ABI entirely.
  //
  // STILL UNCONFIRMED (do not flip this on for real funds until filled in
  // with values read directly off Arcscan / Circle Console, not guessed):
  //   - UNIVERSAL_ROUTER_ADDRESS: the Arcscan trace only showed a
  //     truncated address (0xf956...E097 is the FROM/wallet address, not
  //     the router). Need the router's own full address.
  //   - Whether Permit2 is deployed on Arc at the standard canonical
  //     address (0x000000000022D473030F116dDEE9F6B43aC78BA3 on most EVM
  //     chains) — Arc being a newer/custom chain, this is NOT safe to
  //     assume without an Arcscan lookup.
  //   - The real V3 fee tier (500/3000/10000) for the USDC<->cirBTC pool —
  //     required as the middle 3 bytes of the packed `path` below.
  //   - Whether "SynthraV3Pool" has deployed the standard PERMIT2_PERMIT
  //     flow or expects a plain ERC20 approve() straight to the router
  //     (`payerIsUser: false` after a direct transfer, or a Permit2
  //     `approve()` call without a signature — both are valid Universal
  //     Router integration patterns; the trace alone doesn't tell us which
  //     this deployment uses).
  //
  // The guardrail below refuses to execute until UNIVERSAL_ROUTER_ADDRESS
  // is filled in — same pattern as CURVE_POOLS' TODO_VERIFY check.

  /** V3_SWAP_EXACT_IN command byte — confirmed via Uniswap/universal-router's Commands.sol (uint256 constant V3_SWAP_EXACT_IN = 0x00). */
  private static readonly CMD_V3_SWAP_EXACT_IN = 0x00;

  /**
   * CONFIRMED 2026-07-03 — user-supplied directly, cross-checked against
   * the reference tx's own Logs tab: this exact address is the `spender`
   * in the Permit2 `Permit(...)` event, and is `sender`==`recipient` on
   * both intermediate `Swap` events (hop 1->2, hop 2->3) — i.e. it's the
   * contract actually holding funds mid-route between hops, which is
   * exactly what UniversalRouter does. No longer a placeholder.
   */
  private static readonly UNIVERSAL_ROUTER_ADDRESS: string = '0xbf4479C07Dc6fdc6dAa764A0ccA06969e894275F';

  /**
   * Canonical Permit2 address on most EVM chains. FIXED 2026-07-04: this
   * constant was truncated to 39 hex chars (missing the trailing '3'),
   * making it an invalid 20-byte address — cross-checked against
   * Etherscan/Polygonscan/BscScan/Uniscan, which all agree on the full
   * 40-hex-char address below. TODO_VERIFY this is actually deployed at
   * this exact address on Arc (a newer/custom chain) before relying on it
   * for a real-funds trade — the CREATE2 canonical address is only
   * guaranteed to match on chains where Uniswap's team has actually run
   * the deterministic deployment.
   */
  private static readonly PERMIT2_ADDRESS_ASSUMED = '0x000000000022D473030F116dDEE9F6B43aC78BA3';

  /**
   * Packs a V3 swap path as Uniswap expects it:
   * `token0 (20 bytes) | fee0 (3 bytes, uint24) | token1 (20 bytes) | fee1 | token2 | ...`
   * i.e. N hops need N+1 addresses and N fee tiers, each hop's `tokenOut`
   * required to equal the next hop's `tokenIn` (asserted below rather than
   * assumed, since a silently-broken chain would misroute funds). Uses
   * ethers' solidityPacked rather than manual hex concatenation so the
   * byte widths can't silently drift.
   */
  private encodeV3Path(hops: Array<{ tokenIn: string; feeTier: number; tokenOut: string }>): string {
    if (hops.length === 0) {
      throw new AgentExecutorError('encodeV3Path() called with zero hops', 'V3_PATH_EMPTY', {});
    }
    for (let i = 1; i < hops.length; i++) {
      if (hops[i - 1].tokenOut.toLowerCase() !== hops[i].tokenIn.toLowerCase()) {
        throw new AgentExecutorError(
          `encodeV3Path(): hop ${i - 1}'s tokenOut (${hops[i - 1].tokenOut}) does not match ` +
            `hop ${i}'s tokenIn (${hops[i].tokenIn}) — route is not actually chained.`,
          'V3_PATH_DISCONTINUOUS',
          { hops },
        );
      }
    }
    // Lazy import to avoid widening the top-level ethers import surface for
    // a helper only this draft branch uses.
    const { solidityPacked } = require('ethers');
    const types: string[] = ['address'];
    const values: (string | number)[] = [hops[0].tokenIn];
    for (const hop of hops) {
      types.push('uint24', 'address');
      values.push(hop.feeTier, hop.tokenOut);
    }
    return solidityPacked(types, values);
  }

  /**
   * Draft: single-hop exact-input swap through a Uniswap-Universal-Router-
   * compatible pool (e.g. SynthraV3Pool), as an alternative to
   * executeApproveAndExchange() for pools that aren't Curve-style.
   *
   * NOT wired into executeSwapViaCircle()'s hop loop yet — getSwapRoute()
   * in tokens-arc.ts still only knows about CURVE_POOLS. Wiring this in
   * requires: (1) a pool-kind discriminator so a hop can say "this one
   * goes through UniversalRouter, not Curve" (2) the UNCONFIRMED values
   * above filled in. Until then this method exists so the encoding logic
   * can be reviewed/tested in isolation (e.g. against a forked RPC) without
   * risking a live Curve-path regression.
   */
  private async executeV3SwapExactIn(params: {
    walletId: string;
    /** Resolved (address-level) hop chain — tokenOut of hop N must equal tokenIn of hop N+1. */
    hops: Array<{ tokenIn: string; feeTier: number; tokenOut: string }>;
    amountInBaseUnits: string;
    minOutBaseUnits: string;
    recipientAddress: string;
    idempotencyKeyBase: string;
    maxSlippagePercent?: number;
    /**
     * BUGFIX 2026-07-04 (v2): fired the instant `swapTxId` exists — i.e.
     * right after UniversalRouter.execute() is broadcast — and BEFORE this
     * method polls it to a terminal state below. This mirrors the Curve
     * branch's executeApproveAndExchange(), which calls its own
     * onExchangeSubmitted hook immediately after obtaining exchangeTxId and
     * only THEN polls (see ~L2025-2053). The previous V3-branch fix
     * (executeV3Hop calling onExchangeSubmitted only after THIS whole method
     * returned) called the hook only after pollTransactionUntilTerminal
     * below had already resolved — meaning the DB row this hook creates in
     * telegram-bot.ts didn't exist yet while Circle's webhook was already
     * delivering SUBMITTED/CONFIRMED events for this same swapTxId. Those
     * events found no automated_swaps row to match, got logged as [PATH B]
     * orphan, and were never redelivered — so the row inserted moments
     * later stayed stuck on its PENDING insert default forever, even though
     * the swap had already confirmed on-chain. Firing here instead closes
     * that window the same way the Curve branch already does.
     */
    onSwapTxSubmitted?: (swapTxId: string) => void | Promise<void>;
  }): Promise<{ approveTxId?: string; permit2ApproveTxId?: string; swapTxId: string; txHash?: string; gasUsed?: number }> {
    const { walletId, hops, amountInBaseUnits, minOutBaseUnits, recipientAddress, idempotencyKeyBase } = params;
    const tokenInAddress = hops[0].tokenIn;
    const tokenOutAddress = hops[hops.length - 1].tokenOut;

    if (
      AgentExecutor.UNIVERSAL_ROUTER_ADDRESS.startsWith('TODO_VERIFY') ||
      AgentExecutor.UNIVERSAL_ROUTER_ADDRESS === ''
    ) {
      throw new AgentExecutorError(
        'UniversalRouter address is not confirmed — refusing to execute a V3 swap ' +
          'against a placeholder address. Confirm the real router address on Arcscan ' +
          'and update AgentExecutor.UNIVERSAL_ROUTER_ADDRESS before retrying.',
        'V3_ROUTER_ADDRESS_UNCONFIRMED',
        { attemptedTokenIn: tokenInAddress, attemptedTokenOut: tokenOutAddress },
      );
    }

    // ── Step 1: approve tokenIn to Permit2 (standard ERC20 approve, not a
    // signature) ──────────────────────────────────────────────────────────
    const approveIdempotencyKey = randomUUID();
    console.log(
      `[AgentExecutor] V3 draft: approve ${tokenInAddress} to Permit2 | ` +
        `amount=${amountInBaseUnits} | correlates to ${idempotencyKeyBase}`,
    );
    let approveResponse: any;
    try {
      approveResponse = await (this.client as any).createContractExecutionTransaction({
        walletId,
        contractAddress: tokenInAddress,
        abiFunctionSignature: 'approve(address,uint256)',
        abiParameters: [AgentExecutor.PERMIT2_ADDRESS_ASSUMED, amountInBaseUnits],
        idempotencyKey: approveIdempotencyKey,
        fee: { type: 'level', config: { feeLevel: 'MEDIUM' } },
      });
    } catch (sdkErr) {
      this.logSdkError('V3 draft: approve() to Permit2', sdkErr);
      throw sdkErr;
    }
    const approveTxId: string =
      approveResponse.data?.transaction?.id ?? approveResponse.data?.id;
    if (!approveTxId) {
      throw new AgentExecutorError('Circle response missing Permit2-approve transaction ID', 'MISSING_TX_ID', {
        rawResponse: approveResponse.data,
      });
    }
    await this.pollTransactionUntilTerminal(approveTxId);

    // ── Step 2: Permit2.approve(token, spender, amount, expiration) — the
    // no-signature variant, so this can run headless from a server-side
    // agent wallet without an EIP-712 signing UI. `expiration` here is a
    // short window (1 hour) rather than Permit2's max, so a stale approval
    // can't be replayed by anyone long after this swap completes. ─────────
    const permit2ApproveIdempotencyKey = randomUUID();
    const expiration = Math.floor(Date.now() / 1000) + 3600;
    let permit2Response: any;
    try {
      permit2Response = await (this.client as any).createContractExecutionTransaction({
        walletId,
        contractAddress: AgentExecutor.PERMIT2_ADDRESS_ASSUMED,
        abiFunctionSignature: 'approve(address,address,uint160,uint48)',
        abiParameters: [
          tokenInAddress,
          AgentExecutor.UNIVERSAL_ROUTER_ADDRESS,
          amountInBaseUnits,
          String(expiration),
        ],
        idempotencyKey: permit2ApproveIdempotencyKey,
        fee: { type: 'level', config: { feeLevel: 'MEDIUM' } },
      });
    } catch (sdkErr) {
      this.logSdkError('V3 draft: Permit2.approve()', sdkErr);
      throw sdkErr;
    }
    const permit2ApproveTxId: string =
      permit2Response.data?.transaction?.id ?? permit2Response.data?.id;
    if (!permit2ApproveTxId) {
      throw new AgentExecutorError('Circle response missing Permit2.approve transaction ID', 'MISSING_TX_ID', {
        rawResponse: permit2Response.data,
      });
    }
    await this.pollTransactionUntilTerminal(permit2ApproveTxId);

    // ── Step 3: UniversalRouter.execute(commands, inputs, deadline) ───────
    const path = this.encodeV3Path(hops);
    const { AbiCoder } = require('ethers');
    const v3SwapInputs = AbiCoder.defaultAbiCoder().encode(
      ['address', 'uint256', 'uint256', 'bytes', 'bool'],
      [recipientAddress, amountInBaseUnits, minOutBaseUnits, path, true /* payerIsUser: pull via Permit2 */],
    );
    const commands = `0x${AgentExecutor.CMD_V3_SWAP_EXACT_IN.toString(16).padStart(2, '0')}`;
    const deadline = Math.floor(Date.now() / 1000) + 1800;

    const swapIdempotencyKey = randomUUID();
    const hopSummary = hops.map((h) => `${h.tokenIn}--fee${h.feeTier}-->${h.tokenOut}`).join(' | ');
    console.log(
      `[AgentExecutor] V3 draft: UniversalRouter.execute() | ${hops.length}-hop path: ${hopSummary} | ` +
        `dx=${amountInBaseUnits} min_dy=${minOutBaseUnits}`,
    );
    let swapResponse: any;
    try {
      swapResponse = await (this.client as any).createContractExecutionTransaction({
        walletId,
        contractAddress: AgentExecutor.UNIVERSAL_ROUTER_ADDRESS,
        abiFunctionSignature: 'execute(bytes,bytes[],uint256)',
        abiParameters: [commands, [v3SwapInputs], String(deadline)],
        idempotencyKey: swapIdempotencyKey,
        fee: { type: 'level', config: { feeLevel: 'MEDIUM' } },
      });
    } catch (sdkErr) {
      this.logSdkError('V3 draft: UniversalRouter.execute()', sdkErr);
      throw sdkErr;
    }
    const swapTxId: string = swapResponse.data?.transaction?.id ?? swapResponse.data?.id;
    if (!swapTxId) {
      throw new AgentExecutorError('Circle response missing UniversalRouter execute transaction ID', 'MISSING_TX_ID', {
        rawResponse: swapResponse.data,
      });
    }

    // Fire BEFORE polling — see onSwapTxSubmitted's doc comment above for
    // why this ordering (not "after this method returns") is what actually
    // fixes the stuck-Pending bug for V3 hops.
    if (params.onSwapTxSubmitted) {
      try {
        await params.onSwapTxSubmitted(swapTxId);
      } catch (hookErr) {
        console.error(
          `[AgentExecutor] onSwapTxSubmitted hook failed (swapTxId=${swapTxId}) — continuing to poll anyway`,
          hookErr,
        );
      }
    }

    // couldBeSlippage: true → classifyOnChainFailure() applies the slippage
    // mapping for ESTIMATION_ERROR-style codes instead of a generic
    // HOP_TX_FAILED. This is correct specifically for UniversalRouter.execute()
    // because min_dy = spotQuote * (1 - maxSlippagePercent) was set above; if
    // price moves past that between quote-time and execute-time, the router
    // reverts with "Too little received" / an ESTIMATION_ERROR-classified
    // failure. Unlike the approve()/Permit2.approve() polls above (which have
    // no min_dy and therefore can't fail on slippage), this call site can.
    const finalStatus = await this.pollTransactionUntilTerminal(swapTxId, {
      couldBeSlippage: true,
      maxSlippagePercent: params.maxSlippagePercent,
    });

    return {
      approveTxId,
      permit2ApproveTxId,
      swapTxId,
      txHash: finalStatus.txHash,
      gasUsed: finalStatus.gasUsed,
    };
  }

  /**
   * Circle SDK errors are frequently unhelpful/generic when they throw
   * ("Cannot read properties of undefined (reading 'config')" tells you
   * nothing about which config, or why). Covers the common shapes: plain
   * Error, AxiosError (response/request/config), and anything else with
   * enumerable own properties.
   */
  private logSdkError(context: string, err: unknown): void {
    const asAny = err as any;
    console.error(`[AgentExecutor] ✗ SDK error during ${context}`);
    console.error(`  name:    ${asAny?.name}`);
    console.error(`  message: ${asAny?.message}`);
    if (asAny?.stack) console.error(`  stack:\n${asAny.stack}`);
    if (asAny?.isAxiosError) {
      console.error(`  isAxiosError: true`);
      console.error(`  request present: ${Boolean(asAny.request)}`);
      console.error(`  response present: ${Boolean(asAny.response)}`);
      if (asAny.response) {
        console.error(`  response.status: ${asAny.response.status}`);
        try {
          console.error(`  response.data: ${JSON.stringify(asAny.response.data)}`);
        } catch {
          console.error(`  response.data: <unserializable>`);
        }
      }
      console.error(`  config present: ${Boolean(asAny.config)}`);
    }
    try {
      const ownProps = Object.getOwnPropertyNames(asAny ?? {}).filter(
        (k) => !['name', 'message', 'stack'].includes(k),
      );
      if (ownProps.length) {
        console.error(`  other own properties: ${ownProps.join(', ')}`);
        for (const key of ownProps) {
          try {
            console.error(`    ${key}: ${JSON.stringify(asAny[key])}`);
          } catch {
            console.error(`    ${key}: <unserializable>`);
          }
        }
      }
    } catch {
      // best-effort diagnostics only — never let logging itself throw
    }
  }

  /**
   * Maps a raw on-chain/Circle transaction failure into a semantic error
   * the bot can show the user in plain language, instead of a bare Circle
   * status code like "ESTIMATION_ERROR" or a raw Solidity revert string.
   *
   * Honesty caveat, stated explicitly rather than hidden: Circle
   * (especially on testnet) frequently does not surface the actual revert
   * reason — only its own high-level classification that the transaction
   * would fail simulation. That means this function can't always tell
   * "price moved past slippage tolerance" apart from some other on-chain
   * revert with full certainty. It only asserts SLIPPAGE_EXCEEDED outright
   * when the raw text contains a known slippage-revert signature. For the
   * generic no-detail case, it only offers slippage as the *likely* cause
   * (SLIPPAGE_LIKELY), and only when `couldBeSlippage` is true — i.e. this
   * failure happened on the actual exchange()/swap broadcast (where a
   * min_dy/slippage floor genuinely exists), not on an approve()/wrap()/
   * unwrap() step (where it doesn't, so guessing "slippage" there would be
   * actively misleading).
   */
  private static classifyOnChainFailure(
    errorReason: string | undefined,
    circleState: string | undefined,
    couldBeSlippage: boolean,
    maxSlippagePercent?: number,
  ): { code: string; userMessage: string } {
    const haystack = `${errorReason ?? ''} ${circleState ?? ''}`.toLowerCase();
    const slippagePct = maxSlippagePercent !== undefined ? `${maxSlippagePercent}%` : 'the allowed threshold';

    const SLIPPAGE_SIGNATURES = [
      'too little received', // Uniswap V3 UniversalRouter / SwapRouter revert string
      'insufficient_output_amount', // V2-style router revert string
      'exceeds slippage',
      'slippage',
      'min_dy',
      'min amount',
    ];
    if (SLIPPAGE_SIGNATURES.some((sig) => haystack.includes(sig))) {
      return {
        code: 'SLIPPAGE_EXCEEDED',
        userMessage:
          `The market price moved past your allowed slippage (${slippagePct}) while the transaction ` +
          `was being processed. The trade was blocked before it could execute at an unfavorable price — no funds were lost. Please try again.`,
      };
    }

    if (couldBeSlippage && haystack.includes('estimation_error')) {
      return {
        code: 'SLIPPAGE_LIKELY',
        userMessage:
          `The transaction was rejected during on-chain execution. The most likely cause is that the price moved ` +
          `past your allowed slippage (${slippagePct}) between the quote and the on-chain execution, though other ` +
          `causes can't be ruled out. No funds were lost. Please try again.`,
      };
    }

    return {
      code: 'HOP_TX_FAILED',
      userMessage: `The transaction failed on-chain: ${errorReason ?? circleState ?? 'unknown reason'}.`,
    };
  }

  /**
   * Poll `getTransactionStatus` until the transaction reaches a terminal
   * state (CONFIRMED or FAILED), or throw once `timeoutMs` elapses.
   */
  private async pollTransactionUntilTerminal(
    circleTxId: string,
    opts: {
      intervalMs?: number;
      timeoutMs?: number;
      /** True only for the actual exchange()/UniversalRouter.execute() broadcast — see classifyOnChainFailure() doc. */
      couldBeSlippage?: boolean;
      maxSlippagePercent?: number;
    } = {},
  ): Promise<{
    status: SwapStatus;
    txHash?: string;
    outputAmount?: number;
    /** Real on-chain gas cost, read from Circle's own transaction record — see getTransactionStatus()/parseTransactionStatusResponse(). Present once the tx is CONFIRMED; Circle does not surface this pre-confirmation. */
    gasUsed?: number;
    rawResponse: Record<string, unknown>;
  }> {
    const intervalMs = opts.intervalMs ?? 2_000;
    const timeoutMs = opts.timeoutMs ?? 120_000;
    const startedAt = Date.now();

    for (;;) {
      const result = await this.getTransactionStatus(circleTxId);

      if (result.status === 'FAILED') {
        const { code, userMessage } = AgentExecutor.classifyOnChainFailure(
          result.errorReason,
          result.circleState,
          opts.couldBeSlippage ?? false,
          opts.maxSlippagePercent,
        );
        throw new AgentExecutorError(
          `${userMessage} (circleTxId=${circleTxId}, raw=${result.errorReason ?? result.circleState})`,
          code,
          { circleTxId, rawResponse: result.rawResponse, rawErrorReason: result.errorReason, rawCircleState: result.circleState },
        );
      }

      if (result.status === 'CONFIRMED') {
        return result;
      }

      if (Date.now() - startedAt > timeoutMs) {
        throw new AgentExecutorError(
          `Timed out waiting for transaction ${circleTxId} to confirm (last state=${result.circleState})`,
          'HOP_TX_TIMEOUT',
          { circleTxId },
        );
      }

      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  /**
   * Lấy thông tin balance thật từ Circle.
   * Dùng để Keeper Bot lấy balance thật thay vì mock data.
   *
   * BUG FIX (2026-07-03): this previously called `this.client.getWallet()`
   * and read `.wallet.balances` off the response. That field never exists —
   * Circle's own developer-controlled-wallets skill guidance is explicit:
   * "NEVER use client.getWallet or client.getWallets for balances -- these
   * endpoints never return balance data." (see
   * github.com/circlefin/skills, use-developer-controlled-wallets/SKILL.md).
   * In practice this meant `(response.data.wallet as any).balances` was
   * always `undefined`, silently fell back to `?? []`, and every caller
   * (this method, the /balance command, and the Max/25/50/75% swap-wizard
   * presets) saw an empty wallet regardless of real on-chain funds — exactly
   * the "No Balance" false-positive that blocked a wallet that, per Arcscan,
   * genuinely held and spent USDC seconds later.
   *
   * The correct call is `getWalletTokenBalance({ id, includeAll: true })`,
   * which hits GET /wallets/{id}/balances and returns `data.tokenBalances[]`
   * (see developers.circle.com/api-reference/w3s/developer-controlled-wallets/list-wallet-balance).
   * `includeAll: true` is required to also see tokens Circle doesn't
   * actively "monitor" by default — cirBTC, being a custom/non-mainstream
   * asset on Arc, would otherwise risk being silently excluded the same way.
   */
  async getWalletBalances(
    walletId: string,
  ): Promise<Array<{ token: string; amount: number; usdValue?: number }>> {
    console.log(`[AgentExecutor] Fetching wallet balances | walletId=${walletId}`);

    try {
      const response = await (this.client as any).getWalletTokenBalance({
        id: walletId,
        includeAll: true,
      });

      const tokenBalances = response.data?.tokenBalances ?? [];

      if (!Array.isArray(tokenBalances)) {
        throw new AgentExecutorError(
          `Unexpected getWalletTokenBalance response shape for wallet ${walletId}`,
          'WALLET_BALANCE_PARSE_ERROR',
          { walletId, rawResponse: response.data },
        );
      }

      return tokenBalances.map((b: any) => ({
        // On Arc, native gas (isNative: true) IS USDC — not a separate
        // asset — so this still resolves to the symbol 'USDC' rather than
        // needing special-case handling for the native-token slot.
        token: b.token?.symbol || (b.token?.isNative ? 'USDC' : 'UNKNOWN'),
        amount: parseFloat(b.amount ?? '0'),
        usdValue: b.token?.usdPrice
          ? parseFloat(b.amount ?? '0') * parseFloat(b.token.usdPrice)
          : undefined,
      }));
    } catch (err) {
      if (err instanceof AgentExecutorError) throw err;
      throw new AgentExecutorError(
        `Failed to fetch wallet balances: ${(err as Error).message}`,
        'WALLET_FETCH_ERROR',
        { walletId, originalError: (err as Error).message },
      );
    }
  }

  /**
   * Lấy trạng thái mới nhất của một transaction/swap trực tiếp từ Circle.
   *
   * Dùng cho reconciliation job: khi webhook (route.ts) chưa nhận được event
   * `transactions.confirmed` (vd: do Circle Console mới chỉ subscribe
   * `transactions.outbound`), job có thể tự hỏi Circle bằng circleTxId thay
   * vì chờ webhook mãi mãi.
   *
   * API: GET /v1/w3s/transactions/{id}
   * https://developers.circle.com/w3s/reference/gettransaction
   */
  async getTransactionStatus(circleTxId: string): Promise<{
    status: SwapStatus;
    circleState: string;
    txHash?: string;
    blockHeight?: number;
    outputAmount?: number;
    gasUsed?: number;
    errorReason?: string;
    rawResponse: Record<string, unknown>;
  }> {
    console.log(`[AgentExecutor] Fetching transaction status | circleTxId=${circleTxId}`);

    try {
      const response = await (this.client as any).getTransaction({ id: circleTxId });
      const txData = response.data?.transaction ?? response.data;
      return this.parseTransactionStatusResponse(txData);
    } catch (err) {
      // Cùng convention với getSwapQuote/submitSwapTransaction: nếu SDK chưa
      // export method này, fallback sang REST trực tiếp.
      if ((err as any)?.code === 'METHOD_NOT_FOUND' || (err as any)?.status === 404) {
        return this.getTransactionStatusViaRest(circleTxId);
      }
      throw new AgentExecutorError(
        `Failed to fetch transaction status: ${(err as Error).message}`,
        'TX_STATUS_ERROR',
        { circleTxId },
      );
    }
  }

  /**
   * Fallback REST implementation cho getTransactionStatus.
   */
  private async getTransactionStatusViaRest(circleTxId: string): Promise<{
    status: SwapStatus;
    circleState: string;
    txHash?: string;
    blockHeight?: number;
    outputAmount?: number;
    gasUsed?: number;
    errorReason?: string;
    rawResponse: Record<string, unknown>;
  }> {
    const isProduction = process.env.CIRCLE_ENV === 'production';
    const baseUrl = isProduction ? 'https://api.circle.com' : 'https://api-sandbox.circle.com';
    const apiKey = requireEnv('CIRCLE_API_KEY');

    const response = await fetch(`${baseUrl}/v1/w3s/transactions/${circleTxId}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });

    if (!response.ok) {
      const errorBody = await response.text();
      throw new AgentExecutorError(
        `Circle transaction status fetch failed: HTTP ${response.status} — ${errorBody}`,
        'TX_STATUS_REST_ERROR',
        { status: response.status, body: errorBody, circleTxId },
      );
    }

    const json = await response.json();
    const txData = json.data?.transaction ?? json.data;
    return this.parseTransactionStatusResponse(txData);
  }

  /**
   * Chuẩn hoá response transaction từ Circle (SDK hoặc REST) về 1 shape chung.
   */
  private parseTransactionStatusResponse(txData: any): {
    status: SwapStatus;
    circleState: string;
    txHash?: string;
    blockHeight?: number;
    outputAmount?: number;
    gasUsed?: number;
    errorReason?: string;
    rawResponse: Record<string, unknown>;
  } {
    const rawState: string = txData?.state ?? txData?.status ?? 'UNKNOWN';
    const amounts: string[] = txData?.amounts ?? [];

    return {
      status: this.mapCircleStatusToInternal(rawState),
      circleState: rawState,
      txHash: txData?.txHash,
      blockHeight: txData?.blockHeight,
      outputAmount: amounts[0] !== undefined ? parseFloat(amounts[0]) : undefined,
      gasUsed: txData?.networkFee ? parseFloat(txData.networkFee) : undefined,
      errorReason: txData?.errorReason ?? txData?.description ?? txData?.failureReason,
      rawResponse: txData ?? {},
    };
  }

  // ── Private Methods ─────────────────────────────────────────────────────────

  /**
   * Lấy quote từ Circle Arc DEX routing engine.
   *
   * Circle Arc Testnet sử dụng AMM (Automated Market Maker) tương tự Uniswap v3.
   * API endpoint: POST /v1/w3s/developer/wallets/{id}/swap/quote
   *
   * NOTE: Nếu Circle SDK chưa export method này (vẫn còn beta), dùng REST trực tiếp.
   */
  private async getSwapQuote(params: {
    walletId: string;
    fromToken: SupportedToken;
    toToken: SupportedToken;
    fromAmount: number;
    maxSlippagePercent: number;
  }): Promise<SwapQuote> {
    const { walletId, fromToken, toToken, fromAmount, maxSlippagePercent } = params;

    const fromAmountBaseUnits = toBaseUnits(fromAmount, fromToken);
    const slippageBps = percentToBps(maxSlippagePercent);

    try {
      /**
       * Circle Developer Controlled Wallets SDK v2+:
       * this.client.createTransaction() là entry point cho mọi on-chain action.
       *
       * Để lấy quote, gọi swap estimate endpoint:
       * POST /v1/w3s/developer/wallets/{walletId}/swap/estimate
       *
       * Nếu SDK version hiện tại chưa có method riêng cho swap,
       * dùng this.client.request() hoặc fetch REST trực tiếp.
       *
       * Tham khảo: https://developers.circle.com/w3s/reference/createswapquote
       */
      const quoteResponse = await (this.client as any).createSwapQuote({
        walletId,
        inputTokenAddress: this.resolveTokenAddress(fromToken),
        outputTokenAddress: this.resolveTokenAddress(toToken),
        inputAmount: fromAmountBaseUnits,
        slippageBps,
      });

      const quoteData = quoteResponse.data;

      return {
        routeId: quoteData.routeId ?? `route_${Date.now()}`,
        outputAmount: fromBaseUnits(quoteData.outputTokenAmount ?? '0', toToken),
        outputAmountMin: fromBaseUnits(quoteData.minOutputTokenAmount ?? '0', toToken),
        priceImpactPercent: parseFloat(quoteData.priceImpact ?? '0') * 100,
        routePath: this.parseRoutePath(quoteData.routePath ?? [fromToken, toToken]),
        expiresAt: quoteData.expiresAt ?? new Date(Date.now() + 30_000).toISOString(),
        rawQuote: quoteData,
      };
    } catch (err) {
      /**
       * Fallback: Nếu SDK belum support createSwapQuote, gọi REST API trực tiếp.
       * Circle Arc Testnet base URL: https://api.circle.com
       * Sandbox: https://api-sandbox.circle.com
       */
      if ((err as any)?.code === 'METHOD_NOT_FOUND' || (err as any)?.status === 404) {
        return this.getSwapQuoteViaRest({
          walletId,
          fromToken,
          toToken,
          fromAmountBaseUnits,
          slippageBps,
        });
      }
      throw new AgentExecutorError(
        `Failed to get swap quote: ${(err as Error).message}`,
        'QUOTE_FETCH_ERROR',
        { fromToken, toToken, fromAmount },
      );
    }
  }

  /**
   * Fallback REST implementation cho getSwapQuote.
   * Sử dụng khi Circle SDK chưa export createSwapQuote natively.
   */
  private async getSwapQuoteViaRest(params: {
    walletId: string;
    fromToken: SupportedToken;
    toToken: SupportedToken;
    fromAmountBaseUnits: string;
    slippageBps: number;
  }): Promise<SwapQuote> {
    const { walletId, fromToken, toToken, fromAmountBaseUnits, slippageBps } = params;

    const isProduction = process.env.CIRCLE_ENV === 'production';
    const baseUrl = isProduction
      ? 'https://api.circle.com'
      : 'https://api-sandbox.circle.com';

    const apiKey = requireEnv('CIRCLE_API_KEY');

    const response = await fetch(
      `${baseUrl}/v1/w3s/developer/wallets/${walletId}/swap/estimate`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'X-Request-Id': `quote_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        },
        body: JSON.stringify({
          inputTokenAddress: this.resolveTokenAddress(fromToken),
          outputTokenAddress: this.resolveTokenAddress(toToken),
          inputAmount: fromAmountBaseUnits,
          slippageBps,
          blockchain: this.defaultBlockchain,
        }),
      },
    );

    if (!response.ok) {
      const errorBody = await response.text();
      throw new AgentExecutorError(
        `Circle swap estimate failed: HTTP ${response.status} — ${errorBody}`,
        'QUOTE_REST_ERROR',
        { status: response.status, body: errorBody },
      );
    }

    const quoteData = await response.json();

    return {
      routeId: quoteData.data?.routeId ?? `rest_route_${Date.now()}`,
      outputAmount: fromBaseUnits(
        quoteData.data?.outputTokenAmount ?? '0',
        toToken,
      ),
      outputAmountMin: fromBaseUnits(
        quoteData.data?.minOutputTokenAmount ?? '0',
        toToken,
      ),
      priceImpactPercent: parseFloat(quoteData.data?.priceImpact ?? '0') * 100,
      routePath: this.parseRoutePath(
        quoteData.data?.routePath ?? [fromToken, toToken],
      ),
      expiresAt:
        quoteData.data?.expiresAt ??
        new Date(Date.now() + 30_000).toISOString(),
      rawQuote: quoteData.data ?? quoteData,
    };
  }

  /**
   * Submit swap transaction bằng Developer Controlled Wallet (MPC signing).
   *
   * Circle MPC SDK tự động:
   * 1. Tạo user operation (EIP-4337) hoặc EOA transaction
   * 2. Ký bằng Entity Secret (threshold MPC, không bao giờ expose private key)
   * 3. Broadcast lên blockchain
   *
   * API: POST /v1/w3s/developer/transactions/contractExecution
   */
  private async submitSwapTransaction(params: {
    walletId: string;
    fromToken: SupportedToken;
    toToken: SupportedToken;
    fromAmount: number;
    quote: SwapQuote;
    idempotencyKey: string;
  }): Promise<{ circleTxId: string; status: SwapStatus; rawResponse: Record<string, unknown> }> {
    const { walletId, fromToken, toToken, fromAmount, quote, idempotencyKey } = params;

    const fromAmountBaseUnits = toBaseUnits(fromAmount, fromToken);

    try {
      /**
       * Circle SDK: executeTransaction / createContractExecutionTransaction
       *
       * Với Circle Arc Testnet swap, gọi Smart Contract của DEX router.
       * Nếu SDK chưa export executeSwap trực tiếp, dùng createTransaction với
       * encoded calldata từ quote response.
       *
       * Tài liệu:
       * https://developers.circle.com/w3s/docs/developer-controlled-wallets-transaction-execution
       */
      const txResponse = await (this.client as any).executeSwapTransaction({
        walletId,
        idempotencyKey,
        routeId: quote.routeId,
        inputTokenAddress: this.resolveTokenAddress(fromToken),
        outputTokenAddress: this.resolveTokenAddress(toToken),
        inputAmount: fromAmountBaseUnits,
        minOutputAmount: toBaseUnits(quote.outputAmountMin, toToken),
        blockchain: this.defaultBlockchain,
      });

      const txData = txResponse.data?.transaction ?? txResponse.data;

      const circleTxId: string =
        txData?.id ??
        txData?.transactionId ??
        (() => {
          throw new AgentExecutorError(
            'Circle response missing transaction ID',
            'MISSING_TX_ID',
            { rawResponse: txData },
          );
        })();

      const rawStatus: string = txData?.state ?? txData?.status ?? 'INITIATED';
      const status = this.mapCircleStatusToInternal(rawStatus);

      return {
        circleTxId,
        status,
        rawResponse: txData ?? {},
      };
    } catch (err) {
      if (err instanceof AgentExecutorError) throw err;

      // Fallback: gọi REST trực tiếp nếu SDK method chưa available
      if ((err as any)?.code === 'METHOD_NOT_FOUND' || (err as any)?.status === 404) {
        return this.submitSwapTransactionViaRest({
          walletId,
          fromToken,
          toToken,
          fromAmountBaseUnits,
          quote,
          idempotencyKey,
        });
      }

      throw new AgentExecutorError(
        `Failed to submit swap transaction: ${(err as Error).message}`,
        'TX_SUBMIT_ERROR',
        { fromToken, toToken, fromAmount, idempotencyKey },
      );
    }
  }

  /**
   * Fallback REST implementation cho submitSwapTransaction.
   */
  private async submitSwapTransactionViaRest(params: {
    walletId: string;
    fromToken: SupportedToken;
    toToken: SupportedToken;
    fromAmountBaseUnits: string;
    quote: SwapQuote;
    idempotencyKey: string;
  }): Promise<{ circleTxId: string; status: SwapStatus; rawResponse: Record<string, unknown> }> {
    const { walletId, fromToken, toToken, fromAmountBaseUnits, quote, idempotencyKey } = params;

    const isProduction = process.env.CIRCLE_ENV === 'production';
    const baseUrl = isProduction
      ? 'https://api.circle.com'
      : 'https://api-sandbox.circle.com';

    const apiKey = requireEnv('CIRCLE_API_KEY');

    const response = await fetch(
      `${baseUrl}/v1/w3s/developer/transactions/contractExecution`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'X-Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          walletId,
          blockchain: this.defaultBlockchain,
          contractAddress: this.resolveSwapRouterAddress(),
          abiFunctionSignature: 'swapExactTokensForTokens(uint256,uint256,address[],address,uint256)',
          abiParameters: [
            fromAmountBaseUnits,
            toBaseUnits(quote.outputAmountMin, toToken),
            [
              this.resolveTokenAddress(fromToken),
              this.resolveTokenAddress(toToken),
            ],
            walletId, // Recipient = same wallet
            Math.floor(Date.now() / 1000) + 1800, // Deadline: 30 min
          ],
          idempotencyKey,
          feeLevel: 'MEDIUM',
        }),
      },
    );

    if (!response.ok) {
      const errorBody = await response.text();
      throw new AgentExecutorError(
        `Circle transaction submission failed: HTTP ${response.status} — ${errorBody}`,
        'TX_REST_ERROR',
        { status: response.status, body: errorBody },
      );
    }

    const txData = await response.json();
    const transaction = txData.data?.transaction ?? txData.data;

    const circleTxId: string = transaction?.id ?? transaction?.transactionId;
    if (!circleTxId) {
      throw new AgentExecutorError(
        'REST response missing transaction ID',
        'MISSING_TX_ID',
        { rawResponse: transaction },
      );
    }

    return {
      circleTxId,
      status: this.mapCircleStatusToInternal(transaction?.state ?? 'INITIATED'),
      rawResponse: transaction ?? {},
    };
  }

  /**
   * Resolve địa chỉ contract của token trên blockchain hiện tại.
   */
  private resolveTokenAddress(token: SupportedToken): string {
    const address = TOKEN_CONTRACT_ADDRESSES[token]?.[this.defaultBlockchain];
    if (!address) {
      throw new AgentExecutorError(
        `Token ${token} not supported on blockchain ${this.defaultBlockchain}`,
        'UNSUPPORTED_TOKEN',
        { token, blockchain: this.defaultBlockchain },
      );
    }
    return address;
  }

  /**
   * Địa chỉ DEX Router contract trên Arc Testnet.
   * Cập nhật theo Circle documentation.
   */
  private resolveSwapRouterAddress(): string {
    const routers: Record<string, string> = {
      'ETH-SEPOLIA': '0x0000000000000000000000000000000000000002', // placeholder — lấy từ Circle docs
      'AVAX-FUJI': '0x0000000000000000000000000000000000000003',
      'MATIC-AMOY': '0x0000000000000000000000000000000000000004',
    };
    return routers[this.defaultBlockchain] ?? routers['ETH-SEPOLIA'];
  }

  /**
   * Chuyển đổi Circle transaction state sang internal SwapStatus.
   */
  private mapCircleStatusToInternal(circleState: string): SwapStatus {
    const statusMap: Record<string, SwapStatus> = {
      INITIATED: 'SUBMITTED',
      PENDING_RISK_SCREENING: 'SUBMITTED',
      SENT: 'SUBMITTED',
      CONFIRMED: 'CONFIRMED',
      COMPLETE: 'CONFIRMED',
      FAILED: 'FAILED',
      CANCELLED: 'FAILED',
      DENIED: 'FAILED',
    };
    return statusMap[circleState.toUpperCase()] ?? 'SUBMITTED';
  }

  /**
   * Parse route path từ Circle response (có thể là array of addresses hoặc symbols).
   */
  private parseRoutePath(rawPath: string[]): SupportedToken[] {
    const addressToSymbol: Record<string, SupportedToken> = {};
    for (const [symbol, chains] of Object.entries(TOKEN_CONTRACT_ADDRESSES)) {
      for (const address of Object.values(chains)) {
        addressToSymbol[address.toLowerCase()] = symbol as SupportedToken;
      }
    }

    return rawPath
      .map((item) => {
        const lower = item.toLowerCase();
        if (lower === 'usdc') return 'USDC';
        if (lower === 'eurc') return 'EURC';
        if (lower === 'cirbtc') return 'cirBTC';
        return addressToSymbol[lower] ?? (item as SupportedToken);
      })
      .filter(Boolean);
  }
}

// ── Internal Types ────────────────────────────────────────────────────────────

interface SwapQuote {
  routeId: string;
  outputAmount: number;
  outputAmountMin: number;
  priceImpactPercent: number;
  routePath: SupportedToken[];
  expiresAt: string;
  rawQuote: Record<string, unknown>;
}

// ── Custom Error ──────────────────────────────────────────────────────────────

export class AgentExecutorError extends Error {
  public readonly code: string;
  public readonly context: Record<string, unknown>;

  constructor(message: string, code: string, context: Record<string, unknown> = {}) {
    super(message);
    this.name = 'AgentExecutorError';
    this.code = code;
    this.context = context;
    Object.setPrototypeOf(this, AgentExecutorError.prototype);
  }
}

// ── Singleton Factory ─────────────────────────────────────────────────────────

let _agentExecutorInstance: AgentExecutor | null = null;

/**
 * Lấy singleton instance của AgentExecutor.
 * Lazy-initialized để tránh crash khi env chưa sẵn sàng lúc module load.
 *
 * Sử dụng trong route.ts:
 *   import { getAgentExecutor } from '@/lib/circle/agent-executor';
 *   const executor = getAgentExecutor();
 *   const result = await executor.executeSwap({ ... });
 */
export function getAgentExecutor(blockchain?: string): AgentExecutor {
  if (!_agentExecutorInstance) {
    _agentExecutorInstance = new AgentExecutor(blockchain);
  }
  return _agentExecutorInstance;
}

/**
 * Reset singleton (dùng trong unit tests).
 */
export function resetAgentExecutor(): void {
  _agentExecutorInstance = null;
}
