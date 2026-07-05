/**
 * app/api/admin/reconcile/route.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Kinetix — Reconciliation Job (bọc an toàn cho webhook)
 *
 * PASS 1 — Status transition:
 *   Swap còn PENDING/ROUTING/SUBMITTED/RETRYING quá lâu → hỏi Circle trực tiếp
 *   qua AgentExecutor.getTransactionStatus() → update automated_swaps.status.
 *
 * PASS 2 — Hash/amount backfill: [MỚI]
 *   Một số swap đã CONFIRMED/FAILED (vd: do script agent-executor-v3.mjs tự
 *   poll và update status trực tiếp vào DB — KHÔNG qua webhook), nhưng dòng
 *   extended_transaction_history của swap đó vẫn là bản ghi cũ lúc event
 *   `transactions.outbound` bắn về — thời điểm đó Circle chưa gửi txHash lẫn
 *   amounts (đây là behavior đúng của Circle, xem brief mục 6). Kết quả:
 *   Dashboard hiện đúng "Confirmed" nhưng Tx Hash trống, Số lượng/USD = 0.
 *   → Pass này tìm các dòng history còn thiếu circle_tx_hash mà swap liên kết
 *     đã ở trạng thái CONFIRMED/FAILED, hỏi Circle lấy hash/amount thật, rồi
 *     UPDATE ngay dòng history đó (không insert dòng mới — tránh nhân đôi
 *     record cho cùng 1 giao dịch trên Dashboard).
 *
 * Dùng chung getSupabaseAdmin() (lib/supabase-admin.ts) và getAgentExecutor()
 * (lib/circle/agent-executor.ts) — không tạo client riêng.
 *
 * CÁCH DÙNG:
 *   - Gọi thủ công:  GET/POST /api/admin/reconcile   (header x-admin-secret)
 *   - Gọi định kỳ:    Vercel Cron → POST mỗi 1-2 phút (mẫu vercel.json cuối file)
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase-admin';
import { getAgentExecutor, type SwapStatus } from '@/lib/circle/agent-executor';

// ── Config ───────────────────────────────────────────────────────────────────

const STALE_AFTER_MS = 90 * 1000; // 90s — chỉ áp dụng cho Pass 1
const MAX_STATUS_SWAPS_PER_RUN = 25;
const MAX_BACKFILL_ROWS_PER_RUN = 25;

const RECONCILE_SECRET = process.env.RECONCILE_SECRET;

// ── Types ────────────────────────────────────────────────────────────────────

interface StaleSwapRow {
  id: string;
  agent_session_id: string | null;
  from_token: string;
  to_token: string;
  from_amount: number;
  status: SwapStatus;
  circle_tx_id: string | null;
  metadata: Record<string, unknown> | null;
  updated_at: string;
}

interface TerminalSwapRow {
  id: string;
  status: 'CONFIRMED' | 'FAILED';
  circle_tx_id: string | null;
  to_token: string;
  from_token: string;
  from_amount: number;
}

interface IncompleteHistoryRow {
  id: string;
  automated_swap_id: string;
  circle_event_type: string;
}

const rates: Record<string, number> = { USDC: 1.0, EURC: 1.08, cirBTC: 67_000 };
function estimateUsdValue(amount: number, tokenSymbol: string): number {
  return (rates[tokenSymbol.toUpperCase()] ?? 1.0) * amount;
}

function log(level: 'INFO' | 'WARN' | 'ERROR', msg: string, meta?: Record<string, unknown>) {
  const line = `[${new Date().toISOString()}] [Reconcile] [${level}] ${msg}${meta ? ' | ' + JSON.stringify(meta) : ''}`;
  if (level === 'ERROR') console.error(line);
  else if (level === 'WARN') console.warn(line);
  else console.log(line);
}

// ── PASS 1: Status transition cho swap còn đang bay ──────────────────────────

async function reconcileStatusTransition(swap: StaleSwapRow): Promise<{
  swapId: string;
  result: 'confirmed' | 'failed' | 'still_pending' | 'error';
  detail?: string;
}> {
  const supabase = getSupabaseAdmin();

  if (!swap.circle_tx_id) {
    return { swapId: swap.id, result: 'still_pending', detail: 'no_circle_tx_id_yet' };
  }

  const executor = getAgentExecutor();
  let statusResult: Awaited<ReturnType<typeof executor.getTransactionStatus>>;
  try {
    statusResult = await executor.getTransactionStatus(swap.circle_tx_id);
  } catch (err) {
    log('WARN', `getTransactionStatus failed for swap ${swap.id}`, {
      circleTxId: swap.circle_tx_id,
      error: (err as Error).message,
    });
    return { swapId: swap.id, result: 'error', detail: (err as Error).message };
  }

  if (statusResult.status !== 'CONFIRMED' && statusResult.status !== 'FAILED') {
    return { swapId: swap.id, result: 'still_pending', detail: statusResult.circleState };
  }

  const now = new Date().toISOString();
  const updatePayload: Record<string, unknown> = {
    status: statusResult.status,
    settled_at: now,
    updated_at: now,
    metadata: {
      ...(swap.metadata ?? {}),
      reconciled_via: 'poll_job',
      reconciled_at: now,
      circle_state_at_reconcile: statusResult.circleState,
    },
  };
  if (statusResult.outputAmount !== undefined) updatePayload.to_amount_actual = statusResult.outputAmount;
  if (statusResult.status === 'FAILED' && statusResult.errorReason) {
    updatePayload.last_error = statusResult.errorReason;
  }

  const { error: updateError } = await supabase
    .from('automated_swaps')
    .update(updatePayload)
    .eq('id', swap.id)
    .in('status', ['PENDING', 'ROUTING', 'SUBMITTED', 'RETRYING']);

  if (updateError) {
    log('ERROR', `Failed to update automated_swaps ${swap.id}`, { error: updateError.message });
    return { swapId: swap.id, result: 'error', detail: updateError.message };
  }

  // Ghi/enrich dòng history luôn trong cùng lượt này (tái dùng logic Pass 2)
  await upsertHistoryFromCircleStatus({
    swapId: swap.id,
    tokenSymbol: swap.to_token || swap.from_token || 'USDC',
    fallbackAmount: swap.from_amount,
    statusResult,
  });

  log('INFO', `✓ [Pass 1] Reconciled swap ${swap.id} → ${statusResult.status}`, {
    circleTxId: swap.circle_tx_id,
    circleState: statusResult.circleState,
  });

  return { swapId: swap.id, result: statusResult.status === 'CONFIRMED' ? 'confirmed' : 'failed' };
}

// ── Helper dùng chung: update dòng history hiện có bằng dữ liệu thật từ Circle ─

async function upsertHistoryFromCircleStatus(params: {
  swapId: string;
  tokenSymbol: string;
  fallbackAmount: number;
  statusResult: Awaited<ReturnType<ReturnType<typeof getAgentExecutor>['getTransactionStatus']>>;
  /** Nếu đã biết sẵn id của dòng history cần update (Pass 2), truyền vào để UPDATE thay vì tìm lại. */
  existingHistoryRowId?: string;
}): Promise<void> {
  const supabase = getSupabaseAdmin();
  const { swapId, tokenSymbol, fallbackAmount, statusResult, existingHistoryRowId } = params;

  const rawAmount = statusResult.outputAmount ?? fallbackAmount ?? 0;
  const usdValue = estimateUsdValue(rawAmount, tokenSymbol);

  const enrichedFields = {
    circle_tx_hash: statusResult.txHash ?? null,
    block_height: statusResult.blockHeight ?? null,
    token_symbol: tokenSymbol,
    raw_amount: rawAmount,
    usd_value: usdValue,
    gas_used: statusResult.gasUsed ?? null,
    downstream_notified: ['reconcile_poll_job'],
    raw_payload: statusResult.rawResponse,
  };

  if (existingHistoryRowId) {
    // ── PASS 2 path: UPDATE ngay dòng cũ — không tạo dòng mới, tránh nhân đôi ─
    const { error } = await supabase
      .from('extended_transaction_history')
      .update(enrichedFields)
      .eq('id', existingHistoryRowId);

    if (error) {
      log('WARN', `Failed to backfill history row ${existingHistoryRowId}`, { error: error.message });
    } else {
      log('INFO', `✓ [Pass 2] Backfilled history row ${existingHistoryRowId}`, {
        swapId, txHash: statusResult.txHash, rawAmount,
      });
    }
    return;
  }

  // ── PASS 1 path: chưa chắc đã có dòng history nào chứa hash thật cho swap
  // này. Ưu tiên UPDATE dòng cũ (thường là "transactions.outbound") nếu có,
  // thay vì insert thêm — giữ đúng 1 dòng / 1 giao dịch trên Dashboard.
  const { data: existingRows, error: findErr } = await supabase
    .from('extended_transaction_history')
    .select('id, circle_tx_hash')
    .eq('automated_swap_id', swapId)
    .order('received_at', { ascending: true })
    .limit(1);

  if (findErr) {
    log('WARN', `Failed to look up history row for swap ${swapId}`, { error: findErr.message });
    return;
  }

  if (existingRows && existingRows.length > 0) {
    const { error } = await supabase
      .from('extended_transaction_history')
      .update(enrichedFields)
      .eq('id', existingRows[0].id);
    if (error) {
      log('WARN', `Failed to enrich history row for swap ${swapId}`, { error: error.message });
    }
    return;
  }

  // Không có dòng history nào tồn tại trước đó (hiếm) → insert mới, dùng
  // event type synthetic để không đụng UNIQUE constraint thật của webhook.
  const syntheticEventType =
    statusResult.status === 'CONFIRMED'
      ? 'transactions.confirmed.reconciled'
      : 'transactions.failed.reconciled';

  const { error: insertErr } = await supabase
    .from('extended_transaction_history')
    .upsert(
      { automated_swap_id: swapId, circle_event_type: syntheticEventType, ...enrichedFields },
      { onConflict: 'automated_swap_id,circle_event_type', ignoreDuplicates: true },
    );
  if (insertErr) {
    log('WARN', `Failed to insert fallback history row for swap ${swapId}`, { error: insertErr.message });
  }
}

