/**
 * lib/circle/multi-currency-router.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Responsible for:
 *  1. Determining the best swap route (direct vs. multi-hop).
 *  2. Fetching mock exchange rates (replace with real oracle in prod).
 *  3. Calculating & splitting Platform Fee + Agent Fee before execution.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import {
  TokenSymbol,
  getToken,
  convertAmount,
  hasDirectPool,
  toUsdValue,
} from '../../config/tokens';
import { log } from '../logger';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface FeeConfig {
  /** Platform fee in basis points (1 BPS = 0.01%).  Default: 30 BPS = 0.30% */
  platformFeeBps: number;
  /**
   * Agent fee — mutually exclusive modes:
   *   { mode: 'bps', value: 20 }    → 0.20% of fromAmount
   *   { mode: 'fixed', value: 0.5 } → 0.5 USDC flat (in fromToken units)
   */
  agentFee: { mode: 'bps' | 'fixed'; value: number } | null;
}

export interface RouteStep {
  from: TokenSymbol;
  to: TokenSymbol;
  /** Mock rate: 1 unit of `from` = rate units of `to` */
  rate: number;
  /** Estimated slippage on this hop */
  slippagePct: number;
}

export interface RouteQuote {
  path: TokenSymbol[];          // e.g. ['USDC', 'EURC', 'cirBTC']
  steps: RouteStep[];
  /** fromAmount after fees are deducted (this goes to the actual swap) */
  netFromAmount: number;
  /** Expected to-amount at current mock rates */
  expectedToAmount: number;
  platformFeeAmount: number;    // in fromToken
  agentFeeAmount: number;       // in fromToken
  totalFeeAmount: number;       // in fromToken
  platformFeeUsd: number;
  agentFeeUsd: number;
  /** Heuristic confidence score 0–100 */
  confidenceScore: number;
}

// ── Mock Rate Table ───────────────────────────────────────────────────────────
// In production, poll Circle's price feed or an on-chain oracle.

interface PoolRate {
  rate: number;        // to/from ratio
  slippagePct: number; // simulated slippage
  liquidityUsd: number;
}

const MOCK_POOL_RATES: Record<string, PoolRate> = {
  'USDC-EURC':  { rate: 0.9259,  slippagePct: 0.05, liquidityUsd: 5_000_000 },
  'EURC-USDC':  { rate: 1.08,    slippagePct: 0.05, liquidityUsd: 5_000_000 },
  'EURC-cirBTC':{ rate: 0.0000161, slippagePct: 0.15, liquidityUsd: 2_000_000 },
  'cirBTC-EURC':{ rate: 62_000,  slippagePct: 0.15, liquidityUsd: 2_000_000 },
  'USDC-cirBTC':{ rate: 0.0000149, slippagePct: 0.25, liquidityUsd: 800_000 }, // low liquidity
  'cirBTC-USDC':{ rate: 67_000,  slippagePct: 0.25, liquidityUsd: 800_000 },
};

// ── MultiCurrencyRouter ───────────────────────────────────────────────────────

export class MultiCurrencyRouter {

  // ── Public API ──────────────────────────────────────────────────────────────

  /**
   * Produce a full quote including route, fees, and expected output.
   * This is the only method AgentSwapService needs to call.
   */
  async quote(
    fromToken: TokenSymbol,
    toToken: TokenSymbol,
    fromAmount: number,
    feeConfig: FeeConfig,
  ): Promise<RouteQuote> {
    // 1. Deduct fees first (fees are always charged on the input side)
    const { platformFeeAmount, agentFeeAmount } = this.calculateFees(
      fromAmount, fromToken, feeConfig,
    );
    const totalFeeAmount = platformFeeAmount + agentFeeAmount;
    const netFromAmount  = fromAmount - totalFeeAmount;

    if (netFromAmount <= 0) {
      throw new Error('Input amount too small to cover fees');
    }

    // 2. Find best route
    const route = this.findBestRoute(fromToken, toToken, netFromAmount);

    // 3. Simulate the swap through route steps
    const expectedToAmount = this.simulateRoute(route.steps, netFromAmount);

    const platformFeeUsd = toUsdValue(platformFeeAmount, fromToken);
    const agentFeeUsd    = toUsdValue(agentFeeAmount,    fromToken);

    const result: RouteQuote = {
      path:              route.path,
      steps:             route.steps,
      netFromAmount,
      expectedToAmount,
      platformFeeAmount,
      agentFeeAmount,
      totalFeeAmount,
      platformFeeUsd,
      agentFeeUsd,
      confidenceScore:   route.confidenceScore,
    };

    log.info('router.quote', {
      fromToken,
      toToken,
      fromAmount,
      path:             route.path.join('→'),
      expectedToAmount: result.expectedToAmount.toFixed(8),
      totalFeeUsd:      (platformFeeUsd + agentFeeUsd).toFixed(4),
    });

    return result;
  }

