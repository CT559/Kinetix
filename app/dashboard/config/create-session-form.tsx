/**
 * app/dashboard/config/create-session-form.tsx
 * ─────────────────────────────────────────────────────────────────────────────
 * Form to create a new Agent Session — Client Component because it needs
 * useState to manage the open/closed state of the form and the returned
 * result (especially rawSessionKey, which is only ever shown once).
 * ─────────────────────────────────────────────────────────────────────────────
 */

"use client";

import { useState, useTransition } from "react";
import { Plus, X, Copy, Check, AlertTriangle, Loader2 } from "lucide-react";
import { createAgentSession, type ActionResult } from "./actions";

const TOKEN_OPTIONS = ["USDC", "EURC", "cirBTC"] as const;

export function CreateSessionForm() {
  const [open, setOpen] = useState(false);
  const [isPending, startTransition] = useTransition();
  const [result, setResult] = useState<ActionResult | null>(null);
  const [selectedTokens, setSelectedTokens] = useState<string[]>(["USDC", "EURC"]);
  const [copied, setCopied] = useState(false);

  function toggleToken(token: string) {
    setSelectedTokens((prev) =>
      prev.includes(token) ? prev.filter((t) => t !== token) : [...prev, token],
    );
  }

  function handleSubmit(formData: FormData) {
    selectedTokens.forEach((t) => formData.append("allowed_tokens", t));
    startTransition(async () => {
      const res = await createAgentSession(formData);
      setResult(res);
    });
  }

  function handleCopy() {
    if (!result?.rawSessionKey) return;
    navigator.clipboard.writeText(result.rawSessionKey);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  function closeAndReset() {
    setOpen(false);
    setResult(null);
    setSelectedTokens(["USDC", "EURC"]);
  }

  if (!open) {
    return (
      <button
        onClick={() => setOpen(true)}
        className="flex items-center gap-2 rounded-xl border border-neon-cyan/20 bg-neon-cyan/[0.06] px-4 py-2.5 text-sm font-semibold text-neon-cyan transition-all hover:bg-neon-cyan/[0.1] hover:border-neon-cyan/30"
      >
        <Plus size={16} />
        Create New Agent Session
      </button>
    );
  }

  // ── Display result after successful creation ────────────────────────────────
  if (result?.success && result.rawSessionKey) {
    return (
      <div className="rounded-2xl border border-neon-amber/30 bg-neon-amber/[0.05] p-5">
        <div className="flex items-start gap-3">
          <AlertTriangle size={18} className="mt-0.5 shrink-0 text-neon-amber" />
          <div className="flex-1">
            <p className="text-sm font-semibold text-neon-amber">{result.message}</p>
            <p className="mt-1 text-xs text-zinc-500">
              This key will not be shown again. Save it somewhere safe right now.
            </p>

            <div className="mt-3 flex items-center gap-2 rounded-lg border border-white/[0.1] bg-base-950/80 px-3 py-2.5">
              <code className="flex-1 overflow-x-auto font-mono text-xs text-zinc-300 whitespace-nowrap">
                {result.rawSessionKey}
              </code>
              <button
                onClick={handleCopy}
                className="shrink-0 flex items-center gap-1 rounded-md bg-white/[0.06] px-2 py-1 text-[11px] font-medium text-zinc-300 transition-colors hover:bg-white/[0.1]"
              >
                {copied ? <Check size={12} className="text-neon-emerald" /> : <Copy size={12} />}
                {copied ? "Copied" : "Copy"}
              </button>
            </div>

            <button
              onClick={closeAndReset}
              className="mt-4 rounded-lg bg-neon-cyan/10 px-3 py-1.5 text-xs font-semibold text-neon-cyan transition-colors hover:bg-neon-cyan/20"
            >
              Saved — Close
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <form
      action={handleSubmit}
      className="rounded-2xl border border-white/[0.08] bg-white/[0.025] p-5 backdrop-blur-xl space-y-4"
    >
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-bold text-zinc-200">Create New Agent Session</h3>
        <button
          type="button"
          onClick={closeAndReset}
          className="text-zinc-500 transition-colors hover:text-zinc-300"
        >
          <X size={16} />
        </button>
      </div>

      {result && !result.success && (
        <div className="rounded-lg border border-neon-rose/20 bg-neon-rose/[0.06] px-3 py-2 text-xs text-neon-rose">
          {result.message}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label="Agent ID" required>
          <input
            name="agent_id"
            type="text"
            required
            placeholder="e.g. nanopay-agent-prod"
            className="input-base"
          />
        </Field>

        <Field label="Wallet ID (Circle)" required>
          <input
            name="wallet_id"
            type="text"
            required
            placeholder="e.g. 9d4f1234-..."
            className="input-base"
          />
        </Field>

        <Field label="Per-swap limit (USD)" required>
          <input
            name="max_swap_usd"
            type="number"
            min="0"
            step="0.01"
            required
            defaultValue={500}
            className="input-base"
          />
        </Field>

        <Field label="Daily limit (USD)" required>
          <input
            name="daily_limit_usd"
            type="number"
            min="0"
            step="0.01"
            required
            defaultValue={10000}
            className="input-base"
          />
        </Field>

        <Field label="Duration (hours)" required>
          <input
            name="ttl_hours"
            type="number"
            min="1"
            required
            defaultValue={24}
            className="input-base"
          />
        </Field>

        <Field label="Tokens allowed for swapping" required>
          <div className="flex items-center gap-2 pt-1">
            {TOKEN_OPTIONS.map((token) => (
              <button
                key={token}
                type="button"
                onClick={() => toggleToken(token)}
                className={`rounded-lg px-3 py-1.5 text-xs font-semibold ring-1 transition-all ${
                  selectedTokens.includes(token)
                    ? "bg-neon-cyan/15 text-neon-cyan ring-neon-cyan/30"
                    : "bg-white/[0.03] text-zinc-500 ring-white/[0.08] hover:bg-white/[0.06]"
                }`}
              >
                {token}
              </button>
            ))}
          </div>
        </Field>
      </div>

      <button
        type="submit"
        disabled={isPending || selectedTokens.length === 0}
        className="flex items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-neon-cyan to-neon-violet px-4 py-2.5 text-sm font-bold text-base-950 transition-opacity hover:opacity-90 disabled:opacity-50"
      >
        {isPending ? (
          <>
            <Loader2 size={15} className="animate-spin" />
            Creating...
          </>
        ) : (
          "Create Session"
        )}
      </button>

      <style jsx global>{`
        .input-base {
          width: 100%;
          border-radius: 0.625rem;
          border: 1px solid rgba(255, 255, 255, 0.08);
          background: rgba(6, 7, 10, 0.6);
          padding: 0.5rem 0.75rem;
          font-size: 0.8125rem;
          color: #e4e4e7;
          outline: none;
          transition: border-color 0.15s;
        }
        .input-base:focus {
          border-color: rgba(34, 211, 238, 0.4);
        }
        .input-base::placeholder {
          color: #52525b;
        }
      `}</style>
    </form>
  );
}

function Field({
  label,
  required,
  children,
}: {
  label: string;
  required?: boolean;
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-[11px] font-medium text-zinc-500">
        {label}
        {required && <span className="text-neon-rose"> *</span>}
      </span>
      {children}
    </label>
  );
}
