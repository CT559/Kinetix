/**
 * app/dashboard/config/page.tsx
 * ─────────────────────────────────────────────────────────────────────────────
 * Kinetix — Bot Configuration (manages agent_sessions)
 *
 * Server Component for the list section (always fresh data), while the
 * interactive parts (create, revoke, edit limits, reset quota) live in a
 * child Client Component that calls the Server Actions in actions.ts.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { getSupabaseAdmin } from "../../../lib/supabase-admin";
import { Settings2 } from "lucide-react";
import { SessionList } from "./session-list";
import { CreateSessionForm } from "./create-session-form";

export const dynamic = "force-dynamic";

export interface AgentSessionFull {
  id: string;
  agent_id: string;
  wallet_id: string;
  allowed_tokens: string[];
  max_swap_usd: number;
  daily_limit_usd: number;
  used_today_usd: number;
  expires_at: string;
  revoked: boolean;
  created_at: string;
}

async function fetchSessions(): Promise<AgentSessionFull[]> {
  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from("agent_sessions")
    .select(
      "id, agent_id, wallet_id, allowed_tokens, max_swap_usd, daily_limit_usd, used_today_usd, expires_at, revoked, created_at",
    )
    .order("created_at", { ascending: false });

  if (error) {
    console.error("[dashboard/config] fetch error:", error.message);
    return [];
  }
  return (data ?? []) as AgentSessionFull[];
}

export default async function ConfigPage() {
  const sessions = await fetchSessions();
  const activeSessions = sessions.filter((s) => !s.revoked);
  const revokedSessions = sessions.filter((s) => s.revoked);

  return (
    <div className="space-y-8">
      {/* ── Header ─────────────────────────────────────────────────────────── */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-zinc-50 flex items-center gap-2">
            Bot Configuration
            <Settings2 size={18} className="text-neon-cyan" />
          </h1>
          <p className="mt-1 text-sm text-zinc-500">
            Manage authorization sessions (agent sessions) for AI agents and keeper bots.
          </p>
        </div>
        <div className="flex items-center gap-4 text-xs">
          <StatPill label="Active" value={activeSessions.length} tone="emerald" />
          <StatPill label="Revoked" value={revokedSessions.length} tone="rose" />
        </div>
      </div>

      {/* ── New session creation form ─────────────────────────────────────── */}
      <CreateSessionForm />

      {/* ── List of active sessions ────────────────────────────────────────── */}
      <section>
        <SectionLabel text="Active Sessions" />
        <SessionList sessions={activeSessions} emptyMessage="No agent sessions yet. Create a new session using the form above." />
      </section>

      {/* ── List of revoked sessions ───────────────────────────────────────── */}
      {revokedSessions.length > 0 && (
        <section>
          <SectionLabel text="Revoked Sessions" />
          <SessionList sessions={revokedSessions} emptyMessage="" />
        </section>
      )}
    </div>
  );
}

function SectionLabel({ text }: { text: string }) {
  return (
    <h2 className="mb-4 text-xs font-bold uppercase tracking-[0.12em] text-zinc-400">
      {text}
    </h2>
  );
}

function StatPill({
  label,
  value,
  tone,
}: {
  label: string;
  value: number;
  tone: "emerald" | "rose";
}) {
  const toneClasses =
    tone === "emerald"
      ? "text-neon-emerald bg-neon-emerald/10 ring-neon-emerald/20"
      : "text-neon-rose bg-neon-rose/10 ring-neon-rose/20";

  return (
    <div className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 ring-1 ${toneClasses}`}>
      <span className="font-bold tabular-nums">{value}</span>
      <span className="text-zinc-400">{label}</span>
    </div>
  );
}