// ── PASS 2: Backfill hash/amount cho swap đã terminal nhưng history còn thiếu hash ─

async function runBackfillPass(): Promise<{
  checked: number;
  backfilled: number;
  stillMissing: number;
  errors: number;
}> {
  const supabase = getSupabaseAdmin();

  // Bước 1: tìm dòng history còn thiếu circle_tx_hash, có link tới 1 swap.
  const { data: incompleteRows, error: incompleteErr } = await supabase
    .from('extended_transaction_history')
    .select('id, automated_swap_id, circle_event_type')
    .is('circle_tx_hash', null)
    .not('automated_swap_id', 'is', null)
    .order('received_at', { ascending: false })
    .limit(MAX_BACKFILL_ROWS_PER_RUN)
    .returns<IncompleteHistoryRow[]>();

  if (incompleteErr) {
    log('ERROR', 'Failed to fetch incomplete history rows', { error: incompleteErr.message });
    return { checked: 0, backfilled: 0, stillMissing: 0, errors: 1 };
  }
  if (!incompleteRows || incompleteRows.length === 0) {
    return { checked: 0, backfilled: 0, stillMissing: 0, errors: 0 };
  }

  const swapIds = Array.from(new Set(incompleteRows.map((r) => r.automated_swap_id)));

  // Bước 2: trong số đó, chỉ giữ swap đã CONFIRMED/FAILED và có circle_tx_id
  // (mới đủ điều kiện hỏi Circle để lấy hash thật).
  const { data: terminalSwaps, error: swapsErr } = await supabase
    .from('automated_swaps')
    .select('id, status, circle_tx_id, to_token, from_token, from_amount')
    .in('id', swapIds)
    .in('status', ['CONFIRMED', 'FAILED'])
    .not('circle_tx_id', 'is', null)
    .returns<TerminalSwapRow[]>();

  if (swapsErr) {
    log('ERROR', 'Failed to fetch terminal swaps for backfill', { error: swapsErr.message });
    return { checked: 0, backfilled: 0, stillMissing: 0, errors: 1 };
  }
  if (!terminalSwaps || terminalSwaps.length === 0) {
    return { checked: incompleteRows.length, backfilled: 0, stillMissing: incompleteRows.length, errors: 0 };
  }

  const swapById = new Map(terminalSwaps.map((s) => [s.id, s]));
  const executor = getAgentExecutor();

  let backfilled = 0;
  let stillMissing = 0;
  let errors = 0;

  for (const historyRow of incompleteRows) {
    const swap = swapById.get(historyRow.automated_swap_id);
    if (!swap || !swap.circle_tx_id) {
      stillMissing += 1; // swap chưa terminal hoặc chưa có circle_tx_id — bỏ qua vòng này
      continue;
    }

    try {
      const statusResult = await executor.getTransactionStatus(swap.circle_tx_id);

      if (!statusResult.txHash) {
        // Circle vẫn chưa trả hash (hiếm khi đã CONFIRMED mà thiếu hash) — thử lại vòng sau.
        stillMissing += 1;
        continue;
      }

      await upsertHistoryFromCircleStatus({
        swapId: swap.id,
        tokenSymbol: swap.to_token || swap.from_token || 'USDC',
        fallbackAmount: swap.from_amount,
        statusResult,
        existingHistoryRowId: historyRow.id,
      });
      backfilled += 1;
    } catch (err) {
      log('WARN', `Backfill failed for swap ${swap.id}`, { error: (err as Error).message });
      errors += 1;
    }
  }

  return { checked: incompleteRows.length, backfilled, stillMissing, errors };
}

