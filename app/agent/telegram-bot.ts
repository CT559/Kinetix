/**
 * app/agent/telegram-bot.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Kinetix Telegram Bot - AI Agent for Multi-Token Swaps
 *
 * Command: /swap <amount> <FROM_TOKEN> to <TO_TOKEN>
 * Examples:
 *   /swap 1 USDC to cirBTC
 *   /swap 0.000002 cirBTC to EURC
 *   /swap 2 EURC to USDC
 *
 * v3: The /swap handler now calls AgentExecutor.executeSwapViaCircle() directly
 * — a real Developer Controlled Wallet (MPC) submission on Arc Testnet. The old
 * v2 flow, which built a Circle-webhook-shaped payload and POSTed it to our own
 * /api/webhooks/circle-extended endpoint to fake a CONFIRMED status, is gone.
 * There is no more "we are also the sender of our own webhook" in this file.
 *
 * DB write rule: automated_swaps only gets its PENDING row once the FINAL hop's
 * exchange() transaction has been submitted (hopIndex === totalHops - 1), and
 * circle_tx_id is set to that hop's exchangeTxId — never a locally-generated
 * swapId. That's the value the real Circle webhook's transactionHash will match
 * against later, so the two systems agree on what "the transaction" is.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { Telegraf, Context, Markup } from 'telegraf';
import { createClient } from '@supabase/supabase-js';
import { v4 as uuidv4 } from 'uuid';
import {
  TokenSymbol,
  parseToken,
  isValidSwapPair,
  isValidToken,
  toUsdValue,
  formatTokenAmount,
  TOKEN_INFO,
  SWAP_FEES,
} from '../../lib/config/tokens-arc';
import {
  getAgentExecutor,
  AgentExecutorError,
  type SupportedToken,
  type ExchangeSubmittedEvent,
} from '../../lib/circle/agent-executor';

// ── Environment Variables ─────────────────────────────────────────────────────

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN!;
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const AGENT_ID = process.env.AGENT_ID || 'kinetix-telegram-bot';

// Circle Developer Controlled Wallet ID that actually holds the agent's funds
// on Arc Testnet. This is the wallet AgentExecutor signs and submits with —
// there is no more "fake" path, so this MUST point at a real, funded wallet.
const AGENT_WALLET_ID = process.env.AGENT_WALLET_ID;

if (!TELEGRAM_BOT_TOKEN) {
  throw new Error('TELEGRAM_BOT_TOKEN is not set in environment');
}
if (!AGENT_WALLET_ID) {
  throw new Error(
    'AGENT_WALLET_ID is not set in environment — required to submit real ' +
      'Circle Developer Controlled Wallet transactions. Set it to the ' +
      "agent's wallet id from the Circle Developer Console.",
  );
}

// ── Initialize Clients ────────────────────────────────────────────────────────

const bot = new Telegraf(TELEGRAM_BOT_TOKEN);

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
  auth: {
    autoRefreshToken: false,
    persistSession: false,
  },
});

// ── Logger ────────────────────────────────────────────────────────────────────

class BotLogger {
  private prefix: string;

  constructor(context: string) {
    this.prefix = `[BOT:${context}]`;
  }

  info(msg: string, data?: any) {
    console.log(`${this.prefix} ℹ️  ${msg}`, data ? JSON.stringify(data) : '');
  }

  success(msg: string, data?: any) {
    console.log(`${this.prefix} ✅ ${msg}`, data ? JSON.stringify(data) : '');
  }

  warn(msg: string, data?: any) {
    console.warn(`${this.prefix} ⚠️  ${msg}`, data ? JSON.stringify(data) : '');
  }

  error(msg: string, err?: any) {
    console.error(`${this.prefix} ❌ ${msg}`, err ? (err instanceof Error ? err.message : JSON.stringify(err)) : '');
  }
}

/**
 * Edit a previously-sent status message by messageId.
 * ctx.editMessageText() only works inside callback-query handlers (it reads
 * the message id off ctx.callbackQuery). For command handlers we must edit
 * through ctx.telegram.editMessageText() and pass chatId + messageId
 * explicitly, otherwise Telegram returns "400: message can't be edited".
 *
 * Best-effort only: Telegram rejects no-op edits (identical text) and edits
 * to messages older than ~48h. Neither should ever crash the swap flow, so
 * failures are swallowed and logged.
 */
async function editStatusMessage(ctx: Context, chatId: number, messageId: number, text: string) {
  try {
    await ctx.telegram.editMessageText(chatId, messageId, undefined, text, {
      parse_mode: 'Markdown',
    });
  } catch (err) {
    console.warn('[BOT] editStatusMessage failed (non-fatal)', err instanceof Error ? err.message : err);
  }
}

// ── Types ─────────────────────────────────────────────────────────────────────

interface ParsedSwapCommand {
  amount: number;
  fromToken: TokenSymbol;
  toToken: TokenSymbol;
}

interface SessionQuota {
  sessionId: string;
  maxSwapUsd: number;
  dailyLimitUsd: number;
  usedTodayUsd: number;
  remainingUsd: number;
}

// ── /swap Wizard State ───────────────────────────────────────────────────────
// The bot runs as a long-lived polling process (see launchTelegramBot below),
// not a stateless serverless function, so an in-memory map is safe here — it
// only needs to survive for the lifetime of a single wizard interaction.
// Keyed by chatId; a new /swap always overwrites any stale in-flight wizard
// for that chat rather than getting stuck behind it.
//
// One step only: /swap shows every valid pool as a single "FROM → TO"
// button. Tapping one pins fromToken+toToken and immediately asks for the
// amount — there's no separate "pick FROM, then pick TO" screen.

interface SwapWizardState {
  fromToken: TokenSymbol;
  toToken: TokenSymbol;
  /** The single message we keep editing as the wizard advances. */
  messageId: number;
  userId: number;
  startedAt: number;
}

const swapWizards = new Map<number, SwapWizardState>();

/** All tokens a pool button can be built from. */
const WIZARD_TOKENS: TokenSymbol[] = ['USDC', 'EURC', 'cirBTC'];

