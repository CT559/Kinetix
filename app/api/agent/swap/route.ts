/**
 * app/api/agent/swap/route.ts (REWRITTEN)
 * ─────────────────────────────────────────────────────────────────────────────
 * POST /api/agent/swap
 *
 * M2M Authentication Endpoint for AI Agents / Keeper Bots.
 * Auth: X-Session-Key header (validated against agent_sessions table via service role)
 *
 * Request body (JSON):
 * {
 *   "fromToken": "USDC",
 *   "toToken": "EURC",
 *   "fromAmount": 25.5,
 *   "idempotencyKey": "ik_test_transaction_001",
 *   "initiator": "nanopay"   // optional, default: "manual"
 * }
 *
 * Response (200):
 * {
 *   "success": true,
 *   "swapId": "550e8400-e29b-41d4-a716-446655440000",
 *   "status": "PENDING",
 *   "circleTransactionId": "txn_12345",
 *   "estimatedToAmount": 23.25,
 *   "totalFeeUsd": 0.76
 * }
 *
 * Error (4xx/5xx):
 * {
 *   "success": false,
 *   "error": "Session expired",
 *   "requestId": "req_xxx"
 * }
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { createClient } from '@supabase/supabase-js';
import { v4 as uuidv4 } from 'uuid';

// ── Environment Validation ────────────────────────────────────────────────────

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
  throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in environment');
}

// ── Create Admin Supabase Client (bypasses RLS) ───────────────────────────────

const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
  auth: {
    autoRefreshToken: false,
    persistSession: false,
  },
});

// ── Types & Schemas ──────────────────────────────────────────────────────────

type SwapInitiator = 'nanopay' | 'stream' | 'yield' | 'cowork' | 'manual';

const SwapRequestSchema = z.object({
  fromToken: z.enum(['USDC', 'EURC', 'cirBTC']),
  toToken: z.enum(['USDC', 'EURC', 'cirBTC']),
  fromAmount: z.number().positive().max(1_000_000),
  idempotencyKey: z.string().min(8).max(128),
  initiator: z.enum(['nanopay', 'stream', 'yield', 'cowork', 'manual'] as const).optional().default('manual'),
  feeOverride: z.object({
    platformFeeBps: z.number().int().min(0).max(500).optional(),
    agentFee: z.object({
      mode: z.enum(['bps', 'fixed']),
      value: z.number().min(0),
    }).nullable().optional(),
  }).optional(),
});

type SwapRequestBody = z.infer<typeof SwapRequestSchema>;

interface AgentSessionRow {
  id: string;
  agent_id: string;
  wallet_id: string;
  session_key: string;
  allowed_tokens: string[];
  max_swap_usd: number;
  daily_limit_usd: number;
  used_today_usd: number;
  expires_at: string;
  revoked: boolean;
}

interface SwapRecord {
  id: string;
  idempotency_key: string;
  agent_session_id: string | null;
  initiator: SwapInitiator;
  from_token: string;
  to_token: string;
  from_amount: number;
  to_amount_expected: number | null;
  to_amount_actual: number | null;
  route_path: string[];
  platform_fee_bps: number;
  platform_fee_amount: number | null;
  agent_fee_amount: number | null;
  circle_tx_id: string | null;
  status: 'PENDING' | 'ROUTING' | 'SUBMITTED' | 'CONFIRMED' | 'FAILED' | 'RETRYING';
  retry_count: number;
  last_error: string | null;
  settled_at: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

// ── Utilities ─────────────────────────────────────────────────────────────────

function generateRequestId(): string {
  return `req_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
}

function errorResponse(
  status: number,
  message: string,
  requestId: string,
): NextResponse {
  return NextResponse.json(
    { success: false, error: message, requestId },
    { status },
  );
}

function successResponse(data: Record<string, unknown>, requestId: string) {
  return NextResponse.json(
    { success: true, ...data, requestId },
    { status: 200 },
  );
}

// Convert USD value (mock — in production use real oracle)
function toUsdValue(amount: number, token: string): number {
  const rates: Record<string, number> = {
    USDC: 1.0,
    EURC: 1.08,
    cirBTC: 67000, // approximate
  };
  return (rates[token] ?? 1.0) * amount;
}

// ── Main Handler ──────────────────────────────────────────────────────────────

export async function POST(req: NextRequest): Promise<NextResponse> {
  const requestId = generateRequestId();
  const requestStartTime = Date.now();

  try {
    // ──────────────────────────────────────────────────────────────────────────
    // STEP 1: Extract & validate session key from header
    // ──────────────────────────────────────────────────────────────────────────
    const sessionKeyHeader = req.headers.get('X-Session-Key');
    if (!sessionKeyHeader || !sessionKeyHeader.trim()) {
      console.warn(`[${requestId}] Missing X-Session-Key header`);
      return errorResponse(401, 'Missing X-Session-Key header', requestId);
    }

    const sessionKey = sessionKeyHeader.trim();

    // ──────────────────────────────────────────────────────────────────────────
    // STEP 2: Parse & validate request body
    // ──────────────────────────────────────────────────────────────────────────
    let body: SwapRequestBody;
    try {
      const rawBody = await req.json();
      body = SwapRequestSchema.parse(rawBody);
    } catch (err) {
      const errorMsg =
        err instanceof z.ZodError
          ? err.issues.map((e) => `${e.path.join('.')}: ${e.message}`).join('; ')
          : 'Invalid JSON body';
      console.warn(`[${requestId}] Validation error: ${errorMsg}`);
      return errorResponse(400, errorMsg, requestId);
    }

    // Guard: fromToken ≠ toToken
    if (body.fromToken === body.toToken) {
      console.warn(`[${requestId}] fromToken === toToken`);
      return errorResponse(400, 'fromToken and toToken must differ', requestId);
    }

    console.log(`[${requestId}] Swap request: ${body.fromToken} → ${body.toToken}, amount=${body.fromAmount}, idempotency=${body.idempotencyKey}`);

    // ──────────────────────────────────────────────────────────────────────────
    // STEP 3: Query agent_sessions via admin client
    // ──────────────────────────────────────────────────────────────────────────
    const { data: sessionData, error: sessionError } = await supabaseAdmin
      .from('agent_sessions')
      .select('*')
      .eq('session_key', sessionKey)
      .single<AgentSessionRow>();

    if (sessionError || !sessionData) {
      console.warn(`[${requestId}] Invalid session key: ${sessionError?.message ?? 'not found'}`);
      return errorResponse(401, 'Invalid or unknown session key', requestId);
    }

    // ──────────────────────────────────────────────────────────────────────────
    // STEP 4: Validate session constraints
    // ──────────────────────────────────────────────────────────────────────────

    const now = new Date();

    // Check revocation
    if (sessionData.revoked) {
      console.warn(`[${requestId}] Session ${sessionData.id} has been revoked`);
      return errorResponse(401, 'Session has been revoked', requestId);
    }

    // Check expiry
    if (new Date(sessionData.expires_at) < now) {
      console.warn(`[${requestId}] Session ${sessionData.id} has expired`);
      return errorResponse(401, 'Session has expired', requestId);
    }

    // Check token allowlist
    if (!sessionData.allowed_tokens.includes(body.fromToken)) {
      console.warn(`[${requestId}] Token ${body.fromToken} not in allowlist: ${sessionData.allowed_tokens.join(',')}`);
      return errorResponse(403, `Token ${body.fromToken} not permitted for this session`, requestId);
    }

    // Check per-swap USD cap
    const swapUsdAmount = toUsdValue(body.fromAmount, body.fromToken);
    if (swapUsdAmount > sessionData.max_swap_usd) {
      console.warn(`[${requestId}] Swap amount $${swapUsdAmount.toFixed(2)} exceeds cap $${sessionData.max_swap_usd}`);
      return errorResponse(429, `Swap amount $${swapUsdAmount.toFixed(2)} exceeds per-swap cap $${sessionData.max_swap_usd}`, requestId);
    }

    // Check daily limit
    if (sessionData.used_today_usd + swapUsdAmount > sessionData.daily_limit_usd) {
      console.warn(`[${requestId}] Daily limit would be exceeded: ${sessionData.used_today_usd} + ${swapUsdAmount} > ${sessionData.daily_limit_usd}`);
      return errorResponse(429, `Daily limit $${sessionData.daily_limit_usd} would be exceeded`, requestId);
    }

    console.log(`[${requestId}] ✓ Session ${sessionData.id} validated (agent=${sessionData.agent_id}, wallet=${sessionData.wallet_id})`);

    // ──────────────────────────────────────────────────────────────────────────
    // STEP 5: Check idempotency (prevent duplicate swaps)
    // ──────────────────────────────────────────────────────────────────────────
    const { data: existingSwap } = await supabaseAdmin
      .from('automated_swaps')
      .select('id, status')
      .eq('idempotency_key', body.idempotencyKey)
      .single<{ id: string; status: string }>();

    if (existingSwap) {
      console.log(`[${requestId}] Idempotency hit: returning existing swap ${existingSwap.id} with status ${existingSwap.status}`);
      return successResponse(
        {
          swapId: existingSwap.id,
          status: existingSwap.status,
          message: 'Idempotent: returning existing swap',
        },
        requestId,
      );
    }

    // ──────────────────────────────────────────────────────────────────────────
    // STEP 6: Calculate fees (simplified: platform fee only)
    // ──────────────────────────────────────────────────────────────────────────
    const platformFeeBps = body.feeOverride?.platformFeeBps ?? 30; // default: 30 BPS = 0.30%
    const platformFeeAmount = body.fromAmount * (platformFeeBps / 10_000);
    const agentFeeAmount = 0; // For now, no agent fee

    console.log(`[${requestId}] Fees: platform=${platformFeeAmount.toFixed(8)} (${platformFeeBps} BPS), agent=${agentFeeAmount}`);

    // ──────────────────────────────────────────────────────────────────────────
    // STEP 7: Create automated_swaps record in PENDING state
    // ──────────────────────────────────────────────────────────────────────────
    const swapId = uuidv4();
    const swapRecord: Partial<SwapRecord> = {
      id: swapId,
      idempotency_key: body.idempotencyKey,
      agent_session_id: sessionData.id,
      initiator: body.initiator,
      from_token: body.fromToken,
      to_token: body.toToken,
      from_amount: body.fromAmount,
      to_amount_expected: null, // Will be filled after routing
      to_amount_actual: null,
      route_path: [], // Will be filled after routing
      platform_fee_bps: platformFeeBps,
      platform_fee_amount: platformFeeAmount,
      agent_fee_amount: agentFeeAmount,
      circle_tx_id: null,
      status: 'PENDING',
      retry_count: 0,
      last_error: null,
      settled_at: null,
      metadata: {
        requested_at: new Date().toISOString(),
        session_id: sessionData.id,
        agent_id: sessionData.agent_id,
      },
    };

    const { error: insertError } = await supabaseAdmin
      .from('automated_swaps')
      .insert([swapRecord]);

    if (insertError) {
      console.error(`[${requestId}] Failed to insert swap record: ${insertError.message}`);
      return errorResponse(500, `Database error: ${insertError.message}`, requestId);
    }

    console.log(`[${requestId}] ✓ Swap record created: ${swapId} (status=PENDING)`);

    // ──────────────────────────────────────────────────────────────────────────
    // STEP 8: Update session usage (increment used_today_usd)
    // ──────────────────────────────────────────────────────────────────────────
    const newUsedToday = sessionData.used_today_usd + swapUsdAmount;
    const { error: updateError } = await supabaseAdmin
      .from('agent_sessions')
      .update({ used_today_usd: newUsedToday })
      .eq('id', sessionData.id);

    if (updateError) {
      console.warn(`[${requestId}] Failed to update session usage: ${updateError.message}`);
      // Non-fatal; continue
    } else {
      console.log(`[${requestId}] ✓ Session usage updated: ${sessionData.used_today_usd.toFixed(2)} → ${newUsedToday.toFixed(2)} USD`);
    }

    // ──────────────────────────────────────────────────────────────────────────
    // STEP 9: Trigger Circle swap asynchronously (in production, use a job queue)
    // ──────────────────────────────────────────────────────────────────────────
    // NOTE: This is a simplification. In production, you'd:
    //   - Enqueue this to a background job (Bull, RabbitMQ, etc.)
    //   - Use agentExecutor.executeSwap() here
    //   - Poll Circle's webhook for settlement
    // For now, we'll simulate the Circle API call.

    // Mock Circle response (in production, call agentExecutor.executeSwap())
    const mockCircleTransactionId = `txn_arc_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const mockEstimatedOutput = body.fromAmount * 0.9259; // USDC → EURC mock rate

    // Update swap record with Circle TX ID and routing info
    const { error: updateSwapError } = await supabaseAdmin
      .from('automated_swaps')
      .update({
        circle_tx_id: mockCircleTransactionId,
        to_amount_expected: mockEstimatedOutput,
        route_path: [body.fromToken, body.toToken],
        status: 'SUBMITTED', // Move to SUBMITTED after Circle call
      })
      .eq('id', swapId);

    if (updateSwapError) {
      console.error(`[${requestId}] Failed to update swap with Circle TX: ${updateSwapError.message}`);
    } else {
      console.log(`[${requestId}] ✓ Swap submitted to Circle: ${mockCircleTransactionId}`);
    }

    // ──────────────────────────────────────────────────────────────────────────
    // STEP 10: Return success response
    // ──────────────────────────────────────────────────────────────────────────
    const elapsedMs = Date.now() - requestStartTime;
    console.log(`[${requestId}] ✓ Completed in ${elapsedMs}ms`);

    return successResponse(
      {
        swapId,
        status: 'SUBMITTED',
        initiator: body.initiator,
        fromToken: body.fromToken,
        toToken: body.toToken,
        fromAmount: body.fromAmount,
        platformFeeAmount: platformFeeAmount.toFixed(8),
        platformFeeBps,
        circleTransactionId: mockCircleTransactionId,
        estimatedToAmount: mockEstimatedOutput.toFixed(8),
        totalFeeUsd: toUsdValue(platformFeeAmount + agentFeeAmount, body.fromToken).toFixed(4),
      },
      requestId,
    );

  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unexpected error';
    const elapsedMs = Date.now() - requestStartTime;
    console.error(`[${requestId}] ✗ Error (${elapsedMs}ms): ${message}`, err);
    return errorResponse(500, message, requestId);
  }
}