// ── Handler chung ────────────────────────────────────────────────────────────

async function runReconcile(): Promise<NextResponse> {
  const supabase = getSupabaseAdmin();

  // ── Pass 1: status transition ─────────────────────────────────────────────
  const cutoff = new Date(Date.now() - STALE_AFTER_MS).toISOString();
  const { data: staleSwaps, error: fetchError } = await supabase
    .from('automated_swaps')
    .select('id, agent_session_id, from_token, to_token, from_amount, status, circle_tx_id, metadata, updated_at')
    .in('status', ['PENDING', 'ROUTING', 'SUBMITTED', 'RETRYING'])
    .not('circle_tx_id', 'is', null)
    .lt('updated_at', cutoff)
    .order('updated_at', { ascending: true })
    .limit(MAX_STATUS_SWAPS_PER_RUN)
    .returns<StaleSwapRow[]>();

  if (fetchError) {
    log('ERROR', 'Failed to fetch stale swaps', { error: fetchError.message });
    return NextResponse.json({ ok: false, error: fetchError.message }, { status: 500 });
  }

  const pass1Results = [];
  for (const swap of staleSwaps ?? []) {
    pass1Results.push(await reconcileStatusTransition(swap));
  }

  // ── Pass 2: hash/amount backfill ──────────────────────────────────────────
  const pass2Summary = await runBackfillPass();

  const summary = {
    ok: true,
    pass1_status_transition: {
      checked: pass1Results.length,
      confirmed: pass1Results.filter((r) => r.result === 'confirmed').length,
      failed: pass1Results.filter((r) => r.result === 'failed').length,
      stillPending: pass1Results.filter((r) => r.result === 'still_pending').length,
      errors: pass1Results.filter((r) => r.result === 'error').length,
      details: pass1Results,
    },
    pass2_hash_backfill: pass2Summary,
  };

  log('INFO', 'Reconcile run finished', summary);
  return NextResponse.json(summary);
}

function isAuthorized(req: NextRequest): boolean {
  if (!RECONCILE_SECRET) return true;
  const header = req.headers.get('x-admin-secret');
  const bearer = req.headers.get('authorization')?.replace('Bearer ', '');
  return header === RECONCILE_SECRET || bearer === RECONCILE_SECRET;
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  if (!isAuthorized(req)) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 });
  }
  return runReconcile();
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  if (!isAuthorized(req)) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 });
  }
  return runReconcile();
}

/**
 * ── Mẫu chạy định kỳ bằng Vercel Cron (thêm vào vercel.json ở root project) ──
 * {
 *   "crons": [
 *     { "path": "/api/admin/reconcile", "schedule": "*\/2 * * * *" }
 *   ]
 * }
 */
