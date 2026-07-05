/**
 * app/login/page.tsx
 * ─────────────────────────────────────────────────────────────────────────────
 * Trang login admin — chỉ 1 ô password. Server Component bọc 1 form gọi
 * Server Action loginWithPassword trực tiếp (không cần useState/client component
 * vì không cần xử lý gì phức tạp phía client).
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { loginWithPassword } from "./actions";

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ redirect_to?: string; error?: string }>;
}) {
  const params = await searchParams;
  const redirectTo = params.redirect_to ?? "/dashboard";

  async function handleLogin(formData: FormData) {
    "use server";
    const result = await loginWithPassword(formData);
    // Nếu loginWithPassword không redirect (tức sai password), quay lại /login kèm lỗi
    if (!result.success) {
      const { redirect } = await import("next/navigation");
      redirect(`/login?error=${encodeURIComponent(result.message)}&redirect_to=${encodeURIComponent(redirectTo)}`);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-base-950 px-4">
      <div className="w-full max-w-sm rounded-2xl border border-white/[0.08] bg-white/[0.025] p-6 backdrop-blur-xl">
        <div className="mb-6 flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-neon-cyan/10 text-neon-cyan">
            ⚡
          </div>
          <div>
            <p className="text-sm font-bold text-zinc-100">Kinetix</p>
            <p className="text-[11px] text-zinc-500">Admin Login</p>
          </div>
        </div>

        {params.error && (
          <div className="mb-4 rounded-lg border border-neon-rose/20 bg-neon-rose/[0.06] px-3 py-2 text-xs text-neon-rose">
            {params.error}
          </div>
        )}

        <form action={handleLogin} className="space-y-4">
          <input type="hidden" name="redirect_to" value={redirectTo} />

          <label className="block">
            <span className="mb-1.5 block text-[11px] font-medium text-zinc-500">
              Mật khẩu Admin
            </span>
            <input
              name="password"
              type="password"
              required
              autoFocus
              placeholder="••••••••"
              className="w-full rounded-[0.625rem] border border-white/[0.08] bg-base-950/60 px-3 py-2.5 text-sm text-zinc-200 outline-none transition-colors focus:border-neon-cyan/40 placeholder:text-zinc-600"
            />
          </label>

          <button
            type="submit"
            className="w-full rounded-xl bg-gradient-to-r from-neon-cyan to-neon-violet px-4 py-2.5 text-sm font-bold text-base-950 transition-opacity hover:opacity-90"
          >
            Đăng nhập
          </button>
        </form>
      </div>
    </div>
  );
}
