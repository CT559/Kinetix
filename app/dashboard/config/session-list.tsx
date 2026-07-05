/**
 * app/dashboard/config/session-list.tsx
 * ─────────────────────────────────────────────────────────────────────────────
 * Displays the list of agent_sessions as cards, each card showing:
 *   - Today's volume progress bar (matching the Overview page style)
 *   - Badges for allowed tokens
 *   - "Reset quota" button (sets used_today_usd back to 0)
 *   - "Revoke" button (sets revoked = true) — requires confirmation before
 *     executing
 * ─────────────────────────────────────────────────────────────────────────────
 */

"use client";

import { useState, useTransition } from "react";
import {
  Wallet,
  ShieldOff,
  RotateCcw,
  Clock,
  Coins,
  Loader2,
  AlertCircle,
} from "lucide-react";
import { revokeAgentSession, resetDailyUsage } from "./actions";
import type { AgentSessionFull } from "./page";

const TOKEN_TEXT_COLOR: Record<string, string> = {
  USDC: "text-neon-cyan bg-neon-cyan/10 ring-neon-cyan/20",
  EURC: "text-neon-violet bg-neon-violet/10 ring-neon-violet/20",
  cirBTC: "text-neon-amber bg-neon-amber/10 ring-neon-amber/20",
};

export function SessionList({
  sessions,
  emptyMessage,
}: {
  sessions: AgentSessionFull[];
  emptyMessage: string;
}) {
  if (sessions.length === 0) {
    return emptyMessage ? (
      <div className="rounded-2xl border border-dashed border-white/[0.1] bg-white/[0.015] py-12 text-center">
        <p className="text-sm text-zinc-600">{emptyMessage}</p>
      </div>
    ) : null;
  }

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {sessions.map((session) => (
        <SessionCard key={session.id} session={session} />
      ))}
    </div>
  );
}

