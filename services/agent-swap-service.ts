/**
 * services/agent-swap-service.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Core orchestrator for agent-initiated swaps.
 *
 * Flow per swap request:
 *  1. Idempotency gate — if key already exists, return existing result.
 *  2. Route quote (MultiCurrencyRouter).
 *  3. Persist swap record as PENDING.
 *  4. Execute via AgentExecutor (Circle API).
 *  5. Update record to SUBMITTED / FAILED.
 *  6. Persist fee ledger entries.
 *  7. On failure: exponential-backoff retry (up to MAX_RETRIES).
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { createSupabaseClient } from '../lib/supabase';
import { getAgentExecutor }     from '../lib/circle/agent-executor';
import { multiCurrencyRouter, FeeConfig, RouteQuote } from '../lib/circle/multi-currency-router';
import { log }                  from '../lib/logger';
import { TokenSymbol } from '../config/tokens';

// ── Constants ─────────────────────────────────────────────────────────────────

const MAX_RETRIES        = 3;
const RETRY_BASE_DELAY   = 1_500; // ms
const DEFAULT_FEE_CONFIG: FeeConfig = {
  platformFeeBps: 30,   // 0.30%
  agentFee: { mode: 'bps', value: 10 }, // 0.10%
};

// ── Types ─────────────────────────────────────────────────────────────────────

export type SwapInitiator = 'nanopay' | 'stream' | 'yield' | 'cowork' | 'manual';

export interface AgentSwapRequest {
  /** Caller-supplied idempotency key — must be globally unique per swap intent */
  idempotencyKey: string;
  /** Short-lived session key issued by AgentExecutor.createSession() (used for auth/validation) */
  sessionKey: string;
  /** Circle wallet ID to execute the swap from. Falls back to KEEPER_WALLET_ID env var if omitted. */
  walletId?: string;
  initiator: SwapInitiator;
  fromToken: TokenSymbol;
  toToken: TokenSymbol;
  fromAmount: number;
  /** Override default fee config for this swap */
  feeOverride?: Partial<FeeConfig>;
}

export interface AgentSwapResult {
  swapId: string;
  idempotencyKey: string;
  status: 'SUBMITTED' | 'CONFIRMED' | 'FAILED' | 'DUPLICATE';
  circleTransactionId?: string;
  route: RouteQuote;
  fromAmount: number;
  expectedToAmount: number;
  platformFeeAmount: number;
  agentFeeAmount: number;
  retryCount: number;
  errorMessage?: string;
}

// ── Service ───────────────────────────────────────────────────────────────────

export class AgentSwapService {
  private readonly supabase = createSupabaseClient();

  async executeSwap(request: AgentSwapRequest): Promise<AgentSwapResult> {
    const {
      idempotencyKey, sessionKey, walletId, initiator,
      fromToken, toToken, fromAmount, feeOverride,
    } = request;

    log.info('agent_swap.initiated', { idempotencyKey, initiator, fromToken, toToken, fromAmount });

    // ── 1. Idempotency Gate ──────────────────────────────────────────────────
    const existing = await this.findByIdempotencyKey(idempotencyKey);
    if (existing) {
      log.info('agent_swap.duplicate_detected', { idempotencyKey, status: existing.status });
      return this.toResult(existing, null);
    }

    // ── 2. Route Quote ───────────────────────────────────────────────────────
    const feeConfig: FeeConfig = {
      ...DEFAULT_FEE_CONFIG,
      ...feeOverride,
      agentFee: feeOverride?.agentFee ?? DEFAULT_FEE_CONFIG.agentFee,
    };

    const quote = await multiCurrencyRouter.quote(fromToken, toToken, fromAmount, feeConfig);

    // ── 3. Persist as PENDING ────────────────────────────────────────────────
    const swapRecord = await this.createSwapRecord({
      idempotencyKey,
      initiator,
      fromToken,
      toToken,
      fromAmount,
      route: quote,
      feeConfig,
    });

    // ── 4. Execute with retry ────────────────────────────────────────────────
    let lastError: Error | null = null;
    let circleTransactionId: string | undefined;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (attempt > 0) {
        const delay = RETRY_BASE_DELAY * 2 ** (attempt - 1);
        log.warn('agent_swap.retrying', { swapId: swapRecord.id, attempt, delayMs: delay });
        await sleep(delay);

        // Update retry counter in DB
        await this.supabase
          .from('automated_swaps')
          .update({ status: 'RETRYING', retry_count: attempt })
          .eq('id', swapRecord.id);
      }

      try {
        const result = await getAgentExecutor().executeSwap({
          walletId: walletId ?? process.env.KEEPER_WALLET_ID ?? '',
          fromToken,
          toToken,
          fromAmount: quote.netFromAmount,
          idempotencyKey: `${idempotencyKey}-exec-${attempt}`,
        });

        circleTransactionId = result.circleTxId;

        // ── 5. Mark SUBMITTED ────────────────────────────────────────────────
        await this.supabase
          .from('automated_swaps')
          .update({
            status:           'SUBMITTED',
            circle_tx_id:     circleTransactionId,
            to_amount_expected: quote.expectedToAmount,
            route_path:       quote.path,
            retry_count:      attempt,
          })
          .eq('id', swapRecord.id);

        // ── 6. Persist fee records ───────────────────────────────────────────
        await this.recordFees(swapRecord.id, fromToken, quote);

        log.info('agent_swap.submitted', {
          swapId: swapRecord.id,
          circleTransactionId,
          attempt,
        });

        return {
          swapId:              swapRecord.id,
          idempotencyKey,
          status:              'SUBMITTED',
          circleTransactionId,
          route:               quote,
          fromAmount,
          expectedToAmount:    quote.expectedToAmount,
          platformFeeAmount:   quote.platformFeeAmount,
          agentFeeAmount:      quote.agentFeeAmount,
          retryCount:          attempt,
        };

      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        log.error('agent_swap.attempt_failed', {
          swapId: swapRecord.id,
          attempt,
          error: lastError.message,
        });

        // Don't retry on validation / auth errors (4xx equivalent)
        if (this.isNonRetryable(lastError)) break;
      }
    }