/**
 * Every valid directed pool, e.g. USDC→EURC and EURC→USDC are both listed
 * separately since isValidSwapPair() (and the underlying router) treats
 * direction as meaningful. Built from isValidSwapPair() rather than
 * hardcoded so a newly-enabled pair picks up a button automatically.
 *
 * Note: WUSDC never appears here — it's an internal wrapped representation
 * that AgentExecutor auto-unwraps to native USDC mid-route (see the header
 * comment at the top of this file); it isn't a token a user ever selects.
 */
function listSwapPools(): Array<{ from: TokenSymbol; to: TokenSymbol }> {
  const pools: Array<{ from: TokenSymbol; to: TokenSymbol }> = [];
  for (const from of WIZARD_TOKENS) {
    for (const to of WIZARD_TOKENS) {
      if (from !== to && isValidSwapPair(from, to)) {
        pools.push({ from, to });
      }
    }
  }
  return pools;
}

// ── MarkdownV2 helpers ────────────────────────────────────────────────────────

/**
 * Escape the characters Telegram's MarkdownV2 parser treats as special.
 * Per https://core.telegram.org/bots/api#markdownv2-style, every one of
 * these must be backslash-escaped when it appears as literal text (as
 * opposed to intentional formatting markup we build ourselves).
 */
function escapeMarkdownV2(text: string): string {
  return text.replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, (ch) => `\\${ch}`);
}

/**
 * Wrap text in a MarkdownV2 monospace code span (tap-to-copy on mobile).
 * Backticks and backslashes inside the content must themselves be escaped
 * per the spec, so this uses a lighter escape than escapeMarkdownV2 (only
 * the two characters that would break out of the code span).
 */
function mono(text: string): string {
  return `\`${text.replace(/[`\\]/g, (ch) => `\\${ch}`)}\``;
}

// Arc Testnet block explorer used for the "View on Arcscan" button.
const ARCSCAN_TX_BASE_URL = 'https://testnet.arcscan.app/tx';
const ARCSCAN_ADDRESS_BASE_URL = 'https://testnet.arcscan.app/address';

function arcscanTxUrl(txHash: string): string {
  return `${ARCSCAN_TX_BASE_URL}/${txHash}`;
}

function arcscanAddressUrl(walletAddress: string): string {
  return `${ARCSCAN_ADDRESS_BASE_URL}/${walletAddress}`;
}

/**
 * Parse a user-entered amount that may use either a period or a comma as
 * the decimal separator (e.g. "1.234" or "1,234" both mean the same
 * quantity), while still tolerating thousands separators like "1,234.56"
 * or "1.234,56".
 *
 * Strategy: if both a comma and a period appear, whichever one appears
 * LAST is the decimal separator (the other is a thousands separator and
 * gets stripped). If only one of the two appears, treat it as the decimal
 * separator — this matches the spec's examples where a lone "1,234" is
 * meant to parse the same as "1.234", not as one-thousand-two-hundred-
 * thirty-four.
 */
function parseLocalizedAmount(raw: string): number | null {
  if (!raw) return null;
  let input = raw.trim().replace(/[^\d.,]/g, ''); // strip currency symbols/spaces
  if (!input) return null;

  const lastComma = input.lastIndexOf(',');
  const lastPeriod = input.lastIndexOf('.');

  if (lastComma !== -1 && lastPeriod !== -1) {
    if (lastComma > lastPeriod) {
      // Comma is the decimal separator; period(s) were thousands separators.
      input = input.replace(/\./g, '').replace(',', '.');
    } else {
      // Period is the decimal separator; comma(s) were thousands separators.
      input = input.replace(/,/g, '');
    }
  } else if (lastComma !== -1) {
    // Only a comma present — treat it as the decimal separator.
    input = input.replace(',', '.');
  }
  // Only a period present, or no separator at all: already valid JS float syntax.

  const value = parseFloat(input);
  if (isNaN(value) || value <= 0) return null;
  return value;
}

// ── Command Handlers ──────────────────────────────────────────────────────────

/**
 * /start - Welcome message
 */
bot.start(async (ctx) => {
  const logger = new BotLogger('START');
  try {
    const userId = ctx.from?.id;
    logger.info(`User ${userId} started bot`);

    await ctx.reply(
      `🤖 *Kinetix Agentic Payment Layer*\n\n` +
      `Welcome! I can help you swap tokens on Arc Testnet.\n\n` +
      `*Available Commands:*\n` +
      `• \`/swap <amount> <FROM> to <TO>\` - Execute a token swap\n` +
      `• \`/balance\` or \`/wallet\` - Check wallet balance & address\n` +
      `• \`/quota\` - Check daily swap quota\n` +
      `• \`/history\` - View recent transactions\n` +
      `• \`/help\` - Show this message\n\n` +
      `*Supported Tokens:*\n` +
      `• 🇺🇸 USDC (USD Coin)\n` +
      `• 🇪🇺 EURC (EUR Coin)\n` +
      `• 🪙 cirBTC (Circle Bitcoin)\n\n` +
      `*Example:*\n` +
      `\`/swap 1 USDC to cirBTC\``,
      { parse_mode: 'Markdown' },
    );
  } catch (error) {
    logger.error('Failed to send welcome message', error);
  }
});

/**
 * /help - Show help
 */
bot.command('help', async (ctx) => {
  const logger = new BotLogger('HELP');
  try {
    await ctx.reply(
      `📖 *Help - Kinetix Bot*\n\n` +
      `*Swap Tokens:*\n` +
      `\`/swap 1 USDC to cirBTC\`\n` +
      `\`/swap 0.05 cirBTC to EURC\`\n\n` +
      `*Check Status:*\n` +
      `\`/quota\` - Daily swap limit\n` +
      `\`/history\` - Recent swaps\n\n` +
      `*Tokens:* USDC, EURC, cirBTC\n` +
      `*Network:* Arc Testnet`,
      { parse_mode: 'Markdown' },
    );
  } catch (error) {
    logger.error('Failed to send help message', error);
  }
});

/**
 * /quota - Check bot quota
 */
