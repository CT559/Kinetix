/**
 * app/api/webhooks/circle-extended/route.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Kinetix — Circle Webhook Handler v3 (Fallback Edition)
 *
 * THAY ĐỔI SO VỚI v2:
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * [FIX 1] SUBMITTED events không còn bị bỏ qua.
 *   Trước: event `transactions.outbound` (SUBMITTED) → return sớm, không ghi DB.
 *   Sau:   → Tìm swap record → nếu có, update status SUBMITTED → ghi history.
 *          → Nếu không có swap record, chạy FALLBACK PATH (xem FIX 2).
 *
 * [FIX 2] FALLBACK PATH — ghi thẳng vào extended_transaction_history khi
 *   không tìm thấy bản ghi trong automated_swaps (giao dịch tự do / script
 *   độc lập / transfer trực tiếp vào ví không qua AgentSwapService).
 *   → Insert một orphan record vào extended_transaction_history với
 *     automated_swap_id = NULL để Dashboard vẫn hiển thị được.
 *
 * [FIX 3] Script agent-executor.mjs nâng cấp: trước khi gọi Circle API,
 *   insert draft record vào automated_swaps → khi webhook về sẽ khớp.
 *   (Xem scripts/agent-executor-v3.mjs)
 *
 * LUỒNG XỬ LÝ ĐẦY ĐỦ:
 * ─────────────────────────────────────────────────────────────────────────────
 *  POST arrives
 *    │
 *    ├─ SNS SubscriptionConfirmation? → confirm + return 200
 *    │
 *    ├─ Verify RSA signature (cert-based, cache, SSRF guard)
 *    │   └─ invalid? → 401  (hoặc bypass nếu TESTNET MODE)
 *    │
 *    ├─ classifyCircleEvent → CONFIRMED | FAILED | SUBMITTED | UNKNOWN
 *    │   └─ UNKNOWN? → return 200 (acknowledged, ignored)
 *    │
 *    ├─ extractCircleTxId từ payload
 *    │
 *    ├─ Lookup automated_swaps WHERE circle_tx_id = ?
 *    │   │
 *    │   ├─ [PATH A] FOUND swap record
 *    │   │   ├─ Guard: already CONFIRMED/FAILED? → skip
 *    │   │   ├─ Update automated_swaps.status
 *    │   │   ├─ If CONFIRMED: reconcile agent_sessions.used_today_usd
 *    │   │   └─ Insert extended_transaction_history (với automated_swap_id)
 *    │   │
 *    │   └─ [PATH B] NOT FOUND (orphan tx — script tự do, transfer thẳng, v.v.)
 *    │       ├─ Log cảnh báo
 *    │       └─ Insert extended_transaction_history (automated_swap_id = NULL)
 *    │           ─ Dashboard vẫn thấy record này ở lịch sử giao dịch!
 *    │
 *    └─ return 200 (LUÔN 200 sau khi verify để Circle không retry vô hạn)
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { createVerify, X509Certificate } from 'crypto';

// ── Environment ────────────────────────────────────────────────────────────────

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
  throw new Error('[CircleWebhook] Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
}

const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

// ── Types ──────────────────────────────────────────────────────────────────────

type SwapStatus = 'PENDING' | 'ROUTING' | 'SUBMITTED' | 'CONFIRMED' | 'FAILED' | 'RETRYING';
type EventClass = 'CONFIRMED' | 'FAILED' | 'SUBMITTED' | 'UNKNOWN';

interface CircleWebhookPayload {
  clientId: string;
  notificationType: string;
  version: number;
  customData?: string;
  notification: CircleTransactionNotification | CircleSwapNotification | Record<string, unknown>;
  signingCertUrl?: string;
  signature?: string;
}

interface CircleTransactionNotification {
  id: string;
  state: string;
  type: string;
  txHash?: string;
  blockHeight?: number;
  fromAddress?: string;
  toAddress?: string;
  // Circle's real payload sends this as an array of plain amount strings,
  // e.g. amounts: ["0.01"] — NOT an array of { amount, token } objects.
  // (The old shape here was guessed and never matched a real webhook body,
  // which is why extractOutputAmount() below always fell through to null.)
  amounts?: string[];
  networkFee?: { gasUsed?: string; amount?: string };
  updateDate?: string;
  createDate?: string;
}

interface CircleSwapNotification {
  swapId: string;
  transactionId: string;
  status: string;
  inputTokenAmount?: string;
  outputTokenAmount?: string;
  inputTokenSymbol?: string;
  outputTokenSymbol?: string;
  errorReason?: string;
  settledAt?: string;
}

interface AutomatedSwapRecord {
  id: string;
  agent_session_id: string | null;
  from_token: string;
  to_token: string;
  from_amount: number;
  platform_fee_amount: number | null;
  platform_fee_bps: number;
  status: SwapStatus;
  circle_tx_id: string | null;
  settled_at: string | null;
  metadata: Record<string, unknown>;
}

interface AgentSessionRecord {
  id: string;
  agent_id: string;
  used_today_usd: number;
  daily_limit_usd: number;
}

// ── Cert Verification (giữ nguyên từ v2 — đã hoạt động tốt) ──────────────────

const ALLOWED_CERT_DOMAINS = ['circle.com', 'amazonaws.com'];
const CERT_CACHE_TTL_MS = 60 * 60 * 1000;
const certCache = new Map<string, { publicKeyPem: string; cachedAt: number }>();

function isCertUrlAllowed(certUrl: string): boolean {
  try {
    const parsed = new URL(certUrl);
    if (parsed.protocol !== 'https:') return false;
    return ALLOWED_CERT_DOMAINS.some(
      (d) => parsed.hostname === d || parsed.hostname.endsWith(`.${d}`),
    );
  } catch {
    return false;
  }
}

async function getPublicKeyFromCertUrl(certUrl: string): Promise<string> {
  const cached = certCache.get(certUrl);
  if (cached && Date.now() - cached.cachedAt < CERT_CACHE_TTL_MS) return cached.publicKeyPem;

  const response = await fetch(certUrl);
  if (!response.ok) throw new Error(`Failed to fetch signing cert: HTTP ${response.status}`);

  const certPem = await response.text();
  const cert = new X509Certificate(certPem);
  const publicKeyPem = cert.publicKey.export({ type: 'spki', format: 'pem' }) as string;
  certCache.set(certUrl, { publicKeyPem, cachedAt: Date.now() });
  return publicKeyPem;
}

async function verifyCircleWebhookSignature(params: {
  rawBody: string;
  signingCertUrl: string | undefined;
  signatureHeader: string | null;
  signatureFromBody: string | undefined;
}): Promise<{ valid: boolean; reason?: string }> {
  const { rawBody, signingCertUrl, signatureHeader, signatureFromBody } = params;
  if (!signingCertUrl) return { valid: false, reason: 'missing_signing_cert_url' };
  if (!isCertUrlAllowed(signingCertUrl)) {
    console.error(`[CircleWebhook] Rejected untrusted cert URL: ${signingCertUrl}`);
    return { valid: false, reason: 'untrusted_cert_domain' };
  }
  const signatureB64 = signatureHeader ?? signatureFromBody;
  if (!signatureB64) return { valid: false, reason: 'missing_signature' };
  try {
    const publicKeyPem = await getPublicKeyFromCertUrl(signingCertUrl);
    const verifier = createVerify('RSA-SHA256');
    verifier.update(rawBody, 'utf8');
    verifier.end();
    const isValid = verifier.verify(publicKeyPem, signatureB64, 'base64');
    return { valid: isValid, reason: isValid ? undefined : 'signature_mismatch' };
  } catch (err) {
    return { valid: false, reason: (err as Error).message };
  }
}

// ── Event Parsers (giữ nguyên từ v2) ─────────────────────────────────────────

/**
 * classifyCircleEvent
 *
 * ROOT CAUSE OF THE STUCK-PENDING BUG: this used to classify purely off
 * `notificationType`. But for wallet-initiated contract calls (approve /
 * exchange / deposit), Circle's `notificationType` is "transactions.outbound"
 * for the ENTIRE lifecycle of the transaction — it never changes to anything
 * containing "confirmed" or "complete". Circle's docs confirm the real
 * terminal states live on `notification.state` instead: INITIATED → QUEUED →
 * SENT → CONFIRMED (non-terminal, "included in a block, awaiting finality")
 * → COMPLETE (terminal success), or FAILED / CANCELLED / DENIED (terminal
 * failure). The old code had no branch that ever read `state`, so an
 * outbound tx event was permanently classified as SUBMITTED, and
 * automated_swaps.status could never advance past 'SUBMITTED' — hence rows
 * stuck on "Pending" forever even though the swap succeeded on-chain.
 *
 * Fix: read `notification.state` first for transaction-shaped payloads
 * (covers transactions.inbound AND transactions.outbound), and fall back to
 * the swap-notification `status` field / legacy notificationType string
 * matching for other event shapes.
 */