    // ── 7. All attempts exhausted — mark FAILED ──────────────────────────────
    await this.supabase
      .from('automated_swaps')
      .update({ status: 'FAILED', last_error: lastError?.message })
      .eq('id', swapRecord.id);

    log.error('agent_swap.failed_permanently', {
      swapId: swapRecord.id,
      error: lastError?.message,
    });

    return {
      swapId:           swapRecord.id,
      idempotencyKey,
      status:           'FAILED',
      route:            quote,
      fromAmount,
      expectedToAmount: quote.expectedToAmount,
      platformFeeAmount: quote.platformFeeAmount,
      agentFeeAmount:   quote.agentFeeAmount,
      retryCount:       MAX_RETRIES,
      errorMessage:     lastError?.message,
    };
  }

  // ── Private Helpers ─────────────────────────────────────────────────────────

  private async createSwapRecord(params: {
    idempotencyKey: string;
    initiator: SwapInitiator;
    fromToken: TokenSymbol;
    toToken: TokenSymbol;
    fromAmount: number;
    route: RouteQuote;
    feeConfig: FeeConfig;
  }) {
    const { data, error } = await this.supabase
      .from('automated_swaps')
      .insert({
        idempotency_key:    params.idempotencyKey,
        initiator:          params.initiator,
        from_token:         params.fromToken,
        to_token:           params.toToken,
        from_amount:        params.fromAmount,
        platform_fee_bps:   params.feeConfig.platformFeeBps,
        platform_fee_amount: params.route.platformFeeAmount,
        agent_fee_amount:   params.route.agentFeeAmount,
        status:             'PENDING',
        retry_count:        0,
      })
      .select()
      .single<{ id: string; status: string }>();

    if (error) throw new Error(`Failed to create swap record: ${error.message}`);
    return data!;
  }

  private async findByIdempotencyKey(key: string) {
    const { data } = await this.supabase
      .from('automated_swaps')
      .select('*')
      .eq('idempotency_key', key)
      .maybeSingle<Record<string, unknown>>();
    return data ?? null;
  }

  private async recordFees(
    swapId: string,
    fromToken: TokenSymbol,
    quote: RouteQuote,
  ): Promise<void> {
    const entries = [
      {
        swap_id:       swapId,
        fee_type:      'platform',
        token_symbol:  fromToken,
        amount:        quote.platformFeeAmount,
        usd_equivalent: quote.platformFeeUsd,
        recipient:     'treasury',
      },
      ...(quote.agentFeeAmount > 0
        ? [{
            swap_id:       swapId,
            fee_type:      'agent',
            token_symbol:  fromToken,
            amount:        quote.agentFeeAmount,
            usd_equivalent: quote.agentFeeUsd,
            recipient:     'agent',
          }]
        : []),
    ];

    const { error } = await this.supabase.from('platform_fees').insert(entries);
    if (error) log.warn('fee_ledger.insert_failed', { swapId, error: error.message });
  }

  /** Non-retryable: validation errors, auth failures, insufficient balance */
  private isNonRetryable(err: Error): boolean {
    const msg = err.message.toLowerCase();
    return (
      msg.includes('invalid') ||
      msg.includes('unauthori') ||
      msg.includes('expired') ||
      msg.includes('revoked') ||
      msg.includes('insufficient')
    );
  }

  private toResult(
    row: Record<string, unknown>,
    _quote: RouteQuote | null,
  ): AgentSwapResult {
    return {
      swapId:            row['id'] as string,
      idempotencyKey:    row['idempotency_key'] as string,
      status:            'DUPLICATE',
      circleTransactionId: row['circle_tx_id'] as string | undefined,
      route:             {} as RouteQuote, // Existing record — no need to re-quote
      fromAmount:        row['from_amount'] as number,
      expectedToAmount:  row['to_amount_expected'] as number ?? 0,
      platformFeeAmount: row['platform_fee_amount'] as number ?? 0,
      agentFeeAmount:    row['agent_fee_amount'] as number ?? 0,
      retryCount:        row['retry_count'] as number ?? 0,
    };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const agentSwapService = new AgentSwapService();
