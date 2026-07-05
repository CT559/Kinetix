/**
 * app/dashboard/page.tsx
 * ─────────────────────────────────────────────────────────────────────────────
 * Kinetix — Dashboard Tổng quan (Web3 Neon)
 *
 * Server Component — fetch trực tiếp Supabase bằng service role, server-side.
 *   Khu vực 1: Metrics Cards (glassmorphism + neon ring)
 *   Khu vực 2: Daily Limit Tracker (agent_sessions)
 *   Khu vực 3: Bảng lịch sử giao dịch (extended_transaction_history)
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { createClient } from "@supabase/supabase-js";
import {
  ArrowUpRight,
  Wallet,
  TrendingUp,
  Gauge,
  CircleDollarSign,
  CheckCircle2,
  XCircle,
  Clock,
  Sparkles,
} from "lucide-react";

export const dynamic = "force-dynamic";

// ── Types khớp schema thực tế (webhook handler) ───────────────────────────────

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

// ── Token style map ────────────────────────────────────────────────────────────

const TOKEN_STYLES: Record<
  string,
  { gradient: string; glow: string; text: string; letter: string }
> = {
  USDC: {
    gradient: "from-sky-400 to-neon-cyan",
    glow: "shadow-[0_0_18px_rgba(34,211,238,0.35)]",
    text: "text-neon-cyan",
    letter: "U",
  },
  EURC: {
    gradient: "from-neon-violet to-neon-magenta",
    glow: "shadow-[0_0_18px_rgba(167,139,250,0.35)]",
    text: "text-neon-violet",
    letter: "E",
  },
  cirBTC: {
    gradient: "from-neon-amber to-orange-500",
    glow: "shadow-[0_0_18px_rgba(251,191,36,0.35)]",
    text: "text-neon-amber",
    letter: "B",
  },
};

function tokenStyle(symbol: string | null) {
  return (
    TOKEN_STYLES[symbol ?? ""] ?? {
      gradient: "from-zinc-500 to-zinc-600",
      glow: "",
      text: "text-zinc-400",
      letter: (symbol ?? "?").slice(0, 1),
    }
  );
}

// ── Data fetching ───────────────────────────────────────────────────────────────

async function getSupabaseAdmin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error(
      "Missing Supabase env vars (NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)",
    );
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
    supabase.from("automated_swaps").select("id, status, from_token, to_token"),
  ]);

  return {
    history: (historyRes.data ?? []) as ExtendedTxRow[],
    sessions: (sessionsRes.data ?? []) as AgentSessionRow[],
    swaps: (swapsRes.data ?? []) as AutomatedSwapRow[],
  };
}

// ── Page ────────────────────────────────────────────────────────────────────────

export default async function DashboardPage() {
  const { history, sessions, swaps } = await fetchDashboardData();

  const totalVolumeUsd = history.reduce((sum, row) => sum + (row.usd_value ?? 0), 0);
  const confirmedCount = swaps.filter((s) => s.status === "CONFIRMED").length;
  const failedCount = swaps.filter((s) => s.status === "FAILED").length;
  const successRate =
    confirmedCount + failedCount > 0
      ? (confirmedCount / (confirmedCount + failedCount)) * 100
      : 0;

  const tokenVolumes = history.reduce<Record<string, number>>((acc, row) => {
    const sym = row.token_symbol ?? "UNKNOWN";
    acc[sym] = (acc[sym] ?? 0) + (row.raw_amount ?? 0);
    return acc;
  }, {});

  return (
    <div className="space-y-10">
      {/* ── Header ─────────────────────────────────────────────────────────── */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-zinc-50 flex items-center gap-2">
            Tổng quan
            <Sparkles size={16} className="text-neon-cyan" />
          </h1>
          <p className="mt-1 text-sm text-zinc-500">
            Trạng thái real-time của Agentic Payment Layer trên Arc Testnet.
          </p>
        </div>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-neon-cyan/20 bg-neon-cyan/[0.06] px-3 py-1.5 text-[11px] font-medium text-neon-cyan">
          <span className="h-1.5 w-1.5 rounded-full bg-neon-cyan shadow-[0_0_6px_rgba(34,211,238,0.9)]" />
          Webhook Active
        </span>
      </div>

      {/* ══ KHU VỰC 1 — Metrics Cards ════════════════════════════════════════ */}
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
        <MetricCard
          icon={TrendingUp}
          label="Tổng volume xử lý"
          value={formatUsd(totalVolumeUsd)}
          sub={`${history.length} sự kiện gần nhất`}
          accentText="text-neon-cyan"
          accentBg="bg-neon-cyan/10"
          accentRing="ring-neon-cyan/20"
        />
        <MetricCard
          icon={CheckCircle2}
          label="Tỷ lệ thành công"
          value={`${successRate.toFixed(1)}%`}
          sub={`${confirmedCount} thành công · ${failedCount} thất bại`}
          accentText="text-neon-emerald"
          accentBg="bg-neon-emerald/10"
          accentRing="ring-neon-emerald/20"
        />
        {(["USDC", "EURC", "cirBTC"] as const).map((sym) => (
          <TokenCard key={sym} symbol={sym} amount={tokenVolumes[sym] ?? 0} />
        ))}
      </section>

      {/* ══ KHU VỰC 2 — Daily Limit Tracker ═════════════════════════════════ */}
      <section>
        <SectionHeader icon={Gauge} title="Hạn mức Volume trong ngày" />
        {sessions.length === 0 ? (
          <EmptyState message="Chưa có agent session nào đang hoạt động." />
        ) : (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {sessions.map((session) => (
              <DailyLimitCard key={session.id} session={session} />
            ))}
          </div>
        )}
      </section>

      {/* ══ KHU VỰC 3 — Bảng lịch sử giao dịch ══════════════════════════════ */}
      <section>
        <div className="mb-4 flex items-center justify-between">
          <SectionHeader icon={Clock} title="Lịch sử giao dịch gần nhất" />
          <span className="text-xs text-zinc-600">Cập nhật real-time qua webhook</span>
        </div>
        <TransactionTable rows={history} />
      </section>
    </div>
  );
}