function classifyCircleEvent(payload: CircleWebhookPayload): EventClass {
  const notificationType = payload.notificationType;
  const type = notificationType.toLowerCase();
  const n = payload.notification as Record<string, unknown>;

  // ── Swap-specific notifications carry their own `status` field ──────────
  if ('swapId' in n && 'status' in n && typeof n.status === 'string') {
    const swapStatus = n.status.toLowerCase();
    if (swapStatus.includes('complete') || swapStatus.includes('confirmed') || swapStatus.includes('settled'))
      return 'CONFIRMED';
    if (swapStatus.includes('failed') || swapStatus.includes('denied') || swapStatus.includes('cancelled'))
      return 'FAILED';
    if (swapStatus.includes('pending') || swapStatus.includes('submitted'))
      return 'SUBMITTED';
  }

  // ── Plain transaction notifications (transactions.inbound/outbound) ─────
  // The lifecycle lives in `state`, not `notificationType`.
  if (typeof n.state === 'string') {
    const state = n.state.toUpperCase();
    if (state === 'COMPLETE' || state === 'COMPLETED') return 'CONFIRMED';
    if (state === 'FAILED' || state === 'CANCELLED' || state === 'DENIED') return 'FAILED';
    // INITIATED, QUEUED, SENT, CONFIRMED (non-terminal, awaiting finality), STUCK
    return 'SUBMITTED';
  }

  // ── Fallback: legacy notificationType string matching ────────────────────
  if (
    type.includes('confirmed') || type.includes('complete') ||
    type.includes('settled') || type === 'swap.completed'
  ) return 'CONFIRMED';

  if (
    type.includes('failed') || type.includes('denied') ||
    type.includes('cancelled') || type === 'swap.failed'
  ) return 'FAILED';

  if (type.includes('sent') || type.includes('submitted') ||
      type === 'transactions.outbound' || type === 'transactions.inbound')
    return 'SUBMITTED';

  return 'UNKNOWN';
}