bot.command('quota', async (ctx) => {
  const logger = new BotLogger('QUOTA');
  try {
    const quota = await getBotQuota();

    const usedPercent = ((quota.usedTodayUsd / quota.dailyLimitUsd) * 100).toFixed(1);
    const progressBar = createProgressBar(parseInt(usedPercent));

    await ctx.reply(
      `📊 *Daily Quota Status*\n\n` +
      `${progressBar} ${usedPercent}%\n\n` +
      `Used: $${quota.usedTodayUsd.toFixed(2)}\n` +
      `Limit: $${quota.dailyLimitUsd.toFixed(2)}\n` +
      `Remaining: $${quota.remainingUsd.toFixed(2)}`,
      { parse_mode: 'Markdown' },
    );

    logger.success(`Quota checked: ${usedPercent}% used`);
  } catch (error) {
    logger.error('Failed to get quota', error);
    await ctx.reply('❌ Error checking quota. Please try again later.');
  }
});

/**
 * Fixed display order/metadata for the /balance card. These are the four
 * assets that can legitimately show up in the agent wallet on Arc Testnet:
 *   - USDC   — native gas asset AND the tradeable symbol (same asset).
 *   - EURC   — tradeable symbol.
 *   - WUSDC  — NOT a tradeable symbol (never offered in /swap — see the
 *              "decisions đã khóa" note in tokens-arc.ts). It only exists
 *              as Pool A's internal wrap/unwrap leg for the USDC<->EURC
 *              Curve pool. It is listed here ONLY as a diagnostic: if a
 *              prior swap errored between exchange() and unwrap(), WUSDC
 *              can get stranded in the wallet, and a balance command that
 *              silently omitted it would hide real, spendable-if-unwrapped
 *              value from the user. This does not reopen WUSDC as a /swap
 *              token — it stays a read-only line item here.
 *   - cirBTC — tradeable symbol.
 * decimals = real on-chain precision (WUSDC's 18 confirmed via live
 * decimals() read, see agent-executor.ts); displayDecimals = how many
 * fraction digits we actually print, since 18dp of a near-zero WUSDC dust
 * balance is unreadable noise on a phone screen.
 */
const BALANCE_DISPLAY_TOKENS: Array<{
  symbol: string;
  label: string;
  emoji: string;
  displayDecimals: number;
  isTradeable: boolean;
}> = [
  { symbol: 'USDC', label: 'Native USDC', emoji: TOKEN_INFO.USDC.emoji, displayDecimals: TOKEN_INFO.USDC.decimals, isTradeable: true },
  { symbol: 'EURC', label: 'EURC', emoji: TOKEN_INFO.EURC.emoji, displayDecimals: TOKEN_INFO.EURC.decimals, isTradeable: true },
  { symbol: 'WUSDC', label: 'WUSDC (wrapped, internal only)', emoji: '🎁', displayDecimals: 6, isTradeable: false },
  { symbol: 'CIRBTC', label: 'cirBTC', emoji: TOKEN_INFO.cirBTC.emoji, displayDecimals: TOKEN_INFO.cirBTC.decimals, isTradeable: true },
];

/**
 * /balance and /wallet - Check the agent wallet's live on-chain balance +
 * address via Circle, fully standalone from the /swap wizard's pre-flight
 * check.
 *
 * Pulls straight from AgentExecutor.getWalletBalances() (the corrected
 * getWalletTokenBalance()->data.tokenBalances[] call — the exact same one
 * the swap wizard's Max/25/50/75% preset buttons use, so this command can
 * never drift out of sync with what a preset would compute against) plus
 * AgentExecutor.getWalletAddress() for the on-chain address block.
 */
async function sendWalletBalance(ctx: Context): Promise<void> {
  const logger = new BotLogger('BALANCE');
  try {
    if (!AGENT_WALLET_ID) {
      throw new Error('AGENT_WALLET_ID is not configured');
    }

    const executor = getAgentExecutor();

    const [balances, walletAddress] = await Promise.all([
      executor.getWalletBalances(AGENT_WALLET_ID),
      executor.getWalletAddress(AGENT_WALLET_ID),
    ]);

    // Index by uppercased symbol so lookups below are case-insensitive
    // regardless of how Circle capitalizes token.symbol in the response.
    const byToken = new Map<string, { amount: number; usdValue?: number }>();
    for (const b of balances) {
      byToken.set(b.token.toUpperCase(), { amount: b.amount, usdValue: b.usdValue });
    }

    let message = `💰 *Agent Wallet Balance*\n\n`;
    message += `*Address \\(tap to copy\\):*\n${mono(walletAddress)}\n\n`;

    let totalUsd = 0;
    let hasUsdEstimate = false;

    for (const dt of BALANCE_DISPLAY_TOKENS) {
      const found = byToken.get(dt.symbol);
      byToken.delete(dt.symbol); // consume so leftovers below are genuinely "unexpected"
      const amount = found?.amount ?? 0;

      // USD estimate: prefer whatever Circle itself priced (usdValue), else
      // fall back to our own static rate table for the 3 tradeable symbols.
      // WUSDC has no entry in TOKEN_INFO (it's not a TokenSymbol) so it
      // never gets a USD estimate here — intentional, it's a diagnostic-only
      // line, not a value users should treat as spendable USD.
      const usd = found?.usdValue ?? (dt.isTradeable && isValidToken(dt.symbol) ? toUsdValue(amount, dt.symbol) : undefined);
      if (usd !== undefined) {
        totalUsd += usd;
        hasUsdEstimate = true;
      }

      const amountStr = escapeMarkdownV2(amount.toFixed(dt.displayDecimals));
      message += `${dt.emoji} *${escapeMarkdownV2(dt.label)}*: ${amountStr}`;
      message += usd !== undefined ? ` \\(≈ $${escapeMarkdownV2(usd.toFixed(2))}\\)\n` : `\n`;
    }

    // Anything Circle returned that isn't one of the 4 known display tokens
    // (e.g. genuine dust from an unrelated asset) — never silently drop
    // real balances just because they don't fit the fixed display list.
    const leftovers = [...byToken.entries()];
    if (leftovers.length > 0) {
      message += `\n*Other assets detected:*\n`;
      for (const [symbol, info] of leftovers) {
        message += `🪙 ${escapeMarkdownV2(symbol)}: ${escapeMarkdownV2(info.amount.toFixed(6))}\n`;
      }
    }

    if (hasUsdEstimate) {
      message += `\n*Total \\(known tokens\\):* ≈ $${escapeMarkdownV2(totalUsd.toFixed(2))}`;
    }

    await ctx.reply(message, {
      parse_mode: 'MarkdownV2',
      ...Markup.inlineKeyboard([
        Markup.button.url('🌐 View Wallet on Arcscan', arcscanAddressUrl(walletAddress)),
      ]),
    });

    logger.success('Balance checked', { tokens: balances.length, totalUsd, walletAddress });
  } catch (error) {
    logger.error('Failed to fetch balance', error);
    const message = error instanceof Error ? error.message : 'Unknown error';
    // Plain text, no parse_mode: this can come straight from a thrown
    // AgentExecutorError / Circle SDK error and may contain characters that
    // would break the MarkdownV2 parser if sent unescaped (same reasoning
    // as the /swap failure path below).
    await ctx
      .reply(`❌ Error checking wallet balance.\n\n${message}`)
      .catch((replyErr) => logger.error('Failed to send balance error notice', replyErr));
  }
}

