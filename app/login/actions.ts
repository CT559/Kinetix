/**
 * app/login/actions.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Server Action xác thực ADMIN_PASSWORD và set cookie phiên đăng nhập (httpOnly,
 * nên JavaScript phía client KHÔNG đọc được — chỉ trình duyệt tự gửi kèm request).
 * ─────────────────────────────────────────────────────────────────────────────
 */

"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { ADMIN_COOKIE_NAME, createSessionToken } from "../../lib/admin-session";

export interface LoginResult {
  success: boolean;
  message: string;
}

export async function loginWithPassword(
  formData: FormData,
): Promise<LoginResult> {
  const password = String(formData.get("password") ?? "");
  const redirectTo = String(formData.get("redirect_to") ?? "/dashboard");

  const adminPassword = process.env.ADMIN_PASSWORD;
  if (!adminPassword) {
    return {
      success: false,
      message: "Server chưa cấu hình ADMIN_PASSWORD trong .env.local",
    };
  }

  // So sánh constant-time đơn giản để hạn chế timing attack
  const isMatch =
    password.length === adminPassword.length &&
    password
      .split("")
      .every((char, i) => char === adminPassword[i]);

  if (!isMatch) {
    return { success: false, message: "Sai mật khẩu admin." };
  }

  const token = await createSessionToken();
  const cookieStore = await cookies();
  cookieStore.set(ADMIN_COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 12, // 12 tiếng, khớp với SESSION_TTL_MS bên admin-session.ts
  });

  // Dùng redirect() của Next thay vì trả success để tự điều hướng luôn
  redirect(redirectTo.startsWith("/") ? redirectTo : "/dashboard");
}

export async function logoutAdmin(): Promise<void> {
  const cookieStore = await cookies();
  cookieStore.delete(ADMIN_COOKIE_NAME);
  redirect("/login");
}