function extractCircleTxId(payload: CircleWebhookPayload): string | null {
  const n = payload.notification as Record<string, unknown>;
  if ('swapId' in n && 'transactionId' in n) return (n.transactionId as string) ?? null;
  if ('id' in n) return (n.id as string) ?? null;
  return null;
}

function extractOutputAmount(payload: CircleWebhookPayload): number | null {
  const n = payload.notification as Record<string, unknown>;

  // Arc swap notification
  if ('outputTokenAmount' in n) {
    const p = parseFloat(n.outputTokenAmount as string);
    return isNaN(p) ? null : p;
  }

  // Transaction notification: amounts array. Circle's real payload shape is
  // an array of plain strings, e.g. amounts: ["0.01"] — NOT objects with an
  // `.amount` property. The old code read `amounts[0].amount`, which is
  // `undefined` on a real payload → parseFloat(undefined) → NaN → null,
  // every time. That's why to_amount_actual / usd_value never got filled in
  // even after the webhook correctly reached a terminal state.
  if ('amounts' in n && Array.isArray(n.amounts) && (n.amounts as unknown[]).length > 0) {
    const amounts = n.amounts as unknown[];
    const first = amounts[0];
    const raw = typeof first === 'string' ? first
      : (typeof first === 'object' && first !== null && 'amount' in first)
        ? (first as { amount: string }).amount
        : null;
    const p = raw !== null ? parseFloat(raw) : NaN;
    if (!isNaN(p)) return p;
  }

  // transactions.outbound: Circle không gửi amounts — thử lấy từ
  // inputTokenAmount (swap) hoặc amount field trực tiếp
  if ('inputTokenAmount' in n) {
    const p = parseFloat(n.inputTokenAmount as string);
    return isNaN(p) ? null : p;
  }

  // Fallback: amount field phẳng (một số Circle event version)
  if ('amount' in n) {
    const p = parseFloat(n.amount as string);
    return isNaN(p) ? null : p;
  }

  return null;
}