bot.command('balance', sendWalletBalance);
bot.command('wallet', sendWalletBalance);

/**
 * /history - Show recent transactions
 */
bot.command('history', async (ctx) => {
  const logger = new BotLogger('HISTORY');
  try {
    const { data: swaps, error } = await supabase
      .from('automated_swaps')
      .select('id, from_token, to_token, from_amount, status, created_at')
      .eq('initiator', 'telegram')
      .order('created_at', { ascending: false })
      .limit(5);

    if (error) throw error;

    if (!swaps || swaps.length === 0) {
      await ctx.reply('📭 No recent transactions found.');
      return;
    }

    let message = `📜 *Recent Swaps (Last 5)*\n\n`;
    swaps.forEach((swap: any, i) => {
      const status = swap.status === 'CONFIRMED' ? '✅' : swap.status === 'FAILED' ? '❌' : '⏳';
      const date = new Date(swap.created_at).toLocaleDateString();
      message += `${i + 1}. ${status} ${swap.from_amount} ${swap.from_token} → ${swap.to_token}\n`;
      message += `   ${date}\n\n`;
    });

    await ctx.reply(message, { parse_mode: 'Markdown' });
    logger.success('History retrieved');
  } catch (error) {
    logger.error('Failed to get history', error);
    await ctx.reply('❌ Error loading history.');
  }
});

/**
 * Core swap execution — shared by both entry points:
 *   • the legacy one-shot `/swap 1 USDC to cirBTC` text command
 *   • the new inline-keyboard wizard (token → token → amount)
 *
 * Real on-chain flow (no simulated webhook anywhere in this function):
 *   1. Validate the pair + quota.
 *   2. Call AgentExecutor.executeSwapViaCircle() — this signs and submits
 *      approve()/exchange() for each hop against the agent's real Developer
 *      Controlled Wallet, and polls each to a terminal state before moving on.
 *   3. onExchangeSubmitted fires per hop. We only insert the automated_swaps
 *      row on the FINAL hop, using that hop's real exchangeTxId as
 *      circle_tx_id — this is the value the real Circle webhook will later
 *      match against transactionHash.
 *   4. Once executeSwapViaCircle resolves (all hops confirmed on-chain), we
 *      report the real settled output back to the user with a MarkdownV2
 *      tap-to-copy TX hash and an inline "View on Arcscan" button.
 *
 * `statusMessageId` is the single message this function keeps editing to
 * show progress; both call sites create it (as "🔄 Processing...") before
 * calling in, so the very first edit here always has something to replace.
 */
