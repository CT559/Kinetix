/**
 * scripts/keeper-bot-simulator.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Kinetix — Keeper Bot Simulator (Background Job)
 *
 * Chạy độc lập bằng:
 *   npx ts-node --esm scripts/keeper-bot-simulator.ts
 *   hoặc: npx tsx scripts/keeper-bot-simulator.ts
 *
 * Chức năng:
 *   - Định kỳ mỗi POLL_INTERVAL_MS (mặc định 10 giây) quét danh sách token
 *   - Giả lập balance oracle / yield spread checker
 *   - Nếu balance vượt ngưỡng REBALANCE_THRESHOLD_USD => tự động trigger swap
 *   - Gọi POST /api/agent/swap với X-Session-Key header và idempotencyKey random
 *   - Retry logic: exponential backoff tối đa MAX_RETRIES lần cho lỗi mạng
 *   - Graceful shutdown khi nhận SIGINT / SIGTERM
 * ─────────────────────────────────────────────────────────────────────────────
 */

import axios, { AxiosError, AxiosInstance } from 'axios';
import { randomBytes } from 'crypto';

// ── Configuration ─────────────────────────────────────────────────────────────

const CONFIG = {
  /** URL gốc của Kinetix API (override bằng env KINETIX_API_URL) */
  apiBaseUrl: process.env.KINETIX_API_URL ?? 'http://localhost:3001',

  /** Session key tạo sẵn trong agent_sessions (override bằng env BOT_SESSION_KEY) */
  sessionKey: process.env.BOT_SESSION_KEY ?? 'sk_arc_test_mockkey999',

  /** Chu kỳ quét (milliseconds) */
  pollIntervalMs: Number(process.env.POLL_INTERVAL_MS ?? 10_000),

  /** Ngưỡng USD để kích hoạt rebalance — nếu balance > threshold thì swap */
  rebalanceThresholdUsd: Number(process.env.REBALANCE_THRESHOLD_USD ?? 10),

  /** Tỷ lệ giữ lại sau swap (phần trăm) — swap (1 - retainRatio) * balance */
  retainRatio: Number(process.env.RETAIN_RATIO ?? 0.2),

  /** Số lần retry tối đa cho lỗi transient */
  maxRetries: Number(process.env.MAX_RETRIES ?? 3),

  /** Thời gian chờ request (milliseconds) */
  requestTimeoutMs: Number(process.env.REQUEST_TIMEOUT_MS ?? 15_000),
} as const;

// ── Token Definitions ─────────────────────────────────────────────────────────

type SupportedToken = 'USDC' | 'EURC' | 'cirBTC';

interface TokenConfig {
  symbol: SupportedToken;
  /** Tỷ giá USD mock (production: lấy từ oracle) */
  usdRate: number;
  /** Balance giả lập (production: lấy từ Circle Wallet API) */
  mockBalance: number;
  /** Token ưu tiên swap sang khi rebalance */
  preferredSwapTarget: SupportedToken;
}

/** Mock token registry — production sẽ gọi Circle Wallet API để lấy balance thật */
const TOKEN_REGISTRY: TokenConfig[] = [
  {
    symbol: 'USDC',
    usdRate: 1.0,
    mockBalance: 150.0, // Giả lập có 150 USDC
    preferredSwapTarget: 'EURC',
  },
  {
    symbol: 'EURC',
    usdRate: 1.08,
    mockBalance: 5.0, // Thấp hơn ngưỡng => không trigger
    preferredSwapTarget: 'USDC',
  },
  {
    symbol: 'cirBTC',
    usdRate: 67_000.0,
    mockBalance: 0.0005, // ~$33.5 USD => trigger
    preferredSwapTarget: 'USDC',
  },
];

// ── Types ─────────────────────────────────────────────────────────────────────

interface SwapRequestPayload {
  fromToken: SupportedToken;
  toToken: SupportedToken;
  fromAmount: number;
  idempotencyKey: string;
  initiator: 'yield';
}

interface SwapResponseSuccess {
  success: true;
  swapId: string;
  status: string;
  circleTransactionId: string;
  estimatedToAmount: string;
  platformFeeAmount: string;
  totalFeeUsd: string;
  requestId: string;
}