function extractErrorReason(payload: CircleWebhookPayload): string | null {
  const n = payload.notification as Record<string, unknown>;
  return (n.errorReason as string) ?? (n.description as string) ?? (n.failureReason as string) ?? null;
}

function extractTokenSymbol(payload: CircleWebhookPayload): string {
  const n = payload.notification as Record<string, unknown>;
  // Swap notification
  if ('outputTokenSymbol' in n && n.outputTokenSymbol) return n.outputTokenSymbol as string;
  if ('inputTokenSymbol' in n && n.inputTokenSymbol) return n.inputTokenSymbol as string;
  // Note: transaction notifications' `amounts` field is a plain string[]
  // (e.g. ["0.01"]) and carries no token symbol — there's nothing to read
  // here for that payload shape, so we fall straight through to the default.
  return 'USDC'; // safe default cho Arc testnet
}

function extractAddresses(payload: CircleWebhookPayload): { from: string | null; to: string | null } {
  const n = payload.notification as Record<string, unknown>;
  return {
    from: (n.fromAddress as string) ?? null,
    to: (n.toAddress as string) ?? null,
  };
}

function estimateUsdValue(amount: number, tokenSymbol: string): number {
  const rates: Record<string, number> = { USDC: 1.0, EURC: 1.08, cirBTC: 67_000 };
  return (rates[tokenSymbol.toUpperCase()] ?? 1.0) * amount;
}

// ── Logger ────────────────────────────────────────────────────────────────────

function webhookLog(
  level: 'INFO' | 'WARN' | 'ERROR',
  eventId: string,
  message: string,
  meta?: Record<string, unknown>,
): void {
  const ts = new Date().toISOString();
  const metaStr = meta ? ` | ${JSON.stringify(meta)}` : '';
  const line = `[${ts}] [CircleWebhook] [${level}] [${eventId}] ${message}${metaStr}`;
  if (level === 'ERROR') console.error(line);
  else if (level === 'WARN') console.warn(line);
  else console.log(line);
}

// ── Helper: ghi vào extended_transaction_history ──────────────────────────────

/**
 * insertHistoryRecord — dùng chung cho cả PATH A và PATH B.
 *
 * @param swapId   - automated_swaps.id nếu tìm thấy bản ghi, null nếu orphan
 * @param status   - trạng thái cuối cùng của event
 * @param payload  - full webhook payload (để extract txHash, amounts, v.v.)
 * @param fromToken/toToken - từ swap record nếu có, fallback sang extract từ payload
 */
