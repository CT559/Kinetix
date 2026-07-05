/**
 * lib/supabase-admin.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Server-only Supabase client dùng chung cho mọi route trong app/dashboard/*.
 * KHÔNG import file này vào bất kỳ Client Component nào — service role key
 * có toàn quyền bypass RLS.
 *
 * NOTE: getSupabaseAdmin() tạo client mới mỗi lần gọi — phù hợp cho
 * Next.js App Router (mỗi request là isolated). Nếu cần singleton thì
 * dùng supabaseAdmin từ lib/supabase.ts thay thế.
 * ─────────────────────────────────────────────────────────────────────────────
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export function getSupabaseAdmin(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

  // Guard trước createClient — TypeScript narrow url và key thành string
  // sau block này vì check nằm trong cùng function scope.
  if (!url || !key) {
    throw new Error(
      "[SupabaseAdmin] Missing Supabase env vars: " +
        (!url ? "NEXT_PUBLIC_SUPABASE_URL " : "") +
        (!key ? "SUPABASE_SERVICE_ROLE_KEY" : "") +
        " — set them in .env.local before running.",
    );
  }

  return createClient(url, key, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}