// ── Components ──────────────────────────────────────────────────────────────────

function SectionHeader({
  icon: Icon,
  title,
}: {
  icon: React.ComponentType<{ size?: number; className?: string }>;
  title: string;
}) {
  return (
    <div className="mb-4 flex items-center gap-2">
      <Icon size={15} className="text-neon-cyan" />
      <h2 className="text-xs font-bold uppercase tracking-[0.12em] text-zinc-400">
        {title}
      </h2>
    </div>
  );
}

function MetricCard({
  icon: Icon,
  label,
  value,
  sub,
  accentText,
  accentBg,
  accentRing,
}: {
  icon: React.ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
  label: string;
  value: string;
  sub: string;
  accentText: string;
  accentBg: string;
  accentRing: string;
}) {
  return (
    <div className="group relative overflow-hidden rounded-2xl border border-white/[0.07] bg-white/[0.025] p-5 backdrop-blur-xl transition-all duration-300 hover:border-neon-cyan/20 hover:bg-white/[0.04]">
      <div className="flex items-start justify-between">
        <div>
          <p className="text-[11px] font-medium text-zinc-500">{label}</p>
          <p className="mt-2 text-2xl font-bold tracking-tight text-zinc-50 tabular-nums">
            {value}
          </p>
          <p className="mt-1 text-[11px] text-zinc-600">{sub}</p>
        </div>
        <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ring-1 ${accentBg} ${accentRing}`}>
          <Icon size={16} strokeWidth={2} className={accentText} />
        </div>
      </div>
    </div>
  );
}

function TokenCard({ symbol, amount }: { symbol: string; amount: number }) {
  const style = tokenStyle(symbol);
  return (
    <div className="group relative overflow-hidden rounded-2xl border border-white/[0.07] bg-white/[0.025] p-5 backdrop-blur-xl transition-all duration-300 hover:border-white/[0.14]">
      <div className="flex items-start justify-between">
        <div>
          <p className="text-[11px] font-medium text-zinc-500">Đã xử lý</p>
          <p className="mt-2 text-2xl font-bold tracking-tight text-zinc-50 tabular-nums">
            {formatAmount(amount)}
          </p>
          <p className={`mt-1 text-[11px] font-semibold ${style.text}`}>{symbol}</p>
        </div>
        <div
          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br ${style.gradient} ${style.glow} text-[11px] font-bold text-base-950`}
        >
          {style.letter}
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

  const isHot = pct >= 85;
  const isWarm = pct >= 60 && pct < 85;

  const barGradient = isHot
    ? "from-neon-rose to-orange-400"
    : isWarm
      ? "from-neon-amber to-yellow-300"
      : "from-neon-cyan to-neon-violet";

  const glow = isHot
    ? "shadow-[0_0_16px_rgba(251,113,133,0.6)]"
    : isWarm
      ? "shadow-[0_0_16px_rgba(251,191,36,0.5)]"
      : "shadow-[0_0_16px_rgba(34,211,238,0.45)]";

  const pctColor = isHot ? "text-neon-rose" : isWarm ? "text-neon-amber" : "text-neon-cyan";

  return (
    <div className="rounded-2xl border border-white/[0.07] bg-white/[0.025] p-5 backdrop-blur-xl">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-white/[0.05]">
            <Wallet size={13} className="text-zinc-400" />
          </div>
          <span className="text-sm font-semibold text-zinc-200">{session.agent_id}</span>
        </div>
        <span className={`text-xs font-bold tabular-nums ${pctColor}`}>{pct.toFixed(1)}%</span>
      </div>

      <div className="mt-4 h-2.5 w-full overflow-hidden rounded-full bg-white/[0.06]">
        <div
          className={`h-full rounded-full bg-gradient-to-r ${barGradient} ${glow} transition-all duration-700 ease-out`}
          style={{ width: `${pct}%` }}
        />
      </div>

      <div className="mt-2.5 flex items-center justify-between text-[11px] text-zinc-600">
        <span className="tabular-nums">{formatUsd(session.used_today_usd)} đã dùng</span>
        <span className="tabular-nums">hạn mức {formatUsd(session.daily_limit_usd)}</span>
      </div>
    </div>
  );
}