async function performSwap(
  ctx: Context,
  params: {
    userId: number | undefined;
    chatId: number;
    statusMessageId: number;
    amount: number;
    fromToken: TokenSymbol;
    toToken: TokenSymbol;
  },
) {
  const { userId, chatId, statusMessageId, amount, fromToken, toToken } = params;
  const logger = new BotLogger('SWAP');

  try {
    logger.info(`User ${userId} swap: ${amount} ${fromToken} → ${toToken}`);

    // Validate swap pair
    if (!isValidSwapPair(fromToken, toToken)) {
      await editStatusMessage(ctx, chatId, statusMessageId, `❌ *Invalid Swap*\n\nCannot swap ${fromToken} to ${toToken}. Choose different tokens.`);
      return;
    }

    // Check quota
    const quota = await getBotQuota();
    const swapUsd = toUsdValue(amount, fromToken);

    if (swapUsd > quota.maxSwapUsd) {
      await editStatusMessage(ctx, chatId, statusMessageId, `❌ *Amount Exceeds Per-Swap Cap*\n\nMax per swap: $${quota.maxSwapUsd.toFixed(2)}\nYour amount: $${swapUsd.toFixed(2)}`);
      return;
    }

    if (swapUsd > quota.remainingUsd) {
      const usedPercent = ((quota.usedTodayUsd / quota.dailyLimitUsd) * 100).toFixed(1);
      await editStatusMessage(ctx, chatId, statusMessageId, `❌ *Daily Quota Exceeded*\n\nUsed: ${usedPercent}% ($${quota.usedTodayUsd.toFixed(2)})\nRemaining: $${quota.remainingUsd.toFixed(2)}`);
      return;
    }

    // ── Wallet balance pre-flight ────────────────────────────────────────
    // Quota above only caps USD *policy* limits — it says nothing about
    // whether the agent wallet actually holds enough fromToken right now.
    // Without this check, an over-limit amount only surfaces after
    // executeSwapViaCircle() has already started submitting on-chain (Circle
    // rejects with something like INSUFFICIENT_TOKEN), which is both a worse
    // UX (generic SDK error instead of a clear message) and, for a
    // multi-hop route, potentially AFTER the first hop's approve()/exchange()
    // already broadcast. Checking here uses the exact same
    // getWalletBalances() call the /balance command and the Max/25/50/75%
    // presets already use, so there's no separate estimate to drift out of
    // sync with what those report.
    //
    // Best-effort: if the balance fetch itself fails (RPC/Circle hiccup), we
    // don't hard-block the swap on it — executeSwapViaCircle will still
    // reject a genuinely-insufficient amount on its own, just with a less
    // friendly message. We only hard-block when we positively confirmed the
    // balance is too low.
    try {
      const executor = getAgentExecutor();
      const balances = await executor.getWalletBalances(AGENT_WALLET_ID as string);
      const match = balances.find((b) => b.token === fromToken);
      const available = match?.amount ?? 0;

      if (available <= 0) {
        await editStatusMessage(
          ctx,
          chatId,
          statusMessageId,
          `❌ *No Balance*\n\nThe agent wallet has no ${fromToken} available to swap.`,
        );
        return;
      }

      if (amount > available) {
        await editStatusMessage(
          ctx,
          chatId,
          statusMessageId,
          `❌ *Insufficient Balance*\n\n` +
            `Requested: ${formatTokenAmount(amount, fromToken)}\n` +
            `Available: ${formatTokenAmount(available, fromToken)}\n\n` +
            `Try a smaller amount, or use the Max/75%/50%/25% buttons in /swap.`,
        );
        return;
      }
    } catch (balanceErr) {
      logger.warn(
        'Balance pre-flight check failed (non-fatal) — proceeding, executeSwapViaCircle will validate on-chain',
        balanceErr,
      );
    }

    const idempotencyKey = `tg_${userId}_${Date.now()}`;

    await editStatusMessage(
      ctx,
      chatId,
      statusMessageId,
      `⏳ Submitting on-chain via Circle MPC wallet...\n\nRoute: ${fromToken} → ${toToken}`,
    );

    // Tracks how far the real on-chain route got, so the catch block below
    // can tell the user (and ops) exactly what state their funds are in if
    // something fails mid-route.
    let finalHopSwapId: string | null = null;
    let lastHopReached = -1;
    let lastHopTotal = 0;

    /**
     * Fires the instant EACH hop's exchange() tx is submitted on-chain.
     * DB write rule: only the final hop creates the automated_swaps row,
     * and circle_tx_id is that hop's real exchangeTxId — never a locally
     * generated id. Errors in here must NEVER escape and abort the swap;
     * AgentExecutor already wraps this call in try/catch on its side, but
     * we keep our own try/catch too so failures here are clearly logged
     * against this hop rather than surfacing as a confusing swap-level error.
     */
    const onExchangeSubmitted = async (event: ExchangeSubmittedEvent) => {
      lastHopReached = event.hopIndex;
      lastHopTotal = event.totalHops;

      logger.info(
        `Hop ${event.hopIndex + 1}/${event.totalHops} submitted: ` +
          `${event.from} → ${event.to} via ${event.poolLabel} | exchangeTxId=${event.exchangeTxId}`,
      );

      const isFinalHop = event.hopIndex === event.totalHops - 1;
      if (!isFinalHop) {
        await editStatusMessage(
          ctx,
          chatId,
          statusMessageId,
          `⏳ Hop ${event.hopIndex + 1}/${event.totalHops} submitted (${event.from} → ${event.to})...\n\nRouting to ${toToken}.`,
        );
        return;
      }

      // Final hop: this exchangeTxId is what the real Circle webhook's
      // transactionHash will match against, so it MUST be what we store.
      const swapId = uuidv4();
      try {
        const { error: insertError } = await supabase.from('automated_swaps').insert({
          id: swapId,
          idempotency_key: idempotencyKey,
          agent_session_id: quota.sessionId,
          initiator: 'telegram',
          from_token: fromToken,
          to_token: toToken,
          from_amount: amount,
          to_amount_expected: null, // real settled amount is filled in after executeSwapViaCircle resolves
          route_path: [fromToken, toToken],
          platform_fee_bps: SWAP_FEES.platformFeeBps,
          agent_fee_amount: (amount * SWAP_FEES.agentFeeBps) / 10000,
          circle_tx_id: event.exchangeTxId,
          status: 'PENDING',
          metadata: {
            telegram_user_id: userId,
            telegram_username: ctx.from?.username,
            chat_id: chatId,
            hop_count: event.totalHops,
            final_hop_pool: event.poolLabel,
          },
        });

        if (insertError) throw insertError;

        finalHopSwapId = swapId;
        logger.success(`Final-hop swap record created: ${swapId} | circle_tx_id=${event.exchangeTxId}`);

        await editStatusMessage(
          ctx,
          chatId,
          statusMessageId,
          `⏳ Final hop submitted on-chain...\n\nTX: \`${event.exchangeTxId.slice(0, 16)}...\`\nWaiting for network confirmation.`,
        );
      } catch (dbErr) {
        // The exchange() call already broadcast on-chain by this point — it
        // cannot be un-submitted. A DB failure here must not throw back
        // through executeSwapViaCircle. Log loudly so a reconciliation job
        // (getTransactionStatus by exchangeTxId) can catch the orphaned tx.
        logger.error(
          `Failed to write final-hop swap record for exchangeTxId=${event.exchangeTxId} — ` +
            `on-chain tx is live but DB row is missing, needs manual reconciliation`,
          dbErr,
        );
      }
    };

    // ── Real on-chain execution — no simulated webhook, no dry run ──────────
    const executor = getAgentExecutor();
    const result = await executor.executeSwapViaCircle({
      walletId: AGENT_WALLET_ID as string,
      tokenIn: fromToken as unknown as SupportedToken,
      tokenOut: toToken as unknown as SupportedToken,
      amountIn: amount,
      idempotencyKey,
      onExchangeSubmitted,
    });

    const amountFormatted = formatTokenAmount(amount, fromToken);
    const lastHop = result.hops[result.hops.length - 1];
    const txHash = (lastHop?.txHash ?? lastHop?.exchangeTxId ?? 'unknown').toString();

    // ── Premium Web3 confirmation: MarkdownV2 + tap-to-copy TX + explorer button ──
    const confirmationText =
      `✅ *Swap Confirmed On\\-Chain*\n\n` +
      `From: ${escapeMarkdownV2(amountFormatted)}\n` +
      `To: ${escapeMarkdownV2(result.finalOutputAmount.toFixed(6))} ${TOKEN_INFO[toToken].emoji} ${escapeMarkdownV2(toToken)}\n` +
      `Hops: ${escapeMarkdownV2(String(result.hops.length))}\n` +
      `Fee: ${escapeMarkdownV2(`$${(swapUsd * (SWAP_FEES.platformFeeBps / 10000)).toFixed(4)}`)}\n\n` +
      `*TX Hash:* ${mono(txHash)}\n` +
      `Status: ⏳ Awaiting Circle webhook confirmation`;

    try {
      await ctx.telegram.editMessageText(chatId, statusMessageId, undefined, confirmationText, {
        parse_mode: 'MarkdownV2',
        ...Markup.inlineKeyboard([Markup.button.url('🌐 View on Arcscan', arcscanTxUrl(txHash))]),
      });
    } catch (err) {
      // Best-effort, same contract as editStatusMessage — a formatting or
      // stale-message edit failure must never take down a completed swap.
      console.warn('[BOT] confirmation edit failed (non-fatal)', err instanceof Error ? err.message : err);
    }

    logger.success(`Swap executed: ${finalHopSwapId ?? '(db row missing — see error above)'}`, {
      fromToken,
      toToken,
      amount,
      usd: swapUsd,
      finalOutputAmount: result.finalOutputAmount,
      hops: result.hops.length,
    });

    // Best-effort: now that we know the real settled output, backfill it
    // onto the row created inside onExchangeSubmitted. This does NOT touch
    // `status` — that field is exclusively owned by the real Circle webhook
    // (see app/api/webhooks/circle-extended/route.ts's handleMatchedSwap()).
    // CORRECTION 2026-07-04: an earlier pass here briefly set
    // status: 'CONFIRMED' directly, reasoning that AgentExecutor already
    // knows the tx confirmed on-chain by this point. That was wrong to do
    // here: route.ts's handleMatchedSwap() guards on
    // `swapRecord.status === 'CONFIRMED' || 'FAILED'` to skip reprocessing
    // an already-terminal swap — if this write beats the real webhook there,
    // the webhook later sees "already settled" and skips writing
    // to_amount_actual (the real settled amount from Circle's own payload,
    // not this method's spot-price estimate), settled_at, and the
    // agent_sessions reconcile step. Reverted; status stays webhook-owned.
    // NOTE: gas_used does NOT live on automated_swaps (confirmed via a live
    // PGRST204 "column not found" error when it was briefly bundled into
    // this same update) — it belongs on extended_transaction_history, which
    // is the table the Dashboard's "Lịch sử giao dịch" page actually reads.
    // See the insert right below for where the real gas figure goes.
    if (finalHopSwapId) {
      const { error: updateError } = await supabase
        .from('automated_swaps')
        .update({ to_amount_expected: result.finalOutputAmount })
        .eq('id', finalHopSwapId);

      if (updateError) {
        logger.warn(`Failed to backfill to_amount_expected for ${finalHopSwapId}`, updateError);
      }

      // Write the real, on-chain-confirmed execution as its own event row
      // into extended_transaction_history — the same table route.ts's
      // webhook handler writes into, and the only table the Dashboard
      // queries. Without this, gas (and everything else about this swap)
      // stays invisible on the Dashboard until/unless a Circle webhook for
      // this circle_tx_id happens to arrive.
      //
      // circle_event_type is deliberately a Kinetix-specific value, NOT one
      // of Circle's own notificationType strings (e.g. "transactions.outbound")
      // — those are reserved for whatever the real webhook later writes for
      // this same automated_swap_id. Since insertHistoryRecord() upserts on
      // (automated_swap_id, circle_event_type), using a distinct value here
      // guarantees this row and the webhook's row(s) coexist rather than
      // colliding or shadowing each other.
      const { error: historyError } = await supabase
        .from('extended_transaction_history')
        .upsert(
          {
            automated_swap_id: finalHopSwapId,
            circle_event_type: 'kinetix.agent_executed',
            circle_tx_hash: lastHop?.txHash ?? null,
            block_height: null, // not currently captured by AgentExecutor — would need a getTransaction() read to add
            from_address: null, // idem — AgentExecutor tracks walletId, not resolved addresses, for the swap's counterparties
            to_address: null,
            token_symbol: toToken,
            raw_amount: result.finalOutputAmount,
            usd_value: toUsdValue(result.finalOutputAmount, toToken),
            // The one field this insert exists for: real gas from Circle's
            // own transaction record (agent-executor.ts's getTransactionStatus()),
            // not an estimate, and specific to this hop's exchange() tx.
            gas_used: lastHop?.gasUsed ?? null,
            downstream_notified: ['kinetix_telegram_bot'],
            raw_payload: {
              source: 'telegram-bot.executeSwapViaCircle',
              idempotencyKey,
              fromToken,
              toToken,
              amount,
              hops: result.hops,
              finalOutputAmount: result.finalOutputAmount,
            } as Record<string, unknown>,
          },
          { onConflict: 'automated_swap_id,circle_event_type', ignoreDuplicates: true },
        );

      if (historyError) {
        logger.warn(`Failed to write extended_transaction_history for ${finalHopSwapId}`, historyError);
      }
    }
  } catch (error) {
    logger.error('Swap command failed', error);

    const isAgentError = error instanceof AgentExecutorError;
    const code = isAgentError ? (error as AgentExecutorError).code : undefined;
    const context = isAgentError ? (error as AgentExecutorError).context : {};

    // ── Map error code → user-friendly message ─────────────────────────────
    //
    // Order matters: check specific codes first, fall back after.
    // All messages use plain text (no parse_mode) because error.message can
    // contain _, *, `, [ from raw on-chain data, which would otherwise break
    // Telegram's Markdown parser.

    let userTitle: string;
    let userBody: string;

    if (code === 'SLIPPAGE_EXCEEDED') {
      userTitle = '⚠️ Swap rejected due to slippage';
      // classifyOnChainFailure() already produced a full user-facing message
      // in error.message — use it directly.
      userBody =
        (error instanceof Error ? error.message : String(error)) +
        '\n\nTip: prices move fast. Try again, or retry with a smaller amount.';
    } else if (code === 'SLIPPAGE_LIKELY') {
      userTitle = '⚠️ Swap may be rejected due to slippage';
      userBody =
        (error instanceof Error ? error.message : String(error)) +
        '\n\nIf this keeps happening, check pool liquidity via /balance.';
    } else if (code === 'INSUFFICIENT_BALANCE') {
      const tokenIn = (context as Record<string, unknown>)['tokenIn'] ?? fromToken;
      const amountIn = (context as Record<string, unknown>)['amountIn'] ?? amount;
      const available = (context as Record<string, unknown>)['available'] ?? '?';
      userTitle = '❌ Insufficient balance';
      userBody =
        `Your wallet doesn't have enough ${tokenIn} to complete this swap.\n\n` +
        `Requested: ${amountIn} ${tokenIn}\n` +
        `Available: ${available} ${tokenIn}\n\n` +
        `Use /balance to check your balance, or top up your wallet on Arc Testnet.`;
    } else if (code === 'V3_HOPS_MISMATCH') {
      userTitle = '❌ Route configuration error';
      userBody =
        `This pool doesn't support the ${fromToken} → ${toToken} direction.\n\n` +
        `This is a system issue, not something on your end. Please contact an admin.`;
    } else if (code === 'HOP_TX_TIMEOUT') {
      userTitle = '⏱ Transaction timed out';
      userBody =
        `The transaction was submitted on-chain but wasn't confirmed within the ` +
        `wait window.\n\nUse /history to check its status. If the swap is sitting ` +
        `in an intermediate token, contact an admin to reconcile it manually.`;
    } else if (code === 'UNVERIFIED_POOL_ADDRESS' || code === 'V3_HOPS_UNCONFIRMED') {
      userTitle = '🔧 Pool not ready yet';
      userBody =
        `The ${fromToken} → ${toToken} pair is still being verified on-chain.\n\n` +
        `Please try again later, or use another pair: USDC↔EURC.`;
    } else if (code === 'GET_DY_READ_ERROR' || code === 'V3_SLOT0_READ_ERROR') {
      userTitle = '📡 Couldn\'t read a price from the pool';
      userBody =
        `Couldn't get an on-chain quote for ${fromToken} → ${toToken} right now.\n\n` +
        `This may be a temporary RPC node issue. Please try again in about 30 seconds.`;
    } else if (code === 'HOP_TX_FAILED') {
      userTitle = '❌ Transaction failed on-chain';
      const rawDetail = error instanceof Error ? error.message : String(error);
      userBody =
        `The swap was rejected by the smart contract.\n\n` +
        `Error code: ${code ?? 'UNKNOWN'}\n` +
        `Technical detail: ${rawDetail.slice(0, 200)}${rawDetail.length > 200 ? '...' : ''}`;
    } else {
      // Generic fallback — forward the raw message, still no parse_mode.
      userTitle = `❌ Swap failed${code ? ` (${code})` : ''}`;
      const rawMessage = error instanceof Error ? error.message : String(error);
      userBody =
        `${rawMessage}\n\n` +
        `Check /history before retrying — if a hop already reached the network, ` +
        `funds may currently sit in an intermediate token.`;
    }

    // ── Send to Telegram (plain text, no parse_mode) ────────────────────────
    await ctx
      .reply(`${userTitle}\n\n${userBody}`)
      .catch((replyErr) => logger.error('Failed to send failure notice', replyErr));
  }
}