async function insertHistoryRecord(params: {
  webhookEventId: string;
  swapId: string | null;
  eventClass: EventClass;
  notificationType: string;
  circleTxId: string;
  payload: CircleWebhookPayload;
  fromToken?: string;
  toToken?: string;
}): Promise<void> {
  const { webhookEventId, swapId, eventClass, notificationType, circleTxId, payload, fromToken, toToken } = params;
  const txNotif = payload.notification as CircleTransactionNotification;
  const swapNotif = payload.notification as CircleSwapNotification;
  const txHash = txNotif.txHash ?? null;

  const tokenSymbol = swapNotif.outputTokenSymbol ?? toToken ?? extractTokenSymbol(payload);
  const rawAmount = extractOutputAmount(payload) ?? 0;
  const usdValue = estimateUsdValue(rawAmount, tokenSymbol);
  const { from: fromAddress, to: toAddress } = extractAddresses(payload);

  const record = {
    automated_swap_id: swapId,
    circle_event_type: notificationType,
    circle_tx_hash: txHash,
    block_height: txNotif.blockHeight ?? null,
    from_address: fromAddress,
    to_address: toAddress,
    token_symbol: tokenSymbol,
    raw_amount: rawAmount,
    usd_value: usdValue,
    gas_used: txNotif.networkFee?.gasUsed ? parseFloat(txNotif.networkFee.gasUsed) : null,
    downstream_notified: ['kinetix_webhook_handler'],
    raw_payload: payload as unknown as Record<string, unknown>,
  };

  // Dùng upsert thay vì insert — nếu (automated_swap_id, circle_event_type)
  // đã tồn tại (do Circle retry), DB constraint sẽ chặn duplicate hoàn toàn.
  // onConflict: ignore = không update, không báo lỗi, không insert thêm.
  const { error } = await supabaseAdmin
    .from('extended_transaction_history')
    .upsert(record, {
      onConflict: 'automated_swap_id,circle_event_type',
      ignoreDuplicates: true,
    });

  if (error) {
    webhookLog('WARN', webhookEventId, `Failed to upsert extended_transaction_history`, {
      swapId, circleTxId, dbError: error.message,
    });
  } else {
    webhookLog('INFO', webhookEventId, `✓ extended_transaction_history upserted (deduped)`, {
      swapId: swapId ?? '(orphan)', tokenSymbol, rawAmount,
      usdValue: usdValue.toFixed(4), eventClass,
    });
  }
}

// ── PATH B: Orphan transaction handler ───────────────────────────────────────

/**
 * handleOrphanTransaction
 *
 * Được gọi khi webhook nhận được event nhưng KHÔNG tìm thấy bản ghi
 * tương ứng trong automated_swaps (script độc lập, transfer thẳng vào ví,
 * hoặc giao dịch tạo trước khi có hệ thống Kinetix).
 *
 * Thay vì bỏ qua → ghi thẳng vào extended_transaction_history với
 * automated_swap_id = NULL. Dashboard history sẽ hiển thị record này
 * với automated_swap_id trống (không linked với swap nào cụ thể).
 */
async function handleOrphanTransaction(params: {
  webhookEventId: string;
  eventClass: EventClass;
  notificationType: string;
  circleTxId: string;
  payload: CircleWebhookPayload;
}): Promise<NextResponse> {
  const { webhookEventId, eventClass, notificationType, circleTxId, payload } = params;

  webhookLog('WARN', webhookEventId, `[PATH B] Orphan tx — no automated_swaps record found, writing fallback history`, {
    circleTxId,
    eventClass,
    notificationType,
  });

  await insertHistoryRecord({
    webhookEventId,
    swapId: null,          // ← orphan: không có swap ID
    eventClass,
    notificationType,
    circleTxId,
    payload,
  });

  return NextResponse.json(
    {
      received: true,
      action: 'fallback_recorded',
      reason: 'no_swap_record_found',
      circleTxId,
      webhookEventId,
    },
    { status: 200 },
  );
}

// ── PATH A: Matched swap handler ──────────────────────────────────────────────

