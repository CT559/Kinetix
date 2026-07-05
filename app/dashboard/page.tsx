/**
 * app/dashboard/page.tsx
 * ─────────────────────────────────────────────────────────────────────────────
 * Kinetix — Dashboard Overview
 *
 * Server Component: fetches directly from Supabase (service role, server-side
 * only) — never exposes the key to the client.
 *
 *   Section 1: Metrics Cards — total volume + an estimated balance per token
 *              (derived from extended_transaction_history, not the actual
 *              wallet balance, since this layer is non-custodial — this is
 *              an "estimate of the cash flow processed through the system").
 *   Section 2: Daily Limit Tracker — reads agent_sessions, draws the progress bar.
 *   Section 3: Real-time transaction history table from extended_transaction_history.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { createClient } from "@supabase/supabase-js";
import {
  ArrowUpRight,
  ArrowDownRight,
  Wallet,
  TrendingUp,
  Gauge,
  CircleDollarSign,
  CheckCircle2,
  XCircle,
  Clock,
} from "lucide-react";

export const dynamic = "force-dynamic"; // always fetch the latest data

// ── Types matching the actual schema used in the webhook handler ─────────────

interface ExtendedTxRow {
  id: string;
  automated_swap_id: string | null;
  circle_event_type: string;
  circle_tx_hash: string | null;
  token_symbol: string | null;
  raw_amount: number | null;
  usd_value: number | null;
  gas_used: number | null;
  received_at: string;
}

interface AgentSessionRow {
  id: string;
  agent_id: string;
  used_today_usd: number;
  daily_limit_usd: number;
}

interface AutomatedSwapRow {
  id: string;
  status: string;
  from_token: string;
  to_token: string;
}

// ── Token display config — colors + icon representing each token ────────────

const TOKEN_STYLES: Record<
  string,
  { gradient: string; ring: string; label: string }
> = {
  USDC: {
    gradient: "from-blue-400 to-cyan-400",
    ring: "ring-blue-400/20",
    label: "USDC",
  },
  EURC: {
    gradient: "from-violet-400 to-fuchsia-400",
    ring: "ring-violet-400/20",
    label: "EURC",
  },
  cirBTC: {
    gradient: "from-amber-400 to-orange-500",
    ring: "ring-amber-400/20",
    label: "cirBTC",
  },
};

function tokenStyle(symbol: string | null) {
  return (
    TOKEN_STYLES[symbol ?? ""] ?? {
      gradient: "from-zinc-500 to-zinc-600",
      ring: "ring-zinc-500/20",
      label: symbol ?? "—",
    }
  );
}

// ── Data fetching (server-side, service role) ─────────────────────────────────

async function getSupabaseAdmin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error("Missing Supabase env vars (NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)");
  }
  return createClient(url, key, { auth: { persistSession: false } });
}

async function fetchDashboardData() {
  const supabase = await getSupabaseAdmin();

  const [historyRes, sessionsRes, swapsRes] = await Promise.all([
    supabase
      .from("extended_transaction_history")
      .select(
        "id, automated_swap_id, circle_event_type, circle_tx_hash, token_symbol, raw_amount, usd_value, gas_used, received_at",
      )
      .order("received_at", { ascending: false })
      .limit(25),
    supabase
      .from("agent_sessions")
      .select("id, agent_id, used_today_usd, daily_limit_usd")
      .eq("revoked", false)
      .order("updated_at", { ascending: false })
      .limit(5),
    supabase
      .from("automated_swaps")
      .select("id, status, from_token, to_token"),
  ]);

  const history = (historyRes.data ?? []) as ExtendedTxRow[];
  const sessions = (sessionsRes.data ?? []) as AgentSessionRow[];
  const swaps = (swapsRes.data ?? []) as AutomatedSwapRow[];

  return { history, sessions, swaps, errors: [historyRes.error, sessionsRes.error, swapsRes.error].filter(Boolean) };
}

// ── Page ────────────────────────────────────────────────────────────────────

export default async function DashboardPage() {
  const { history, sessions, swaps } = await fetchDashboardData();

  // ── Compute metrics from real data ──────────────────────────────────────
  const totalVolumeUsd = history.reduce((sum, row) => sum + (row.usd_value ?? 0), 0);

  const confirmedCount = swaps.filter((s) => s.status === "CONFIRMED").length;
  const failedCount = swaps.filter((s) => s.status === "FAILED").length;
  const successRate =
    confirmedCount + failedCount > 0
      ? (confirmedCount / (confirmedCount + failedCount)) * 100
      : 0;

  // Estimate cash flow processed per token (group by token_symbol)
  const tokenVolumes = history.reduce<Record<string, number>>((acc, row) => {
    const sym = row.token_symbol ?? "UNKNOWN";
    acc[sym] = (acc[sym] ?? 0) + (row.raw_amount ?? 0);
    return acc;
  }, {});

  return (
    <div className="space-y-10">
      {/* ── Header ─────────────────────────────────────────────────────────── */}
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-zinc-50">
          Overview
        </h1>
        <p className="mt-1 text-sm text-zinc-500">
          Real-time status of the Agentic Payment Layer on Arc Testnet.
        </p>
      </div>

      {/* ══ SECTION 1 — Metrics Cards ════════════════════════════════════════ */}
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <MetricCard
          icon={TrendingUp}
          label="Total volume processed"
          value={formatUsd(totalVolumeUsd)}
          accent="cyan"
          sub={`${history.length} most recent events`}
        />
        <MetricCard
          icon={CheckCircle2}
          label="Success rate"
          value={`${successRate.toFixed(1)}%`}
          accent="emerald"
          sub={`${confirmedCount} confirmed · ${failedCount} failed`}
        />
        {(["USDC", "EURC", "cirBTC"] as const).map((sym) => {
          const style = tokenStyle(sym);
          const amount = tokenVolumes[sym] ?? 0;
          return (
            <TokenCard
              key={sym}
              symbol={sym}
              amount={amount}
              gradient={style.gradient}
              ring={style.ring}
            />
          );
        })}
      </section>

      {/* ══ SECTION 2 — Daily Limit Tracker ═════════════════════════════════ */}
      <section>
        <div className="mb-4 flex items-center gap-2">
          <Gauge size={16} className="text-zinc-500" />
          <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-400">
            Daily Volume Limit
          </h2>
        </div>

        {sessions.length === 0 ? (
          <EmptyState message="No active agent sessions yet." />
        ) : (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {sessions.map((session) => (
              <DailyLimitCard key={session.id} session={session} />
            ))}
          </div>
        )}
      </section>

      {/* ══ SECTION 3 — Transaction history table ══════════════════════════ */}
      <section>
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Clock size={16} className="text-zinc-500" />
            <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-400">
              Recent Transaction History
            </h2>
          </div>
          <span className="text-xs text-zinc-600">
            Updated in real time via webhook
          </span>
        </div>

        <TransactionTable rows={history} />
      </section>
    </div>
  );
}

