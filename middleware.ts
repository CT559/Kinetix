/**
 * middleware.ts (đặt ở thư mục GỐC dự án, ngang hàng package.json — KHÔNG đặt trong app/)
 * ─────────────────────────────────────────────────────────────────────────────
 * Chặn mọi request vào /dashboard/* nếu chưa đăng nhập admin.
 * Chạy trên Edge Runtime của Next.js, trước khi request chạm tới page/route.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { NextResponse, type NextRequest } from "next/server";
import { ADMIN_COOKIE_NAME, verifySessionToken } from "./lib/admin-session";

export async function middleware(request: NextRequest) {
  const token = request.cookies.get(ADMIN_COOKIE_NAME)?.value;
  const isValid = await verifySessionToken(token);

  if (!isValid) {
    const loginUrl = new URL("/login", request.url);
    // Lưu lại đường dẫn người dùng định vào, để sau khi login xong tự quay lại đúng trang đó
    loginUrl.searchParams.set("redirect_to", request.nextUrl.pathname);
    return NextResponse.redirect(loginUrl);
  }

  return NextResponse.next();
}

// Chỉ áp dụng middleware này cho các route nằm trong /dashboard
export const config = {
  matcher: ["/dashboard/:path*"],
};