interface SwapResponseError {
  success: false;
  error: string;
  requestId: string;
}

type SwapResponse = SwapResponseSuccess | SwapResponseError;

interface RebalanceOpportunity {
  token: TokenConfig;
  balanceUsd: number;
  swapAmountToken: number;
  swapAmountUsd: number;
}

// ── Logger ────────────────────────────────────────────────────────────────────

const log = {
  info: (tag: string, message: string, meta?: Record<string, unknown>) => {
    const ts = new Date().toISOString();
    const metaStr = meta ? ` | ${JSON.stringify(meta)}` : '';
    console.log(`[${ts}] [INFO] [${tag}] ${message}${metaStr}`);
  },
  warn: (tag: string, message: string, meta?: Record<string, unknown>) => {
    const ts = new Date().toISOString();
    const metaStr = meta ? ` | ${JSON.stringify(meta)}` : '';
    console.warn(`[${ts}] [WARN] [${tag}] ${message}${metaStr}`);
  },
  error: (tag: string, message: string, err?: unknown, meta?: Record<string, unknown>) => {
    const ts = new Date().toISOString();
    const metaStr = meta ? ` | ${JSON.stringify(meta)}` : '';
    const errStr = err instanceof Error ? ` | Error: ${err.message}` : '';
    console.error(`[${ts}] [ERROR] [${tag}] ${message}${errStr}${metaStr}`);
  },
};

// ── Idempotency Key Generator ─────────────────────────────────────────────────

/**
 * Tạo idempotency key duy nhất kết hợp timestamp + random bytes.
 * Format: ik_bot_{token}_{epochMs}_{hex8}
 * Đảm bảo không trùng giữa các lần chạy bot khác nhau.
 */
function generateIdempotencyKey(fromToken: string, toToken: string): string {
  const epochMs = Date.now();
  const randomHex = randomBytes(6).toString('hex');
  return `ik_bot_${fromToken.toLowerCase()}_${toToken.toLowerCase()}_${epochMs}_${randomHex}`;
}

// ── HTTP Client ───────────────────────────────────────────────────────────────

function createHttpClient(): AxiosInstance {
  return axios.create({
    baseURL: CONFIG.apiBaseUrl,
    timeout: CONFIG.requestTimeoutMs,
    headers: {
      'Content-Type': 'application/json',
      'X-Session-Key': CONFIG.sessionKey,
      'User-Agent': 'Kinetix-KeeperBot/1.0',
    },
  });
}

// ── Balance Scanner ───────────────────────────────────────────────────────────

/**
 * Quét danh sách token và phát hiện các cơ hội rebalance.
 *
 * Production note: Thay phần mock bằng:
 *   const circleWallet = await circleClient.getWallet(WALLET_ID);
 *   const balances = circleWallet.data.wallet.balances;
 *   => Map balances vào TOKEN_REGISTRY
 */
async function scanForRebalanceOpportunities(): Promise<RebalanceOpportunity[]> {
  const opportunities: RebalanceOpportunity[] = [];

  log.info('SCANNER', 'Starting balance scan', {
    tokenCount: TOKEN_REGISTRY.length,
    thresholdUsd: CONFIG.rebalanceThresholdUsd,
  });

  for (const token of TOKEN_REGISTRY) {
    // Trong production: gọi Circle Wallet API để lấy balance thực
    // Ở đây dùng mockBalance với jitter nhỏ để giả lập fluctuation
    const jitter = (Math.random() - 0.5) * 0.1 * token.mockBalance;
    const simulatedBalance = Math.max(0, token.mockBalance + jitter);
    const balanceUsd = simulatedBalance * token.usdRate;

    log.info('SCANNER', `Token balance: ${token.symbol}`, {
      balance: simulatedBalance.toFixed(8),
      balanceUsd: balanceUsd.toFixed(4),
      thresholdUsd: CONFIG.rebalanceThresholdUsd,
    });

    if (balanceUsd > CONFIG.rebalanceThresholdUsd) {
      // Swap (1 - retainRatio) * balance để giữ lại một phần thanh khoản
      const swapAmountToken = simulatedBalance * (1 - CONFIG.retainRatio);
      const swapAmountUsd = swapAmountToken * token.usdRate;

      log.warn('SCANNER', `⚡ Rebalance opportunity detected: ${token.symbol}`, {
        balanceUsd: balanceUsd.toFixed(4),
        swapAmountToken: swapAmountToken.toFixed(8),
        swapAmountUsd: swapAmountUsd.toFixed(4),
        target: token.preferredSwapTarget,
      });

      opportunities.push({
        token,
        balanceUsd,
        swapAmountToken,
        swapAmountUsd,
      });
    }
  }

  return opportunities;
}

