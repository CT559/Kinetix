/**
 * app/dashboard/history/page.tsx
 * ─────────────────────────────────────────────────────────────────────────────
 * Kinetix — Full Transaction History (filter + search + pagination)
 *
 * Client Component: calls /api/dashboard/history with the various filter
 * query params, debouncing the search input to avoid hammering the API
 * on every keystroke.
 * ─────────────────────────────────────────────────────────────────────────────
 */

"use client";

import { useEffect, useState, useCallback, useRef } from "react";
import {
  Search,
  Filter,
  CheckCircle2,
  XCircle,
  Clock,
  ChevronLeft,
  ChevronRight,
  X,
  CircleDollarSign,
  Loader2,
  ArrowUpRight,
} from "lucide-react";

// ── Types ─────────────────────────────────────────────────────────────────────

interface HistoryRow {
  id: string;
  automated_swap_id: string | null;
  circle_event_type: string;
  circle_tx_hash: string | null;
  token_symbol: string | null;
  raw_amount: number | null;
  usd_value: number | null;
  gas_used: number | null;
  received_at: string;
  /** The REAL status of the swap (from automated_swaps.status, attached by
   *  the API). Null if this is an orphan tx (could not be linked to any
   *  swap) — in that case we still fall back to guessing from
   *  circle_event_type in StatusBadge. */
  swap_status: string | null;
}

interface ApiResponse {
  rows: HistoryRow[];
  total: number;
  page: number;
  pageSize: number;
  error?: string;
}

const TOKENS = ["USDC", "EURC", "cirBTC"] as const;
const STATUSES = ["CONFIRMED", "FAILED"] as const;

const TOKEN_TEXT_COLOR: Record<string, string> = {
  USDC: "text-neon-cyan",
  EURC: "text-neon-violet",
  cirBTC: "text-neon-amber",
};

// ── Page ────────────────────────────────────────────────────────────────────────

export default function HistoryPage() {
  const [rows, setRows] = useState<HistoryRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [tokenFilter, setTokenFilter] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<string | null>(null);
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");

  const pageSize = 20;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  // ── Debounce search input (400ms) ──────────────────────────────────────────
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (debounceTimer.current) clearTimeout(debounceTimer.current);
    debounceTimer.current = setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setPage(1);
    }, 400);
    return () => {
      if (debounceTimer.current) clearTimeout(debounceTimer.current);
    };
  }, [searchInput]);

  // ── Fetch data when filters/page change ──────────────────────────────────────
  const fetchData = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const params = new URLSearchParams();
      if (tokenFilter) params.set("token", tokenFilter);
      if (statusFilter) params.set("status", statusFilter);
      if (debouncedSearch) params.set("search", debouncedSearch);
      if (dateFrom) params.set("from", new Date(dateFrom).toISOString());
      if (dateTo) params.set("to", new Date(dateTo).toISOString());
      params.set("page", String(page));

      const res = await fetch(`/api/dashboard/history?${params.toString()}`);
      const json: ApiResponse = await res.json();

      if (!res.ok) throw new Error(json.error ?? "Failed to load data");

      setRows(json.rows);
      setTotal(json.total);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Unknown error");
      setRows([]);
      setTotal(0);
    } finally {
      setLoading(false);
    }
  }, [tokenFilter, statusFilter, debouncedSearch, dateFrom, dateTo, page]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  function resetFilters() {
    setTokenFilter(null);
    setStatusFilter(null);
    setSearchInput("");
    setDebouncedSearch("");
    setDateFrom("");
    setDateTo("");
    setPage(1);
  }

  const hasActiveFilters =
    tokenFilter || statusFilter || debouncedSearch || dateFrom || dateTo;

  return (
    <div className="space-y-6">
      {/* ── Header ─────────────────────────────────────────────────────────── */}
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-zinc-50">
          Transaction History
        </h1>
        <p className="mt-1 text-sm text-zinc-500">
          All events recorded via webhook from Circle — filter by token,
          status, or search by tx hash.
        </p>
      </div>

      {/* ── Filter Bar ─────────────────────────────────────────────────────── */}
      <div className="rounded-2xl border border-white/[0.07] bg-white/[0.025] p-4 backdrop-blur-xl space-y-4">
        {/* Search */}
        <div className="relative">
          <Search
            size={15}
            className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-zinc-600"
          />
          <input
            type="text"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search by Tx Hash..."
            className="w-full rounded-xl border border-white/[0.08] bg-base-950/60 py-2.5 pl-10 pr-4 text-sm text-zinc-200 placeholder:text-zinc-600 outline-none transition-colors focus:border-neon-cyan/40 focus:ring-1 focus:ring-neon-cyan/30"
          />
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {/* Token filter chips */}
          <div className="flex items-center gap-1.5">
            <Filter size={13} className="text-zinc-600 mr-0.5" />
            {TOKENS.map((tok) => (
              <FilterChip
                key={tok}
                label={tok}
                active={tokenFilter === tok}
                onClick={() => {
                  setTokenFilter(tokenFilter === tok ? null : tok);
                  setPage(1);
                }}
              />
            ))}
          </div>

          <div className="h-5 w-px bg-white/[0.08]" />

          {/* Status filter chips */}
          <div className="flex items-center gap-1.5">
            {STATUSES.map((st) => (
              <FilterChip
                key={st}
                label={st === "CONFIRMED" ? "Confirmed" : "Failed"}
                active={statusFilter === st}
                tone={st === "CONFIRMED" ? "emerald" : "rose"}
                onClick={() => {
                  setStatusFilter(statusFilter === st ? null : st);
                  setPage(1);
                }}
              />
            ))}
          </div>

          <div className="h-5 w-px bg-white/[0.08]" />

          {/* Date range */}
          <div className="flex items-center gap-2">
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => {
                setDateFrom(e.target.value);
                setPage(1);
              }}
              className="rounded-lg border border-white/[0.08] bg-base-950/60 px-2.5 py-1.5 text-xs text-zinc-300 outline-none focus:border-neon-cyan/40 [color-scheme:dark]"
            />
            <span className="text-xs text-zinc-600">to</span>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => {
                setDateTo(e.target.value);
                setPage(1);
              }}
              className="rounded-lg border border-white/[0.08] bg-base-950/60 px-2.5 py-1.5 text-xs text-zinc-300 outline-none focus:border-neon-cyan/40 [color-scheme:dark]"
            />
          </div>

          {hasActiveFilters && (
            <button
              onClick={resetFilters}
              className="ml-auto flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-zinc-500 transition-colors hover:bg-white/[0.05] hover:text-zinc-300"
            >
              <X size={12} />
              Clear filters
            </button>
          )}
        </div>
      </div>

      {/* ── Result count ───────────────────────────────────────────────────── */}
      <div className="flex items-center justify-between text-xs text-zinc-500">
        <span>
          {loading ? "Loading..." : `${total.toLocaleString()} results`}
        </span>
        {!loading && totalPages > 1 && (
          <span>
            Page {page} / {totalPages}
          </span>
        )}
      </div>

      {/* ── Table ──────────────────────────────────────────────────────────── */}
      {errorMsg ? (
        <div className="rounded-2xl border border-neon-rose/20 bg-neon-rose/[0.04] p-6 text-center text-sm text-neon-rose">
          {errorMsg}
        </div>
      ) : loading ? (
        <LoadingState />
      ) : rows.length === 0 ? (
        <EmptyState hasFilters={!!hasActiveFilters} />
      ) : (
        <>
          <HistoryTable rows={rows} />
          <Pagination
            page={page}
            totalPages={totalPages}
            onPrev={() => setPage((p) => Math.max(1, p - 1))}
            onNext={() => setPage((p) => Math.min(totalPages, p + 1))}
          />
        </>
      )}
    </div>
  );
}

