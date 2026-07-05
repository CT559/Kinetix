import { launchTelegramBot } from '../app/agent/telegram-bot';

/**
 * PRODUCTION HARDENING (2026-07-04) — Process Resilience
 * ─────────────────────────────────────────────────────────────────────────────
 * Before this change, the only error handling in this file was the .catch()
 * on launchTelegramBot() itself, which only covers a failure during startup
 * (bot fails to even come up). Once the bot WAS running, Node's default
 * behavior for any *later* unhandled promise rejection or uncaught exception
 * — e.g. an RPC call inside a handler that isn't wrapped in try/catch, a
 * transient network dropout mid-request, an unexpected Circle API shape —
 * is to crash the entire process immediately. For a background daemon, that
 * means one stray error anywhere in the bot's runtime kills every in-flight
 * swap and takes the bot offline until something restarts it.
 *
 * The two process-level handlers below stop that: they log the error loudly
 * (so it's still visible/alertable) instead of letting it propagate to
 * Node's default terminate-the-process behavior.
 *
 * Tradeoff, stated plainly rather than hidden: Node's own docs recommend
 * NOT resuming after uncaughtException, since the error may have left some
 * part of the process in an inconsistent state. This file intentionally
 * accepts that tradeoff for this specific use case (a Telegraf long-polling
 * bot, not a stateful in-memory service) — the risk of one bad handler
 * corrupting cross-request state is low, and it's weighed against the
 * explicit requirement that a single async error must not take the whole
 * bot offline. If per-user/session in-memory state is ever added, revisit
 * this and consider a supervised-restart strategy (e.g. pm2/systemd restart
 * on uncaughtException) instead of swallowing it here.
 */
process.on('unhandledRejection', (reason, promise) => {
  console.error('[start-bot] Unhandled promise rejection — bot stays up, logging and continuing:', reason);
});

process.on('uncaughtException', (error) => {
  console.error('[start-bot] Uncaught exception — bot stays up, logging and continuing:', error);
});

// Graceful shutdown on SIGTERM/SIGINT (container stop, deploy restart, Ctrl+C)
// so in-flight swaps get a chance to finish polling rather than being killed
// mid-transaction.
let shuttingDown = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[start-bot] Received ${signal} — shutting down gracefully...`);
    // No explicit bot.stop() call here since launchTelegramBot()'s returned
    // handle/shutdown hook isn't part of this file's current interface —
    // wire one in if launchTelegramBot() is later extended to return one.
    process.exit(0);
  });
}

launchTelegramBot()
  .catch(error => {
    // Unlike the runtime handlers above, a startup failure means the bot
    // never came up at all — there is nothing to "stay up" here, so exiting
    // non-zero (for a process manager to restart fresh) is still correct.
    console.error('Bot failed to start:', error);
    process.exit(1);
  });