/**
 * /swap - Execute a swap
 *
 * Two entry points into the same performSwap() core:
 *   • `/swap 1 USDC to cirBTC` — legacy one-shot text command, kept for
 *     power users and for scripted/automated callers.
 *   • bare `/swap` — shows every valid pool as one button each
 *     (USDC→EURC, EURC→USDC, USDC→cirBTC, ...). Tapping a pool pins
 *     fromToken+toToken and goes straight to the amount step — there is
 *     no separate "pick FROM, then pick TO" screen.
 */
bot.command('swap', async (ctx) => {
  const logger = new BotLogger('SWAP');
  const userId = ctx.from?.id;
  const commandText = ctx.payload?.trim();

  // Bare "/swap" with no arguments → show the pool picker.
  if (!commandText) {
    const pools = listSwapPools();

    await ctx.reply(
      '🔁 *New Swap*\n\nSelect a pool to swap:',
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard(
          pools.map((p) =>
            Markup.button.callback(
              `${TOKEN_INFO[p.from].emoji} ${p.from} → ${TOKEN_INFO[p.to].emoji} ${p.to}`,
              `swap_pool:${p.from}:${p.to}`,
            ),
          ),
          { columns: 2 },
        ),
      },
    );
    // No wizard state yet — it's only created once a pool is actually
    // picked (see swap_pool below), so stray amount-looking text sent
    // before that has nothing to attach to and is correctly ignored.
    return;
  }

  // Legacy one-shot form: "/swap 1 USDC to cirBTC"
  logger.info(`User ${userId} swap command: ${commandText}`);
  const processingMsg = await ctx.reply('🔄 Processing your swap...');

  const parsed = parseSwapCommand(commandText);
  if (!parsed) {
    await editStatusMessage(ctx, ctx.chat!.id, processingMsg.message_id, `❌ *Parse Error*\n\nCouldn't parse your command.\n\nFormat: \`/swap 1 USDC to cirBTC\``);
    return;
  }

  await performSwap(ctx, {
    userId,
    chatId: ctx.chat!.id,
    statusMessageId: processingMsg.message_id,
    amount: parsed.amount,
    fromToken: parsed.fromToken,
    toToken: parsed.toToken,
  });
});