function TransactionTable({ rows }: { rows: ExtendedTxRow[] }) {
  if (rows.length === 0) {
    return <EmptyState message="Chưa có giao dịch nào được ghi nhận qua webhook." />;
  }

  return (
    <div className="overflow-hidden rounded-2xl border border-white/[0.07] bg-white/[0.025] backdrop-blur-xl">
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-white/[0.07] text-[10px] uppercase tracking-[0.1em] text-zinc-500">
              <th className="px-5 py-3.5 font-semibold">Tx Hash</th>
              <th className="px-5 py-3.5 font-semibold">Loại Event</th>
              <th className="px-5 py-3.5 font-semibold">Token</th>
              <th className="px-5 py-3.5 font-semibold text-right">Số lượng</th>
              <th className="px-5 py-3.5 font-semibold text-right">Giá trị USD</th>
              <th className="px-5 py-3.5 font-semibold">Trạng thái</th>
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
    <tr className="transition-colors hover:bg-white/[0.025]">
      <td className="px-5 py-3.5">
        <div className="flex items-center gap-1.5">
          <span className="font-mono text-xs text-zinc-400">{truncateHash(row.circle_tx_hash)}</span>
          {row.circle_tx_hash && (
            <ArrowUpRight size={11} className="text-zinc-700" />
          )}
        </div>
      </td>
      <td className="px-5 py-3.5">
        <span className="text-xs text-zinc-400">{row.circle_event_type}</span>
      </td>
      <td className="px-5 py-3.5">
        <span className={`inline-flex items-center gap-1.5 text-xs font-bold ${style.text}`}>
          {row.token_symbol ?? "—"}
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
      <span className="inline-flex items-center gap-1.5 rounded-full bg-neon-emerald/10 px-2.5 py-1 text-[11px] font-semibold text-neon-emerald ring-1 ring-neon-emerald/20">
        <CheckCircle2 size={11} />
        Confirmed
      </span>
    );
  }
  if (status === "FAILED") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-neon-rose/10 px-2.5 py-1 text-[11px] font-semibold text-neon-rose ring-1 ring-neon-rose/20">
        <XCircle size={11} />
        Failed
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-zinc-400/10 px-2.5 py-1 text-[11px] font-semibold text-zinc-400 ring-1 ring-zinc-400/20">
      <Clock size={11} />
      Pending
    </span>
  );
}

function EmptyState({ message }: { message: string }) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-white/[0.1] bg-white/[0.015] py-16 text-center">
      <CircleDollarSign size={28} className="text-zinc-700" />
      <p className="max-w-xs text-sm text-zinc-600">{message}</p>
    </div>
  );
}

// ── Helpers ───────────────────────────────────────────────────────────────────────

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