// ── Swap Executor (with retry) ────────────────────────────────────────────────

/**
 * Gửi lệnh swap đến Kinetix API với exponential backoff retry.
 *
 * Retry chỉ thực hiện cho lỗi mạng (network error) hoặc 5xx server error.
 * Lỗi 4xx (auth fail, validation error) KHÔNG retry vì sẽ fail deterministically.
 */
async function executeSwapWithRetry(
  client: AxiosInstance,
  payload: SwapRequestPayload,
  attempt = 1,
): Promise<SwapResponseSuccess | null> {
  const tag = `EXECUTOR[${payload.idempotencyKey.slice(-12)}]`;

  try {
    log.info(tag, `Sending swap request (attempt ${attempt}/${CONFIG.maxRetries})`, {
      fromToken: payload.fromToken,
      toToken: payload.toToken,
      fromAmount: payload.fromAmount,
    });

    const response = await client.post<SwapResponse>('/api/agent/swap', payload);
    const data = response.data;

    if (!data.success) {
      log.error(tag, `Swap API returned failure`, undefined, {
        error: (data as SwapResponseError).error,
        requestId: data.requestId,
      });
      return null;
    }

    const successData = data as SwapResponseSuccess;
    log.info(tag, `✓ Swap submitted successfully`, {
      swapId: successData.swapId,
      circleTxId: successData.circleTransactionId,
      estimatedOutput: successData.estimatedToAmount,
      status: successData.status,
      feeUsd: successData.totalFeeUsd,
      requestId: successData.requestId,
    });

    return successData;
  } catch (err) {
    const axiosErr = err as AxiosError<SwapResponseError>;

    // Determine if this error is retryable
    const statusCode = axiosErr.response?.status;
    const isRetryable =
      !axiosErr.response || // Network error (no response)
      statusCode === 429 || // Rate limit — retry after backoff
      (statusCode !== undefined && statusCode >= 500); // Server error

    const isClientError = statusCode !== undefined && statusCode >= 400 && statusCode < 500 && statusCode !== 429;

    if (isClientError) {
      // 4xx client errors: log and abort immediately, no retry
      log.error(tag, `Client error — aborting retry`, err, {
        statusCode,
        apiError: axiosErr.response?.data?.error,
        requestId: axiosErr.response?.data?.requestId,
      });
      return null;
    }

    if (!isRetryable || attempt >= CONFIG.maxRetries) {
      log.error(tag, `Swap failed after ${attempt} attempt(s) — giving up`, err, {
        statusCode,
        message: axiosErr.message,
      });
      return null;
    }

    // Exponential backoff: 1s, 2s, 4s ...
    const backoffMs = Math.min(1_000 * Math.pow(2, attempt - 1), 30_000);
    log.warn(tag, `Retrying in ${backoffMs}ms (attempt ${attempt + 1}/${CONFIG.maxRetries})`, {
      statusCode,
      reason: axiosErr.message,
    });

    await sleep(backoffMs);
    return executeSwapWithRetry(client, payload, attempt + 1);
  }
}

// ── Poll Cycle ────────────────────────────────────────────────────────────────

/**
 * Một vòng lặp poll đơn lẻ.
 * - Scan balance
 * - Với mỗi opportunity: build payload → gọi swap API
 * - Log kết quả chi tiết
 */