// ── /swap Wizard: Inline Keyboard Callbacks ──────────────────────────────────

/**
 * User tapped a pool button (e.g. "USDC → EURC"). Pins fromToken+toToken
 * for this chat and immediately asks for the amount, with quick preset
 * buttons (Max / 25% / 50% / 75% of the agent wallet's current balance of
 * the source token).
 */
bot.action(/^swap_pool:(\w+):(\w+)$/, async (ctx) => {
  const logger = new BotLogger('SWAP_WIZARD');
  const chatId = ctx.chat?.id;
  const fromToken = ctx.match[1] as TokenSymbol;
  const toToken = ctx.match[2] as TokenSymbol;

  if (!chatId || !ctx.from) {
    await ctx.answerCbQuery();
    return;
  }

  if (!isValidSwapPair(fromToken, toToken)) {
    await ctx.answerCbQuery('That pool is no longer available.', { show_alert: true });
    return;
  }

  swapWizards.set(chatId, {
    fromToken,
    toToken,
    messageId: ctx.callbackQuery!.message!.message_id,
    userId: ctx.from.id,
    startedAt: Date.now(),
  });

  try {
    await ctx.editMessageText(
      `🔁 *New Swap*\n\n` +
        `${TOKEN_INFO[fromToken].emoji} ${fromToken} → ${TOKEN_INFO[toToken].emoji} ${toToken}\n\n` +
        `Please enter the amount you want to swap:`,
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard(
          [
            Markup.button.callback('Max', 'swap_preset:max'),
            Markup.button.callback('25%', 'swap_preset:25'),
            Markup.button.callback('50%', 'swap_preset:50'),
            Markup.button.callback('75%', 'swap_preset:75'),
          ],
          { columns: 4 },
        ),
      },
    );
  } catch (err) {
    logger.warn('Failed to edit message for amount step', err);
  }

  await ctx.answerCbQuery();
});

