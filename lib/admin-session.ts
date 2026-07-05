/**
 * lib/admin-session.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Helper tạo & xác thực giá trị cookie phiên đăng nhập admin.
 *
 * Cách hoạt động:
 *  - Cookie KHÔNG lưu password gốc, chỉ lưu 1 chuỗi "token" gồm
 *    timestamp hết hạn + chữ ký HMAC-SHA256 (ký bằng ADMIN_SESSION_SECRET).
 *  - Middleware (chạy trên Edge Runtime, không có module `crypto` của Node)
 *    dùng Web Crypto API (`crypto.subtle`) để verify chữ ký — nên các hàm
 *    ở đây viết bằng Web Crypto để dùng chung được cả ở middleware lẫn
 *    Server Action (Node runtime cũng có sẵn `crypto.subtle` từ Node 19+).
 * ─────────────────────────────────────────────────────────────────────────────
 */

export const ADMIN_COOKIE_NAME = "kinetix_admin_session";

// Phiên đăng nhập sống 12 tiếng — hết hạn phải nhập lại password
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function getSecret(): string {
  const secret = process.env.ADMIN_SESSION_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error(
      "ADMIN_SESSION_SECRET chưa được cấu hình hoặc quá ngắn (cần >= 32 ký tự) trong .env.local",
    );
  }
  return secret;
}

async function hmacSign(message: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuffer = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Buffer.from(sigBuffer).toString("hex");
}

/**
 * Tạo giá trị cookie mới sau khi xác thực password đúng.
 * Format: "{expiresAtMs}.{hmacSignatureHex}"
 */
export async function createSessionToken(): Promise<string> {
  const secret = getSecret();
  const expiresAt = Date.now() + SESSION_TTL_MS;
  const payload = String(expiresAt);
  const signature = await hmacSign(payload, secret);
  return `${payload}.${signature}`;
}

/**
 * Verify giá trị cookie có hợp lệ (đúng chữ ký + chưa hết hạn) hay không.
 * Dùng được cả trong middleware (Edge) lẫn Server Action (Node).
 */
export async function verifySessionToken(token: string | undefined | null): Promise<boolean> {
  if (!token) return false;

  const [payload, signature] = token.split(".");
  if (!payload || !signature) return false;

  const expiresAt = Number(payload);
  if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) return false;

  try {
    const secret = getSecret();
    const expectedSignature = await hmacSign(payload, secret);
    // So sánh độ dài bằng nhau trước khi so sánh nội dung, tránh lỗi runtime
    if (expectedSignature.length !== signature.length) return false;

    // Constant-time compare thủ công (Edge Runtime không có crypto.timingSafeEqual của Node)
    let diff = 0;
    for (let i = 0; i < expectedSignature.length; i++) {
      diff |= expectedSignature.charCodeAt(i) ^ signature.charCodeAt(i);
    }
    return diff === 0;
  } catch {
    return false;
  }
}