async function handleMatchedSwap(params: {
  webhookEventId: string;
  startTime: number;
  eventClass: EventClass;
  notificationType: string;
  circleTxId: string;
  payload: CircleWebhookPayload;
  swapRecord: AutomatedSwapRecord;
}): Promise<NextResponse> {
  const { webhookEventId, startTime, eventClass, notificationType, circleTxId, payload, swapRecord } = params;

  webhookLog('INFO', webhookEventId, `[PATH A] Matched swap: ${swapRecord.id}`, {
    currentStatus: swapRecord.status,
    eventClass,
  });

  // ── Guard: đừng reprocess terminal states ────────────────────────────────
  if (swapRecord.status === 'CONFIRMED' || swapRecord.status === 'FAILED') {
    webhookLog('INFO', webhookEventId, `Swap ${swapRecord.id} already in terminal state — skipping DB update`, {
      terminalStatus: swapRecord.status,
    });
    // Vẫn ghi history để audit trail đầy đủ kể cả duplicate events
    await insertHistoryRecord({
      webhookEventId, swapId: swapRecord.id, eventClass,
      notificationType, circleTxId, payload,
      fromToken: swapRecord.from_token, toToken: swapRecord.to_token,
    });
    return NextResponse.json(
      { received: true, action: 'already_settled', swapId: swapRecord.id },
      { status: 200 },
    );
  }

  const now = new Date().toISOString();
  const actualOutputAmount = extractOutputAmount(payload);
  const errorReason = eventClass === 'FAILED' ? extractErrorReason(payload) : null;

  // ── Map eventClass → SwapStatus ──────────────────────────────────────────
  const newStatus: SwapStatus =
    eventClass === 'CONFIRMED' ? 'CONFIRMED'
    : eventClass === 'FAILED'  ? 'FAILED'
    :                            'SUBMITTED';

  // ── Update automated_swaps ────────────────────────────────────────────────
  const updatePayload: Record<string, unknown> = {
    status: newStatus,
    updated_at: now,
    metadata: {
      ...(swapRecord.metadata ?? {}),
      webhook_event_id: webhookEventId,
      webhook_notification_type: notificationType,
      settled_via_webhook: true,
    },
  };

  // Chỉ set settled_at khi terminal (không set lại khi SUBMITTED)
  if (newStatus === 'CONFIRMED' || newStatus === 'FAILED') {
    updatePayload.settled_at = now;
  }
  if (actualOutputAmount !== null) updatePayload.to_amount_actual = actualOutputAmount;
  if (errorReason) updatePayload.last_error = errorReason;

  const { error: updateError } = await supabaseAdmin
    .from('automated_swaps')
    .update(updatePayload)
    .eq('id', swapRecord.id);

  if (updateError) {
    webhookLog('ERROR', webhookEventId, `Failed to update swap ${swapRecord.id}`, {
      dbError: updateError.message,
      newStatus,
    });
    // Return 200 ngay — tránh Circle retry, inconsistency sẽ được reconcile sau
    return NextResponse.json({ received: true, error: 'db_update_failed', swapId: swapRecord.id }, { status: 200 });
  }

  webhookLog('INFO', webhookEventId, `✓ automated_swaps updated → ${newStatus}`, {
    swapId: swapRecord.id, actualOutputAmount, errorReason,
  });

  // ── Reconcile agent_sessions.used_today_usd (chỉ khi CONFIRMED) ──────────
  if (eventClass === 'CONFIRMED' && swapRecord.agent_session_id) {
    try {
      const { data: session, error: sessionErr } = await supabaseAdmin
        .from('agent_sessions')
        .select('id, agent_id, used_today_usd, daily_limit_usd')
        .eq('id', swapRecord.agent_session_id)
        .single<AgentSessionRecord>();

      if (sessionErr || !session) {
        webhookLog('WARN', webhookEventId, `Session ${swapRecord.agent_session_id} not found for reconcile`, {
          dbError: sessionErr?.message,
        });
      } else {
        const swapValueUsd = estimateUsdValue(swapRecord.from_amount, swapRecord.from_token);
        webhookLog('INFO', webhookEventId, `Session reconcile: ${session.agent_id}`, {
          swapValueUsd: swapValueUsd.toFixed(4),
          usedToday: session.used_today_usd,
          dailyLimit: session.daily_limit_usd,
          utilization: ((session.used_today_usd / session.daily_limit_usd) * 100).toFixed(1) + '%',
        });
        await supabaseAdmin
          .from('agent_sessions')
          .update({ updated_at: now })
          .eq('id', swapRecord.agent_session_id);
      }
    } catch (sessionErr) {
      webhookLog('WARN', webhookEventId, `Session reconcile error (non-fatal)`, {
        error: (sessionErr as Error).message,
      });
    }
  }

  // ── Insert history ────────────────────────────────────────────────────────
  await insertHistoryRecord({
    webhookEventId, swapId: swapRecord.id, eventClass,
    notificationType, circleTxId, payload,
    fromToken: swapRecord.from_token, toToken: swapRecord.to_token,
  });

  const elapsedMs = Date.now() - startTime;
  webhookLog('INFO', webhookEventId, `✓ Webhook processed in ${elapsedMs}ms [PATH A]`, {
    swapId: swapRecord.id, finalStatus: newStatus, circleTxId,
  });

  return NextResponse.json(
    { received: true, swapId: swapRecord.id, status: newStatus, webhookEventId, processingMs: elapsedMs },
    { status: 200 },
  );
}