/**
 * Preset shortcut: Max / 25% / 50% / 75% of the agent wallet's current
 * balance of the source token, in lieu of typing a number.
 */
bot.action(/^swap_preset:(max|25|50|75)$/, async (ctx) => {
  const logger = new BotLogger('SWAP_WIZARD');
  const chatId = ctx.chat?.id;
  const preset = ctx.match[1];
  const wizard = chatId ? swapWizards.get(chatId) : undefined;

  if (!chatId || !wizard) {
    await ctx.answerCbQuery('This swap flow has expired — start again with /swap', { show_alert: true });
    return;
  }

  await ctx.answerCbQuery('Fetching balance...');

  try {
    const executor = getAgentExecutor();
    const balances = await executor.getWalletBalances(AGENT_WALLET_ID as string);
    const match = balances.find((b) => b.token === wizard.fromToken);
    const available = match?.amount ?? 0;

    if (available <= 0) {
      await editStatusMessage(ctx, chatId, wizard.messageId, `❌ *No Balance*\n\nThe agent wallet has no ${wizard.fromToken} available to swap.`);
      swapWizards.delete(chatId);
      return;
    }

    const fraction = preset === 'max' ? 1 : parseInt(preset, 10) / 100;
    const amount = available * fraction;

    swapWizards.delete(chatId);
    await performSwap(ctx, {
      userId: wizard.userId,
      chatId,
      statusMessageId: wizard.messageId,
      amount,
      fromToken: wizard.fromToken,
      toToken: wizard.toToken,
    });
  } catch (err) {
    logger.error('Failed to resolve preset amount', err);
    await editStatusMessage(ctx, chatId, wizard.messageId, `❌ Failed to fetch wallet balance for the preset. Please try /swap again or type an exact amount.`);
  }
});

/**
 * Free-text amount entry. Only intercepts messages while this chat has a
 * pool already pinned (fromToken+toToken set by swap_pool above) — every
 * other message passes through untouched (in particular, this must never
 * swallow commands).
 */
bot.on('text', async (ctx, next) => {
  const text = ctx.message.text;
  if (text.startsWith('/')) return next();

  const chatId = ctx.chat.id;
  const wizard = swapWizards.get(chatId);
  if (!wizard) {
    return next();
  }

  const amount = parseLocalizedAmount(text);
  if (amount === null) {
    await ctx.reply('❌ That doesn\'t look like a valid amount. Please enter a number, e.g. `1.5` or `1,5`.', { parse_mode: 'Markdown' });
    return;
  }

  swapWizards.delete(chatId);
  await performSwap(ctx, {
    userId: wizard.userId,
    chatId,
    statusMessageId: wizard.messageId,
    amount,
    fromToken: wizard.fromToken,
    toToken: wizard.toToken,
  });
});

// ── Helper Functions ──────────────────────────────────────────────────────────

/**
 * Parse /swap command
 * Input: "1 USDC to cirBTC"
 * Output: { amount: 1, fromToken: 'USDC', toToken: 'cirBTC' }
 */
function parseSwapCommand(input: string): ParsedSwapCommand | null {
  try {
    // Match pattern: NUMBER TOKEN to TOKEN
    const regex = /^([\d.]+)\s+(\w+)\s+to\s+(\w+)$/i;
    const match = input.match(regex);

    if (!match) return null;

    const amount = parseFloat(match[1]);
    const fromTokenStr = match[2];
    const toTokenStr = match[3];

    if (isNaN(amount) || amount <= 0) return null;

    const fromToken = parseToken(fromTokenStr);
    const toToken = parseToken(toTokenStr);

    if (!fromToken || !toToken) return null;

    return { amount, fromToken, toToken };
  } catch {
    return null;
  }
}

/**
 * Get bot quota from database
 */
async function getBotQuota(): Promise<SessionQuota> {
  const { data, error } = await supabase
    .from('agent_sessions')
    .select('id, max_swap_usd, daily_limit_usd, used_today_usd')
    .eq('agent_id', AGENT_ID)
    .single();

  if (error || !data) {
    throw new Error(`Failed to fetch quota: ${error?.message}`);
  }

  return {
    sessionId: data.id,
    maxSwapUsd: data.max_swap_usd,
    dailyLimitUsd: data.daily_limit_usd,
    usedTodayUsd: data.used_today_usd,
    remainingUsd: data.daily_limit_usd - data.used_today_usd,
  };
}

/**
 * Create ASCII progress bar
 */
function createProgressBar(percent: number): string {
  const filled = Math.round(percent / 5);
  const empty = 20 - filled;
  return `[${'█'.repeat(filled)}${'░'.repeat(empty)}]`;
}

// ── Bot Launch ────────────────────────────────────────────────────────────────

/**
 * Start polling (for development)
 * For production, use webhook instead
 */
export async function launchTelegramBot() {
  const logger = new BotLogger('LAUNCH');

  try {
    logger.info('Starting Telegram bot...');

    // Test bot connection
    const botInfo = await bot.telegram.getMe();
    logger.success(`Bot connected: @${botInfo.username}`);

    // Start polling
    bot.launch();
    logger.success('Bot polling started');

    // Handle graceful shutdown
    process.once('SIGINT', () => bot.stop('SIGINT'));
    process.once('SIGTERM', () => bot.stop('SIGTERM'));
  } catch (error) {
    logger.error('Failed to launch bot', error);
    throw error;
  }
}

/**
 * Webhook handler (for production)
 */
export async function handleTelegramWebhook(body: any) {
  try {
    await bot.handleUpdate(body);
  } catch (error) {
    console.error('Webhook error:', error);
  }
}

export default bot;