  // ── Routing Logic ───────────────────────────────────────────────────────────

  private findBestRoute(
    from: TokenSymbol,
    to:   TokenSymbol,
    amount: number,
  ): { path: TokenSymbol[]; steps: RouteStep[]; confidenceScore: number } {

    // Strategy 1: Direct swap if pool exists
    if (hasDirectPool(from, to)) {
      const directStep = this.buildStep(from, to);
      return {
        path:            [from, to],
        steps:           [directStep],
        confidenceScore: this.computeConfidence([directStep], amount),
      };
    }

    // Strategy 2: Try all 1-hop intermediaries
    const intermediaries: TokenSymbol[] = ['USDC', 'EURC', 'cirBTC'];
    const candidates: Array<{
      path: TokenSymbol[];
      steps: RouteStep[];
      output: number;
      confidenceScore: number;
    }> = [];

    for (const mid of intermediaries) {
      if (mid === from || mid === to) continue;
      if (hasDirectPool(from, mid) && hasDirectPool(mid, to)) {
        const step1 = this.buildStep(from, mid);
        const step2 = this.buildStep(mid, to);
        const steps = [step1, step2];
        const output = this.simulateRoute(steps, amount);
        candidates.push({
          path: [from, mid, to],
          steps,
          output,
          confidenceScore: this.computeConfidence(steps, amount),
        });
      }
    }

    if (candidates.length === 0) {
      throw new Error(`No valid route found: ${from} → ${to}`);
    }

    // Pick route with highest expected output (best rate for user)
    candidates.sort((a, b) => b.output - a.output);
    const best = candidates[0]!;

    log.info('router.best_route_selected', {
      from,
      to,
      path: best.path.join('→'),
      outputVsDirect: candidates.map((c) => `${c.path.join('→')}=${c.output.toFixed(8)}`),
    });

    return { path: best.path, steps: best.steps, confidenceScore: best.confidenceScore };
  }

  private buildStep(from: TokenSymbol, to: TokenSymbol): RouteStep {
    const key  = `${from}-${to}`;
    const pool = MOCK_POOL_RATES[key];
    if (!pool) throw new Error(`No pool rate for ${key}`);
    return { from, to, rate: pool.rate, slippagePct: pool.slippagePct };
  }

  /** Walk through a multi-step route and apply rate + slippage at each hop */
  private simulateRoute(steps: RouteStep[], inputAmount: number): number {
    let amount = inputAmount;
    for (const step of steps) {
      const afterRate     = amount * step.rate;
      const afterSlippage = afterRate * (1 - step.slippagePct / 100);
      amount = afterSlippage;
    }
    return amount;
  }

  /**
   * Heuristic: lower slippage + higher pool liquidity = higher confidence.
   * Score 0–100.
   */
  private computeConfidence(steps: RouteStep[], amount: number): number {
    const totalSlippage = steps.reduce((s, step) => s + step.slippagePct, 0);
    const minLiquidity  = Math.min(
      ...steps.map((s) => MOCK_POOL_RATES[`${s.from}-${s.to}`]?.liquidityUsd ?? 0),
    );
    const liquidityRatio = Math.min(minLiquidity / (amount * 10), 1); // headroom factor
    const slippageScore  = Math.max(0, 100 - totalSlippage * 20);
    return Math.round(slippageScore * 0.6 + liquidityRatio * 100 * 0.4);
  }

  // ── Fee Engine ──────────────────────────────────────────────────────────────

  private calculateFees(
    fromAmount: number,
    fromToken: TokenSymbol,
    feeConfig: FeeConfig,
  ): { platformFeeAmount: number; agentFeeAmount: number } {
    // Platform fee (always BPS)
    const platformFeeAmount = fromAmount * (feeConfig.platformFeeBps / 10_000);

    // Agent fee (BPS or fixed)
    let agentFeeAmount = 0;
    if (feeConfig.agentFee) {
      agentFeeAmount =
        feeConfig.agentFee.mode === 'bps'
          ? fromAmount * (feeConfig.agentFee.value / 10_000)
          : feeConfig.agentFee.value; // fixed in fromToken units
    }

    log.debug('fee_engine.calculated', {
      fromToken,
      fromAmount,
      platformFeeBps: feeConfig.platformFeeBps,
      platformFeeAmount: platformFeeAmount.toFixed(8),
      agentFee: feeConfig.agentFee,
      agentFeeAmount: agentFeeAmount.toFixed(8),
    });

    return { platformFeeAmount, agentFeeAmount };
  }

  // ── Public Rate Getter (for UI display) ─────────────────────────────────────

  getSpotRate(from: TokenSymbol, to: TokenSymbol): number {
    const key  = `${from}-${to}`;
    const pool = MOCK_POOL_RATES[key];
    if (pool) return pool.rate;
    // Fall back to USD-bridged rate
    return convertAmount(1, from, to);
  }
}

export const multiCurrencyRouter = new MultiCurrencyRouter();