// ── Main POST Handler ─────────────────────────────────────────────────────────

export async function POST(req: NextRequest): Promise<NextResponse> {
  const webhookEventId = `wh_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const startTime = Date.now();

  // ── STEP 1: Read raw body ─────────────────────────────────────────────────
  let rawBody: string;
  try {
    rawBody = await req.text();
  } catch (err) {
    webhookLog('ERROR', webhookEventId, 'Failed to read request body', { error: (err as Error).message });
    return NextResponse.json({ received: true, error: 'body_read_failed' }, { status: 200 });
  }

  // ── STEP 2: Handle SNS SubscriptionConfirmation handshake ────────────────
  try {
    const maybeConfirmation = JSON.parse(rawBody) as Record<string, unknown>;
    if (maybeConfirmation?.Type === 'SubscriptionConfirmation') {
      const subscribeUrl = maybeConfirmation.SubscribeURL as string | undefined;
      webhookLog('INFO', webhookEventId, 'SNS SubscriptionConfirmation handshake', {
        topicArn: maybeConfirmation.TopicArn,
      });
      if (subscribeUrl) {
        try {
          const r = await fetch(subscribeUrl, { method: 'GET' });
          webhookLog('INFO', webhookEventId, `SubscribeURL GET → ${r.status}`);
        } catch (confirmErr) {
          webhookLog('ERROR', webhookEventId, 'Failed to hit SubscribeURL', { error: (confirmErr as Error).message });
        }
      }
      return NextResponse.json({ received: true, action: 'subscription_confirmed' }, { status: 200 });
    }
  } catch { /* not a confirmation request, continue */ }

  // ── STEP 3: Verify signature ──────────────────────────────────────────────
  let preParsed: Record<string, unknown>;
  try {
    preParsed = JSON.parse(rawBody) as Record<string, unknown>;
  } catch (err) {
    webhookLog('ERROR', webhookEventId, 'Failed to parse JSON for cert extraction', { error: (err as Error).message });
    return NextResponse.json({ received: true, error: 'invalid_json' }, { status: 200 });
  }

  const signingCertUrl = preParsed.signingCertUrl as string | undefined;
  const signatureFromBody = preParsed.signature as string | undefined;
  const signatureHeader = req.headers.get('X-Circle-Signature');

  const verification = await verifyCircleWebhookSignature({
    rawBody, signingCertUrl, signatureHeader, signatureFromBody,
  });

  if (!verification.valid) {
    const skipVerify = process.env.CIRCLE_WEBHOOK_SKIP_VERIFY === 'true';
    if (skipVerify && verification.reason === 'missing_signing_cert_url') {
      webhookLog('WARN', webhookEventId, '⚠️  TESTNET MODE: Skipping sig verify (missing_signing_cert_url)');
      // fall through
    } else {
      webhookLog('WARN', webhookEventId, 'Invalid signature — rejecting', { reason: verification.reason });
      return NextResponse.json(
        { received: false, error: 'invalid_signature', reason: verification.reason },
        { status: 401 },
      );
    }
  } else {
    webhookLog('INFO', webhookEventId, '✓ Signature verified (RSA-SHA256 cert-based)', { signingCertUrl });
  }

  // ── STEP 4: Parse payload ─────────────────────────────────────────────────
  let payload: CircleWebhookPayload;
  try {
    payload = JSON.parse(rawBody) as CircleWebhookPayload;
  } catch (err) {
    webhookLog('ERROR', webhookEventId, 'Failed to parse webhook JSON', { error: (err as Error).message });
    return NextResponse.json({ received: true, error: 'invalid_json' }, { status: 200 });
  }

  const { notificationType, clientId } = payload;
  webhookLog('INFO', webhookEventId, `Event: ${notificationType}`, { clientId, version: payload.version });

  // ── STEP 5: Classify event ────────────────────────────────────────────────
  // Pass the full payload (not just notificationType) — classifyCircleEvent
  // needs notification.state to correctly detect terminal success/failure
  // on outbound contract-execution transactions. See function doc comment.
  const eventClass = classifyCircleEvent(payload);

  if (eventClass === 'UNKNOWN') {
    webhookLog('INFO', webhookEventId, `Ignoring unknown event type: ${notificationType}`);
    return NextResponse.json({ received: true, action: 'ignored', reason: 'unknown_event_type' }, { status: 200 });
  }

  // ── STEP 6: Extract Circle TX ID ─────────────────────────────────────────
  const circleTxId = extractCircleTxId(payload);

  if (!circleTxId) {
    webhookLog('WARN', webhookEventId, 'Cannot extract circleTxId from payload', {
      notificationType,
      keys: Object.keys(payload.notification ?? {}),
    });
    return NextResponse.json({ received: true, error: 'missing_circle_tx_id' }, { status: 200 });
  }

  webhookLog('INFO', webhookEventId, `circleTxId: ${circleTxId}`, { eventClass });

  // ── STEP 7: Lookup automated_swaps ───────────────────────────────────────
  const { data: swapRecord, error: swapFetchError } = await supabaseAdmin
    .from('automated_swaps')
    .select('id, agent_session_id, from_token, to_token, from_amount, platform_fee_amount, platform_fee_bps, status, circle_tx_id, settled_at, metadata')
    .eq('circle_tx_id', circleTxId)
    .maybeSingle<AutomatedSwapRecord>();  // ← maybeSingle() thay vì single() để tránh error khi không tìm thấy

  if (swapFetchError) {
    webhookLog('WARN', webhookEventId, `DB error when looking up swap for ${circleTxId}`, {
      dbError: swapFetchError.message,
    });
    // Vẫn thử fallback PATH B thay vì abort
  }

  // ── STEP 8: Route sang PATH A hoặc PATH B ─────────────────────────────────

  if (swapRecord) {
    // ── PATH A: Tìm thấy bản ghi automated_swaps ────────────────────────────
    return handleMatchedSwap({
      webhookEventId, startTime, eventClass,
      notificationType, circleTxId, payload, swapRecord,
    });
  } else {
    // ── PATH B: Không tìm thấy → Fallback ghi orphan history ─────────────────
    return handleOrphanTransaction({
      webhookEventId, eventClass, notificationType, circleTxId, payload,
    });
  }
}

// ── GET health check ───────────────────────────────────────────────────────────

export async function GET(_req: NextRequest): Promise<NextResponse> {
  return NextResponse.json(
    {
      service: 'circle-extended-webhook',
      version: 'v3-fallback-edition',
      status: 'healthy',
      signatureVerification: 'certificate-based-rsa',
      certCacheSize: certCache.size,
      timestamp: new Date().toISOString(),
    },
    { status: 200 },
  );
}