// ── Sub-components ──────────────────────────────────────────────────────────────

function FilterChip({
  label,
  active,
  onClick,
  tone = "cyan",
}: {
  label: string;
  active: boolean;
  onClick: () => void;
  tone?: "cyan" | "emerald" | "rose";
}) {
  const activeClasses =
    tone === "emerald"
      ? "bg-neon-emerald/15 text-neon-emerald ring-neon-emerald/30"
      : tone === "rose"
        ? "bg-neon-rose/15 text-neon-rose ring-neon-rose/30"
        : "bg-neon-cyan/15 text-neon-cyan ring-neon-cyan/30";

  return (
    <button
      onClick={onClick}
      className={`rounded-full px-3 py-1.5 text-xs font-semibold ring-1 transition-all duration-150 ${
        active
          ? activeClasses
          : "bg-white/[0.03] text-zinc-500 ring-white/[0.08] hover:bg-white/[0.06] hover:text-zinc-300"
      }`}
    >
      {label}
    </button>
  );
}

function HistoryTable({ rows }: { rows: HistoryRow[] }) {
  return (
    <div className="overflow-hidden rounded-2xl border border-white/[0.07] bg-white/[0.025] backdrop-blur-xl">
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-white/[0.07] text-[10px] uppercase tracking-[0.1em] text-zinc-500">
              <th className="px-5 py-3.5 font-semibold">Tx Hash</th>
              <th className="px-5 py-3.5 font-semibold">Event Type</th>
              <th className="px-5 py-3.5 font-semibold">Token</th>
              <th className="px-5 py-3.5 font-semibold text-right">Amount</th>
              <th className="px-5 py-3.5 font-semibold text-right">USD Value</th>
              <th className="px-5 py-3.5 font-semibold text-right">Gas</th>
              <th className="px-5 py-3.5 font-semibold">Status</th>
              <th className="px-5 py-3.5 font-semibold text-right">Time</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/[0.04]">
            {rows.map((row) => (
              <tr key={row.id} className="transition-colors hover:bg-white/[0.025]">
                <td className="px-5 py-3.5">
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono text-xs text-zinc-400">
                      {truncateHash(row.circle_tx_hash)}
                    </span>
                    {row.circle_tx_hash && (
                      <a
                        href={`https://testnet.arcscan.app/tx/${row.circle_tx_hash}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-zinc-600 transition-colors hover:text-neon-cyan"
                        title="View on ArcScan Explorer"
                      >
                        <ArrowUpRight size={12} />
                      </a>
                    )}
                  </div>
                </td>
                <td className="px-5 py-3.5">
                  <span className="text-xs text-zinc-400">{row.circle_event_type}</span>
                </td>
                <td className="px-5 py-3.5">
                  <span
                    className={`text-xs font-bold ${
                      TOKEN_TEXT_COLOR[row.token_symbol ?? ""] ?? "text-zinc-400"
                    }`}
                  >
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
                <td className="px-5 py-3.5 text-right">
                  <span className="font-mono text-xs tabular-nums text-zinc-600">
                    {row.gas_used != null ? row.gas_used.toFixed(6) : "—"}
                  </span>
                </td>
                <td className="px-5 py-3.5">
                  <StatusBadge eventType={row.circle_event_type} swapStatus={row.swap_status} />
                </td>
                <td className="px-5 py-3.5 text-right">
                  <span className="text-[11px] text-zinc-600 tabular-nums">
                    {formatDateTime(row.received_at)}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function StatusBadge({
  eventType,
  swapStatus,
}: {
  eventType: string;
  /** The real status from automated_swaps.status (CONFIRMED | FAILED | PENDING | SUBMITTED | ROUTING | RETRYING), or null if orphan tx. */
  swapStatus?: string | null;
}) {
  // [FIX] Prioritize the REAL status from automated_swaps.status when
  // available — previously the badge only guessed from circle_event_type,
  // so a swap already CONFIRMED in the DB would keep showing "Pending"
  // forever if the most recent history row was just an "transactions.outbound"
  // event (never having received a "confirmed" event via webhook).
  let status: "CONFIRMED" | "FAILED" | "PENDING";
  if (swapStatus === "CONFIRMED") {
    status = "CONFIRMED";
  } else if (swapStatus === "FAILED") {
    status = "FAILED";
  } else if (swapStatus) {
    // PENDING | ROUTING | SUBMITTED | RETRYING — still processing, correctly Pending.
    status = "PENDING";
  } else {
    // Orphan tx (swap_status null) — nothing more reliable to go on,
    // fall back to the old guess based on the event name.
    const lower = eventType.toLowerCase();
    status = lower.includes("confirm") || lower.includes("complete")
      ? "CONFIRMED"
      : lower.includes("fail")
        ? "FAILED"
        : "PENDING";
  }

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

function Pagination({
  page,
  totalPages,
  onPrev,
  onNext,
}: {
  page: number;
  totalPages: number;
  onPrev: () => void;
  onNext: () => void;
}) {
  return (
    <div className="flex items-center justify-center gap-3">
      <button
        onClick={onPrev}
        disabled={page <= 1}
        className="flex items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.02] px-3 py-2 text-xs font-medium text-zinc-400 transition-colors hover:bg-white/[0.05] hover:text-zinc-200 disabled:opacity-30 disabled:hover:bg-white/[0.02]"
      >
        <ChevronLeft size={14} />
        Previous
      </button>
      <span className="text-xs text-zinc-500 tabular-nums">
        {page} / {totalPages}
      </span>
      <button
        onClick={onNext}
        disabled={page >= totalPages}
        className="flex items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.02] px-3 py-2 text-xs font-medium text-zinc-400 transition-colors hover:bg-white/[0.05] hover:text-zinc-200 disabled:opacity-30 disabled:hover:bg-white/[0.02]"
      >
        Next
        <ChevronRight size={14} />
      </button>
    </div>
  );
}

function LoadingState() {
  return (
    <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-white/[0.07] bg-white/[0.015] py-20">
      <Loader2 size={22} className="animate-spin text-neon-cyan" />
      <p className="text-sm text-zinc-600">Loading data...</p>
    </div>
  );
}

function EmptyState({ hasFilters }: { hasFilters: boolean }) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-white/[0.1] bg-white/[0.015] py-16 text-center">
      <CircleDollarSign size={28} className="text-zinc-700" />
      <p className="max-w-xs text-sm text-zinc-600">
        {hasFilters
          ? "No transactions match your filters."
          : "No transactions recorded via webhook yet."}
      </p>
    </div>
  );
}

// ── Helpers ───────────────────────────────────────────────────────────────────────

function formatUsd(value: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(value);
}

function formatAmount(value: number): string {
  return new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  }).format(value);
}

function formatDateTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString("en-US", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function truncateHash(hash: string | null): string {
  if (!hash) return "—";
  if (hash.length <= 14) return hash;
  return `${hash.slice(0, 6)}...${hash.slice(-4)}`;
}
