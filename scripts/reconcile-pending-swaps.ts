/**
 * scripts/reconcile-pending-swaps.ts
 * ═══════════════════════════════════════════════════════════════════════════════
 * ONE-OFF / CRON RECONCILIATION SCRIPT
 *
 * Problem this solves:
 *   AgentExecutor confirms a swap on-chain (it has a real txHash and a real
 *   settled output amount from Circle's own broadcast response) and logs
 *   success. The `automated_swaps` row for that swap, however, only ever
 *   transitions out of 'PENDING' when Circle's webhook (app/api/circle/webhook
 *   -> route.ts) POSTs an event back to us. If that webhook never arrives —
 *   most commonly because the webhook endpoint was pointed at
 *   `http://localhost:3001/...`, which is not reachable from the public
 *   internet, so Circle/AWS SNS had nothing to deliver to — the row stays
 *   'PENDING' forever, even though the trade completed successfully.
 *
 * What this script does:
 *   1. Selects `automated_swaps` rows still in 'PENDING' (optionally only
 *      ones older than a given age, so it doesn't race a webhook that's
 *      simply a few seconds late).
 *   2. For each row, asks Circle directly for the real transaction status via
 *      AgentExecutor.getTransactionStatus(circle_tx_id) — the same method
 *      agent-executor.ts's own doc comment describes as existing exactly for
 *      this reconciliation purpose (GET /v1/w3s/transactions/{id}).
 *   3. Updates `status` / `settled_at` / `to_amount_actual` accordingly.
 *
 * Safety:
 *   - The update is conditioned on `status = 'PENDING'` at write time (not
 *     just at read time), matching the same terminal-state guard route.ts's
 *     handleMatchedSwap() uses. If the real webhook arrives and confirms the
 *     row in between this script's read and write, the write becomes a
 *     no-op instead of clobbering data the webhook already wrote (e.g. the
 *     webhook's `to_amount_actual` is the authoritative settled amount from
 *     Circle's own event payload; this script's value is a same-source read
 *     via a different endpoint, but the webhook should still win any race).
 *   - --dry-run prints what WOULD change without writing anything.
 *   - Never marks a row FAILED based on a network/API error talking to
 *     Circle — only based on Circle explicitly reporting the transaction's
 *     state as failed/cancelled/denied. A transient fetch error just skips
 *     that row for this run.
 *
 * Usage:
 *   npx tsx scripts/reconcile-pending-swaps.ts
 *   npx tsx scripts/reconcile-pending-swaps.ts --dry-run
 *   npx tsx scripts/reconcile-pending-swaps.ts --older-than-minutes=5
 *   npx tsx scripts/reconcile-pending-swaps.ts --tx-id=b533da6d-0540-5a95-b73e-c1b6348f2594
 *
 * Required env (same ones the app already needs — load via your normal
 * .env.local, e.g. `npx tsx -r dotenv/config scripts/reconcile-pending-swaps.ts`):
 *   NEXT_PUBLIC_SUPABASE_URL
 *   SUPABASE_SERVICE_ROLE_KEY
 *   CIRCLE_API_KEY
 *   CIRCLE_ENTITY_SECRET
 *   CIRCLE_WALLET_SET_ID
 *   (anything else AgentExecutor's constructor already requires)
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import { createClient } from '@supabase/supabase-js';
import { getAgentExecutor } from '../lib/circle/agent-executor';

// ── CLI args ─────────────────────────────────────────────────────────────────

interface CliOptions {
  dryRun: boolean;
  olderThanMinutes: number;
  singleTxId?: string;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = { dryRun: false, olderThanMinutes: 10 };

  for (const arg of argv) {
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg.startsWith('--older-than-minutes=')) {
      const value = Number(arg.split('=')[1]);
      if (!Number.isFinite(value) || value < 0) {
        throw new Error(`Invalid --older-than-minutes value: ${arg}`);
      }
      opts.olderThanMinutes = value;
    } else if (arg.startsWith('--tx-id=')) {
      opts.singleTxId = arg.split('=')[1];
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: reconcile-pending-swaps.ts [options]',
          '',
          '  --dry-run                    Preview changes without writing to the DB',
          '  --older-than-minutes=<N>     Only reconcile rows pending longer than N minutes (default: 10)',
          '  --tx-id=<circle_tx_id>       Reconcile a single specific circle_tx_id only',
          '  --help                       Show this help text',
        ].join('\n'),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}. Run with --help for usage.`);
    }
  }

  return opts;
}

// ── Supabase client ──────────────────────────────────────────────────────────

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required env var: ${name}`);
  }
  return value;
}

const supabase = createClient(
  requireEnv('NEXT_PUBLIC_SUPABASE_URL'),
  requireEnv('SUPABASE_SERVICE_ROLE_KEY'),
  { auth: { persistSession: false, autoRefreshToken: false } },
);

// ── Row shape (only the columns this script touches) ────────────────────────

interface PendingSwapRow {
  id: string;
  circle_tx_id: string;
  status: string;
  created_at: string;
  from_amount?: number | null;
  to_amount_expected?: number | null;
  to_amount_actual?: number | null;
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function fetchPendingRows(opts: CliOptions): Promise<PendingSwapRow[]> {
  let query = supabase
    .from('automated_swaps')
    .select('id, circle_tx_id, status, created_at, from_amount, to_amount_expected, to_amount_actual')
    .eq('status', 'PENDING')
    .not('circle_tx_id', 'is', null)
    .order('created_at', { ascending: true });

  if (opts.singleTxId) {
    query = query.eq('circle_tx_id', opts.singleTxId);
  } else if (opts.olderThanMinutes > 0) {
    const cutoff = new Date(Date.now() - opts.olderThanMinutes * 60_000).toISOString();
    query = query.lte('created_at', cutoff);
  }

  const { data, error } = await query;
  if (error) {
    throw new Error(`Failed to fetch pending automated_swaps rows: ${error.message}`);
  }
  return (data ?? []) as PendingSwapRow[];
}

async function reconcileRow(
  row: PendingSwapRow,
  opts: CliOptions,
): Promise<'confirmed' | 'failed' | 'still-pending' | 'skipped-error'> {
  const executor = getAgentExecutor();

  let result: Awaited<ReturnType<typeof executor.getTransactionStatus>>;
  try {
    result = await executor.getTransactionStatus(row.circle_tx_id);
  } catch (err) {
    console.error(
      `  ✗ Failed to fetch Circle status for automated_swaps.id=${row.id} ` +
        `(circle_tx_id=${row.circle_tx_id}): ${(err as Error).message}. Skipping this row for now.`,
    );
    return 'skipped-error';
  }

  console.log(
    `  → circle_tx_id=${row.circle_tx_id} | Circle status=${result.status} (raw=${result.circleState}) | ` +
      `txHash=${result.txHash ?? 'n/a'} | outputAmount=${result.outputAmount ?? 'n/a'}`,
  );

  if (result.status === 'CONFIRMED') {
    const settledAt = new Date().toISOString();
    const toAmountActual = result.outputAmount ?? row.to_amount_expected ?? null;

    if (opts.dryRun) {
      console.log(
        `  [DRY RUN] Would set status=CONFIRMED, settled_at=${settledAt}, to_amount_actual=${toAmountActual}`,
      );
      return 'confirmed';
    }

    // Conditioned on status still being PENDING at write time, so a webhook
    // that landed in the meantime always wins this race rather than being
    // overwritten by this script's read.
    const { data: updatedRows, error: updateError } = await supabase
      .from('automated_swaps')
      .update({
        status: 'CONFIRMED',
        settled_at: settledAt,
        to_amount_actual: toAmountActual,
      })
      .eq('id', row.id)
      .eq('status', 'PENDING')
      .select('id');

    if (updateError) {
      console.error(`  ✗ Failed to update automated_swaps.id=${row.id} to CONFIRMED: ${updateError.message}`);
      return 'skipped-error';
    }
    if (!updatedRows || updatedRows.length === 0) {
      console.log(`  ⚠ automated_swaps.id=${row.id} was no longer PENDING at write time — left untouched (webhook likely won the race).`);
      return 'still-pending';
    }
    console.log(`  ✓ automated_swaps.id=${row.id} → CONFIRMED (settled_at=${settledAt})`);
    return 'confirmed';
  }

  if (result.status === 'FAILED') {
    const settledAt = new Date().toISOString();

    if (opts.dryRun) {
      console.log(`  [DRY RUN] Would set status=FAILED, settled_at=${settledAt}`);
      return 'failed';
    }

    const { data: updatedRows, error: updateError } = await supabase
      .from('automated_swaps')
      .update({
        status: 'FAILED',
        settled_at: settledAt,
      })
      .eq('id', row.id)
      .eq('status', 'PENDING')
      .select('id');

    if (updateError) {
      console.error(`  ✗ Failed to update automated_swaps.id=${row.id} to FAILED: ${updateError.message}`);
      return 'skipped-error';
    }
    if (!updatedRows || updatedRows.length === 0) {
      console.log(`  ⚠ automated_swaps.id=${row.id} was no longer PENDING at write time — left untouched.`);
      return 'still-pending';
    }
    console.log(`  ✓ automated_swaps.id=${row.id} → FAILED (settled_at=${settledAt})`);
    return 'failed';
  }

  // SUBMITTED (Circle's own in-flight states) — genuinely still pending on
  // Circle's side too, not something this script should touch.
  console.log(`  … automated_swaps.id=${row.id} is still in-flight on Circle's side (status=${result.status}). Leaving as PENDING.`);
  return 'still-pending';
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  console.log('[reconcile-pending-swaps] Starting reconciliation run');
  console.log(`  dryRun=${opts.dryRun} olderThanMinutes=${opts.olderThanMinutes} singleTxId=${opts.singleTxId ?? '(none)'}`);

  const rows = await fetchPendingRows(opts);
  console.log(`[reconcile-pending-swaps] Found ${rows.length} PENDING row(s) to check\n`);

  const tally = { confirmed: 0, failed: 0, 'still-pending': 0, 'skipped-error': 0 };

  for (const row of rows) {
    console.log(`Checking automated_swaps.id=${row.id} (created_at=${row.created_at})`);
    const outcome = await reconcileRow(row, opts);
    tally[outcome] += 1;

    // Small delay between Circle API calls to stay well under rate limits
    // when reconciling a large backlog.
    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  console.log('\n[reconcile-pending-swaps] Done');
  console.log(
    `  confirmed=${tally.confirmed} failed=${tally.failed} ` +
      `still-pending=${tally['still-pending']} skipped-error=${tally['skipped-error']}`,
  );

  if (tally['skipped-error'] > 0) {
    console.log(
      '  Note: some rows were skipped due to fetch/update errors — rerun the script ' +
        'to retry those specifically, they were left untouched.',
    );
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[reconcile-pending-swaps] Fatal error:', err);
    process.exit(1);
  });