// ── Components ──────────────────────────────────────────────────────────────

function MetricCard({
  icon: Icon,
  label,
  value,
  sub,
  accent,
}: {
  icon: React.ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
  label: string;
  value: string;
  sub: string;
  accent: "cyan" | "emerald";
}) {
  const accentClasses =
    accent === "cyan"
      ? "text-cyan-300 bg-cyan-400/10 ring-cyan-400/20"
      : "text-emerald-300 bg-emerald-400/10 ring-emerald-400/20";

  return (
    <div className="group relative overflow-hidden rounded-2xl border border-white/[0.06] bg-white/[0.02] p-5 backdrop-blur-xl transition-colors hover:border-white/[0.1]">
      <div className="flex items-start justify-between">
        <div>
          <p className="text-xs font-medium text-zinc-500">{label}</p>
          <p className="mt-2 text-2xl font-semibold tracking-tight text-zinc-50">
            {value}
          </p>
          <p className="mt-1 text-[11px] text-zinc-600">{sub}</p>
        </div>
        <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ring-1 ${accentClasses}`}>
          <Icon size={16} strokeWidth={2} />
        </div>
      </div>
    </div>
  );
}

function TokenCard({
  symbol,
  amount,
  gradient,
  ring,
}: {
  symbol: string;
  amount: number;
  gradient: string;
  ring: string;
}) {
  return (
    <div className={`group relative overflow-hidden rounded-2xl border border-white/[0.06] bg-white/[0.02] p-5 backdrop-blur-xl ring-1 ${ring} transition-colors hover:border-white/[0.1]`}>
      <div className="flex items-start justify-between">
        <div>
          <p className="text-xs font-medium text-zinc-500">Processed</p>
          <p className="mt-2 text-2xl font-semibold tracking-tight text-zinc-50">
            {formatAmount(amount)}
          </p>
          <p className="mt-1 text-[11px] font-medium text-zinc-600">{symbol}</p>
        </div>
        <div
          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br ${gradient} text-[10px] font-bold text-black shadow-lg`}
        >
          {symbol.slice(0, 1)}
        </div>
      </div>
    </div>
  );
}

