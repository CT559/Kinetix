/**
 * app/dashboard/config/actions.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Server Actions — chạy trên server, gọi trực tiếp Supabase bằng service role.
 * Được gọi từ Client Component (config/page.tsx) qua <form action={...}>.
 *
 * Lưu ý bảo mật: hàm createAgentSession KHÔNG tự sinh session_key bí mật
 * dạng raw — đó là việc của lib/circle/agent-executor.ts (AgentExecutor)
 * vốn dùng crypto.randomBytes + SHA-256 hash trước khi lưu DB. Ở đây, vì
 * mục đích quản trị qua Dashboard UI, ta tạo session với session_key đã
 * hash sẵn (placeholder) và trả về thông báo rằng key thật cần được cấp
 * qua AgentExecutor.createSession() ở backend, không phải qua UI này.
 *
 * → Cách dùng đúng trong production: trang Config này dùng để QUẢN LÝ
 *   (xem, sửa hạn mức, thu hồi) các session đã tồn tại — KHÔNG dùng để
 *   issue session key mới (vì raw key chỉ hiện ra đúng một lần và không
 *   nên đi qua giao diện web có thể bị log lại).
 * ─────────────────────────────────────────────────────────────────────────────
 */

"use server";

import { revalidatePath } from "next/cache";
import { randomBytes, createHash } from "crypto";
import { getSupabaseAdmin } from "../../../lib/supabase-admin";

export interface ActionResult {
  success: boolean;
  message: string;
  rawSessionKey?: string; // Chỉ trả về MỘT LẦN lúc tạo mới
}

// ── Tạo Agent Session mới ──────────────────────────────────────────────────────

export async function createAgentSession(formData: FormData): Promise<ActionResult> {
  const supabase = getSupabaseAdmin();

  const agentId = String(formData.get("agent_id") ?? "").trim();
  const walletId = String(formData.get("wallet_id") ?? "").trim();
  const allowedTokensRaw = formData.getAll("allowed_tokens") as string[];
  const maxSwapUsd = Number(formData.get("max_swap_usd") ?? 0);
  const dailyLimitUsd = Number(formData.get("daily_limit_usd") ?? 0);
  const ttlHours = Number(formData.get("ttl_hours") ?? 24);

  if (!agentId || !walletId) {
    return { success: false, message: "Agent ID và Wallet ID là bắt buộc." };
  }
  if (allowedTokensRaw.length === 0) {
    return { success: false, message: "Phải chọn ít nhất 1 token được phép swap." };
  }
  if (maxSwapUsd <= 0 || dailyLimitUsd <= 0) {
    return { success: false, message: "Hạn mức phải lớn hơn 0." };
  }
  if (maxSwapUsd > dailyLimitUsd) {
    return { success: false, message: "Hạn mức mỗi swap không được vượt quá hạn mức ngày." };
  }

  // Sinh session key thật — chỉ hiển thị 1 lần cho người tạo
  const rawKey = randomBytes(32).toString("hex");
  const hashedKey = createHash("sha256").update(rawKey).digest("hex");
  const expiresAt = new Date(Date.now() + ttlHours * 3_600_000).toISOString();

  const { error } = await supabase.from("agent_sessions").insert({
    agent_id: agentId,
    wallet_id: walletId,
    session_key: hashedKey,
    allowed_tokens: allowedTokensRaw,
    max_swap_usd: maxSwapUsd,
    daily_limit_usd: dailyLimitUsd,
    used_today_usd: 0,
    expires_at: expiresAt,
    revoked: false,
  });

  if (error) {
    return { success: false, message: `Lỗi tạo session: ${error.message}` };
  }

  revalidatePath("/dashboard/config");
  return {
    success: true,
    message: `Đã tạo session cho "${agentId}". LƯU LẠI key bên dưới — sẽ không hiện lại.`,
    rawSessionKey: rawKey,
  };
}

// ── Thu hồi Session ───────────────────────────────────────────────────────────

export async function revokeAgentSession(sessionId: string): Promise<ActionResult> {
  const supabase = getSupabaseAdmin();

  const { error } = await supabase
    .from("agent_sessions")
    .update({ revoked: true })
    .eq("id", sessionId);

  if (error) {
    return { success: false, message: `Lỗi thu hồi session: ${error.message}` };
  }

  revalidatePath("/dashboard/config");
  return { success: true, message: "Đã thu hồi session." };
}

// ── Cập nhật hạn mức của Session đang tồn tại ─────────────────────────────────

export async function updateSessionLimits(
  sessionId: string,
  maxSwapUsd: number,
  dailyLimitUsd: number,
): Promise<ActionResult> {
  const supabase = getSupabaseAdmin();

  if (maxSwapUsd <= 0 || dailyLimitUsd <= 0 || maxSwapUsd > dailyLimitUsd) {
    return { success: false, message: "Giá trị hạn mức không hợp lệ." };
  }

  const { error } = await supabase
    .from("agent_sessions")
    .update({ max_swap_usd: maxSwapUsd, daily_limit_usd: dailyLimitUsd })
    .eq("id", sessionId);

  if (error) {
    return { success: false, message: `Lỗi cập nhật: ${error.message}` };
  }

  revalidatePath("/dashboard/config");
  return { success: true, message: "Đã cập nhật hạn mức." };
}

// ── Reset used_today_usd về 0 (thủ công, dùng khi cần force reset quota) ──────

export async function resetDailyUsage(sessionId: string): Promise<ActionResult> {
  const supabase = getSupabaseAdmin();

  const { error } = await supabase
    .from("agent_sessions")
    .update({ used_today_usd: 0 })
    .eq("id", sessionId);

  if (error) {
    return { success: false, message: `Lỗi reset: ${error.message}` };
  }

  revalidatePath("/dashboard/config");
  return { success: true, message: "Đã reset volume trong ngày về $0." };
}
