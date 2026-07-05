/**
 * lib/supabase.ts
 * Cung cấp 2 client:
 *  - supabaseAdmin: dùng trong API routes / server actions (service role key,
 *    bypass RLS — KHÔNG bao giờ import file này vào component client-side).
 *  - getSupabaseBrowserClient(): dùng ở client component, chỉ có quyền theo RLS.
 *
 * FIX (TypeScript strict): process.env[key] trả về `string | undefined`.
 * Guard `if (!supabaseUrl) throw` ở module scope KHÔNG narrow type cho các
 * hàm bên dưới vì TypeScript strict không trust module-level control flow
 * qua function boundaries. Giải pháp: dùng hàm requireEnvVar() trả về
 * `string` — compiler tin return type của hàm và narrow đúng.
 */

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { logger } from "./logger";

// ── Env validation ─────────────────────────────────────────────────────────────

function requireEnvVar(key: string): string {
  const value = process.env[key];
  if (!value || !value.trim()) {
    throw new Error(
      `[Supabase] Missing required environment variable: ${key}. ` +
        `Please set it in .env.local before running.`,
    );
  }
  return value.trim();
}

// Các biến này có type `string` (không phải `string | undefined`) vì
// requireEnvVar() throw nếu thiếu — TypeScript tin vào return type.
const supabaseUrl: string = requireEnvVar("NEXT_PUBLIC_SUPABASE_URL");
const serviceRoleKey: string = requireEnvVar("SUPABASE_SERVICE_ROLE_KEY");

// anonKey chỉ cần ở browser — validate lazy bên trong getSupabaseBrowserClient()
// để server-side scripts không bị throw khi NEXT_PUBLIC_SUPABASE_ANON_KEY chưa set.
const anonKey: string | undefined = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

// ── Admin client ───────────────────────────────────────────────────────────────

/**
 * Admin client — chỉ dùng trong server-side code (API routes, server actions,
 * cron/keeper scripts). Service role key bỏ qua Row Level Security, nên
 * KHÔNG được expose ra bundle client.
 */
export const supabaseAdmin: SupabaseClient = createClient(
  supabaseUrl,      // string ✓
  serviceRoleKey,   // string ✓
  {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  },
);

// ── Browser client ─────────────────────────────────────────────────────────────

/**
 * Browser client — dùng trong 'use client' components. Tôn trọng RLS.
 * Lazy-init để không throw khi import ở môi trường server không có anon key.
 */
let browserClient: SupabaseClient | null = null;

export function getSupabaseBrowserClient(): SupabaseClient {
  if (!anonKey) {
    throw new Error(
      "[Supabase] Missing env var NEXT_PUBLIC_SUPABASE_ANON_KEY. " +
        "This is required for browser/client-side Supabase access.",
    );
  }
  if (!browserClient) {
    // Tại đây TypeScript biết:
    //   supabaseUrl: string  (requireEnvVar ở module scope đảm bảo)
    //   anonKey:     string  (if (!anonKey) throw ở trên đã narrow)
    browserClient = createClient(supabaseUrl, anonKey);
    logger.debug("Supabase browser client initialized");
  }
  return browserClient;
}

// ── Factory alias ──────────────────────────────────────────────────────────────

/**
 * Factory function — một số module (agent-executor.ts, agent-swap-service.ts)
 * gọi theo kiểu createSupabaseClient() để lấy client admin.
 * Giữ nguyên tên này để khớp với code nghiệp vụ đã viết sẵn.
 */
export function createSupabaseClient(): SupabaseClient {
  return supabaseAdmin;
}

export default supabaseAdmin;