function SessionCard({ session }: { session: AgentSessionFull }) {
  const [isPending, startTransition] = useTransition();
  const [showConfirmRevoke, setShowConfirmRevoke] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const pct =
    session.daily_limit_usd > 0
      ? Math.min(100, (session.used_today_usd / session.daily_limit_usd) * 100)
      : 0;

  const isHot = pct >= 85;
  const isWarm = pct >= 60 && pct < 85;
  const barGradient = isHot
    ? "from-neon-rose to-orange-400"
    : isWarm
      ? "from-neon-amber to-yellow-300"
      : "from-neon-cyan to-neon-violet";
  const pctColor = isHot ? "text-neon-rose" : isWarm ? "text-neon-amber" : "text-neon-cyan";

  const isExpired = new Date(session.expires_at) < new Date();

  function handleRevoke() {
    setActionError(null);
    startTransition(async () => {
      const res = await revokeAgentSession(session.id);
      if (!res.success) setActionError(res.message);
      setShowConfirmRevoke(false);
    });
  }

  function handleReset() {
    setActionError(null);
    startTransition(async () => {
      const res = await resetDailyUsage(session.id);
      if (!res.success) setActionError(res.message);
    });
  }

  return (
    <div
      className={`rounded-2xl border bg-white/[0.025] p-5 backdrop-blur-xl transition-opacity ${
        session.revoked ? "border-white/[0.05] opacity-50" : "border-white/[0.07]"
      }`}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/[0.05]">
            <Wallet size={14} className="text-zinc-400" />
          </div>
          <div>
            <p className="text-sm font-semibold text-zinc-200">{session.agent_id}</p>
            <p className="font-mono text-[10px] text-zinc-600">
              {truncateId(session.wallet_id)}
            </p>
          </div>
        </div>

        {session.revoked ? (
          <span className="rounded-full bg-zinc-500/10 px-2.5 py-1 text-[10px] font-semibold text-zinc-500 ring-1 ring-zinc-500/20">
            Revoked
          </span>
        ) : isExpired ? (
          <span className="rounded-full bg-neon-amber/10 px-2.5 py-1 text-[10px] font-semibold text-neon-amber ring-1 ring-neon-amber/20">
            Expired
          </span>
        ) : (
          <span className="rounded-full bg-neon-emerald/10 px-2.5 py-1 text-[10px] font-semibold text-neon-emerald ring-1 ring-neon-emerald/20">
            Active
          </span>
        )}
      </div>

      {/* Allowed tokens */}
      <div className="mt-3 flex items-center gap-1.5">
        <Coins size={12} className="text-zinc-600" />
        {session.allowed_tokens.map((token) => (
          <span
            key={token}
            className={`rounded-md px-2 py-0.5 text-[10px] font-bold ring-1 ${
              TOKEN_TEXT_COLOR[token] ?? "text-zinc-400 bg-zinc-500/10 ring-zinc-500/20"
            }`}
          >
            {token}
          </span>
        ))}
      </div>

      {/* Progress bar */}
      <div className="mt-4">
        <div className="flex items-center justify-between mb-1.5">
          <span className="text-[11px] text-zinc-500">Today's volume</span>
          <span className={`text-xs font-bold tabular-nums ${pctColor}`}>
            {pct.toFixed(1)}%
          </span>
        </div>
        <div className="h-2 w-full overflow-hidden rounded-full bg-white/[0.06]">
          <div
            className={`h-full rounded-full bg-gradient-to-r ${barGradient} transition-all duration-500`}
            style={{ width: `${pct}%` }}
          />
        </div>
        <div className="mt-1.5 flex items-center justify-between text-[10px] text-zinc-600">
          <span className="tabular-nums">{formatUsd(session.used_today_usd)}</span>
          <span className="tabular-nums">/ {formatUsd(session.daily_limit_usd)}</span>
        </div>
      </div>

      {/* Limits info */}
      <div className="mt-3 flex items-center justify-between text-[11px] text-zinc-600">
        <span>Max per swap: {formatUsd(session.max_swap_usd)}</span>
        <span className="flex items-center gap-1">
          <Clock size={10} />
          {formatExpiry(session.expires_at)}
        </span>
      </div>

      {actionError && (
        <div className="mt-3 flex items-center gap-1.5 rounded-lg bg-neon-rose/[0.06] px-2.5 py-1.5 text-[11px] text-neon-rose">
          <AlertCircle size={12} />
          {actionError}
        </div>
      )}

      {/* Actions */}
      {!session.revoked && (
        <div className="mt-4 flex items-center gap-2 border-t border-white/[0.06] pt-3">
          <button
            onClick={handleReset}
            disabled={isPending}
            className="flex items-center gap-1.5 rounded-lg bg-white/[0.04] px-3 py-1.5 text-[11px] font-medium text-zinc-400 transition-colors hover:bg-white/[0.08] hover:text-zinc-200 disabled:opacity-50"
          >
            {isPending ? <Loader2 size={11} className="animate-spin" /> : <RotateCcw size={11} />}
            Reset quota
          </button>

          {!showConfirmRevoke ? (
            <button
              onClick={() => setShowConfirmRevoke(true)}
              disabled={isPending}
              className="ml-auto flex items-center gap-1.5 rounded-lg bg-neon-rose/[0.08] px-3 py-1.5 text-[11px] font-medium text-neon-rose transition-colors hover:bg-neon-rose/[0.15] disabled:opacity-50"
            >
              <ShieldOff size={11} />
              Revoke
            </button>
          ) : (
            <div className="ml-auto flex items-center gap-1.5">
              <span className="text-[10px] text-zinc-500">Are you sure?</span>
              <button
                onClick={handleRevoke}
                disabled={isPending}
                className="rounded-lg bg-neon-rose px-2.5 py-1 text-[11px] font-bold text-base-950 transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {isPending ? <Loader2 size={11} className="animate-spin" /> : "Confirm"}
              </button>
              <button
                onClick={() => setShowConfirmRevoke(false)}
                disabled={isPending}
                className="rounded-lg bg-white/[0.05] px-2.5 py-1 text-[11px] text-zinc-400 hover:bg-white/[0.08]"
              >
                Cancel
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── Helpers ───────────────────────────────────────────────────────────────────────

function formatUsd(value: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  }).format(value);
}

function truncateId(id: string): string {
  if (id.length <= 16) return id;
  return `${id.slice(0, 8)}...${id.slice(-6)}`;
}

function formatExpiry(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const diffMs = d.getTime() - now.getTime();
  const diffH = Math.round(diffMs / 3_600_000);

  if (diffMs < 0) return "Expired";
  if (diffH < 24) return `${diffH}h left`;
  return `${Math.round(diffH / 24)} days left`;
}