function DailyLimitCard({ session }: { session: AgentSessionRow }) {
  const pct =
    session.daily_limit_usd > 0
      ? Math.min(100, (session.used_today_usd / session.daily_limit_usd) * 100)
      : 0;

  // Color + glow change based on usage level — this page's signature interaction
  const isHot = pct >= 85;
  const isWarm = pct >= 60 && pct < 85;

  const barGradient = isHot
    ? "from-rose-500 to-orange-400"
    : isWarm
      ? "from-amber-400 to-yellow-300"
      : "from-cyan-400 to-violet-500";

  const glow = isHot
    ? "shadow-[0_0_14px_rgba(244,63,94,0.55)]"
    : isWarm
      ? "shadow-[0_0_14px_rgba(251,191,36,0.45)]"
      : "shadow-[0_0_14px_rgba(34,211,238,0.4)]";

  return (
    <div className="rounded-2xl border border-white/[0.06] bg-white/[0.02] p-5 backdrop-blur-xl">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <Wallet size={15} className="text-zinc-500" />
          <span className="text-sm font-medium text-zinc-200">{session.agent_id}</span>
        </div>
        <span
          className={`text-xs font-semibold tabular-nums ${
            isHot ? "text-rose-300" : isWarm ? "text-amber-300" : "text-cyan-300"
          }`}
        >
          {pct.toFixed(1)}%
        </span>
      </div>

      <div className="mt-4 h-2.5 w-full overflow-hidden rounded-full bg-white/[0.06]">
        <div
          className={`h-full rounded-full bg-gradient-to-r ${barGradient} ${glow} transition-all duration-700 ease-out`}
          style={{ width: `${pct}%` }}
        />
      </div>

      <div className="mt-2.5 flex items-center justify-between text-[11px] text-zinc-600">
        <span className="tabular-nums">{formatUsd(session.used_today_usd)} used</span>
        <span className="tabular-nums">limit {formatUsd(session.daily_limit_usd)}</span>
      </div>
    </div>
  );
}

function TransactionTable({ rows }: { rows: ExtendedTxRow[] }) {
  if (rows.length === 0) {
    return <EmptyState message="No transactions recorded via webhook yet." />;
  }

  return (
    <div className="overflow-hidden rounded-2xl border border-white/[0.06] bg-white/[0.02] backdrop-blur-xl">
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-white/[0.06] text-[11px] uppercase tracking-wider text-zinc-500">
              <th className="px-5 py-3.5 font-medium">Tx Hash</th>
              <th className="px-5 py-3.5 font-medium">Event Type</th>
              <th className="px-5 py-3.5 font-medium">Token</th>
              <th className="px-5 py-3.5 font-medium text-right">Amount</th>
              <th className="px-5 py-3.5 font-medium text-right">USD Value</th>
              <th className="px-5 py-3.5 font-medium">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/[0.04]">
            {rows.map((row) => (
              <TransactionRow key={row.id} row={row} />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function TransactionRow({ row }: { row: ExtendedTxRow }) {
  const style = tokenStyle(row.token_symbol);
  const status = inferStatus(row.circle_event_type);

  return (
    <tr className="transition-colors hover:bg-white/[0.02]">
      <td className="px-5 py-3.5">
        <span className="font-mono text-xs text-zinc-400">
          {truncateHash(row.circle_tx_hash)}
        </span>
      </td>
      <td className="px-5 py-3.5">
        <span className="text-xs text-zinc-400">{row.circle_event_type}</span>
      </td>
      <td className="px-5 py-3.5">
        <span
          className={`inline-flex items-center gap-1.5 rounded-full bg-gradient-to-r ${style.gradient} bg-clip-text text-xs font-semibold text-transparent`}
        >
          {style.label}
        </span>
      </td>
      <td className="px-5 py-3.5 text-right">
        <span className="font-mono text-xs tabular-nums text-zinc-300">
          {formatAmount(row.raw_amount ?? 0)}
        </span>
      </td>
      <td className="px-5 py-3.5 text-right">
        <span className="font-mono text-xs tabular-nums text-zinc-400">
          {formatUsd(row.usd_value ?? 0)}
        </span>
      </td>
      <td className="px-5 py-3.5">
        <StatusBadge status={status} />
      </td>
    </tr>
  );
}

function StatusBadge({ status }: { status: "CONFIRMED" | "FAILED" | "PENDING" }) {
  if (status === "CONFIRMED") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-400/10 px-2.5 py-1 text-[11px] font-medium text-emerald-300 ring-1 ring-emerald-400/20">
        <CheckCircle2 size={11} />
        Confirmed
      </span>
    );
  }
  if (status === "FAILED") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-rose-400/10 px-2.5 py-1 text-[11px] font-medium text-rose-300 ring-1 ring-rose-400/20">
        <XCircle size={11} />
        Failed
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-zinc-400/10 px-2.5 py-1 text-[11px] font-medium text-zinc-400 ring-1 ring-zinc-400/20">
      <Clock size={11} />
      Pending
    </span>
  );
}

function EmptyState({ message }: { message: string }) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-white/[0.08] bg-white/[0.01] py-16 text-center">
      <CircleDollarSign size={28} className="text-zinc-700" />
      <p className="max-w-xs text-sm text-zinc-600">{message}</p>
    </div>
  );
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function formatUsd(value: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

function formatAmount(value: number): string {
  return new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  }).format(value);
}

function truncateHash(hash: string | null): string {
  if (!hash) return "—";
  if (hash.length <= 14) return hash;
  return `${hash.slice(0, 6)}...${hash.slice(-4)}`;
}

function inferStatus(eventType: string): "CONFIRMED" | "FAILED" | "PENDING" {
  const lower = eventType.toLowerCase();
  if (lower.includes("confirm") || lower.includes("complete")) return "CONFIRMED";
  if (lower.includes("fail")) return "FAILED";
  return "PENDING";
}