async function runPollCycle(client: AxiosInstance, cycleNumber: number): Promise<void> {
  const cycleTag = `CYCLE#${cycleNumber}`;
  log.info(cycleTag, '─── Poll cycle started ───');

  let opportunitiesFound = 0;
  let swapsTriggered = 0;
  let swapsFailed = 0;

  try {
    const opportunities = await scanForRebalanceOpportunities();
    opportunitiesFound = opportunities.length;

    if (opportunities.length === 0) {
      log.info(cycleTag, 'No rebalance opportunities detected — all balances within threshold');
      return;
    }

    log.info(cycleTag, `Found ${opportunities.length} rebalance opportunity(ies)`, {
      tokens: opportunities.map((o) => o.token.symbol),
    });

    // Process opportunities sequentially to avoid rate limiting
    for (const opportunity of opportunities) {
      const { token, swapAmountToken } = opportunity;
      const idempotencyKey = generateIdempotencyKey(token.symbol, token.preferredSwapTarget);

      const payload: SwapRequestPayload = {
        fromToken: token.symbol,
        toToken: token.preferredSwapTarget,
        fromAmount: Number(swapAmountToken.toFixed(8)),
        idempotencyKey,
        initiator: 'yield',
      };

      log.info(cycleTag, `Triggering swap: ${token.symbol} → ${token.preferredSwapTarget}`, {
        amount: payload.fromAmount,
        idempotencyKey,
      });

      const result = await executeSwapWithRetry(client, payload);

      if (result) {
        swapsTriggered++;
        log.info(cycleTag, `✓ Swap succeeded`, {
          swapId: result.swapId,
          circleTxId: result.circleTransactionId,
          from: `${payload.fromAmount} ${token.symbol}`,
          estimatedTo: `${result.estimatedToAmount} ${token.preferredSwapTarget}`,
        });
      } else {
        swapsFailed++;
        log.error(cycleTag, `✗ Swap failed for ${token.symbol} → ${token.preferredSwapTarget}`);
      }

      // Small delay between sequential swaps to be respectful of rate limits
      if (opportunities.indexOf(opportunity) < opportunities.length - 1) {
        await sleep(500);
      }
    }
  } catch (err) {
    log.error(cycleTag, 'Unhandled error in poll cycle', err);
  } finally {
    log.info(cycleTag, '─── Poll cycle completed ───', {
      opportunitiesFound,
      swapsTriggered,
      swapsFailed,
    });
  }
}

// ── Utilities ─────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatDuration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  return `${(ms / 60_000).toFixed(1)}min`;
}

// ── Main Entry Point ──────────────────────────────────────────────────────────

async function main(): Promise<void> {
  log.info('MAIN', '🤖 Kinetix Keeper Bot Simulator starting', {
    apiBaseUrl: CONFIG.apiBaseUrl,
    sessionKey: CONFIG.sessionKey.slice(0, 12) + '...',
    pollIntervalMs: CONFIG.pollIntervalMs,
    rebalanceThresholdUsd: CONFIG.rebalanceThresholdUsd,
    retainRatio: CONFIG.retainRatio,
    maxRetries: CONFIG.maxRetries,
  });

  const client = createHttpClient();
  let cycleNumber = 0;
  let isRunning = true;

  // ── Graceful Shutdown ───────────────────────────────────────────────────────
  const shutdown = (signal: string): void => {
    log.warn('MAIN', `Received ${signal} — initiating graceful shutdown...`);
    isRunning = false;
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // ── Poll Loop ───────────────────────────────────────────────────────────────
  log.info('MAIN', `Starting poll loop (interval: ${formatDuration(CONFIG.pollIntervalMs)})`);

  while (isRunning) {
    cycleNumber++;
    const cycleStart = Date.now();

    await runPollCycle(client, cycleNumber);

    const elapsed = Date.now() - cycleStart;
    const sleepMs = Math.max(0, CONFIG.pollIntervalMs - elapsed);

    if (!isRunning) break;

    log.info('MAIN', `Next cycle in ${formatDuration(sleepMs)} (cycle ${cycleNumber} took ${formatDuration(elapsed)})`);
    await sleep(sleepMs);
  }

  log.info('MAIN', `✓ Keeper Bot shut down cleanly after ${cycleNumber} cycle(s)`);
  process.exit(0);
}

// Run
main().catch((err) => {
  log.error('MAIN', 'Fatal unhandled error — exiting', err);
  process.exit(1);
});
