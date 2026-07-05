/**
 * app/layout.tsx
 * Root layout — bắt buộc phải import globals.css ở đây, nếu không toàn bộ
 * Tailwind utilities sẽ không được áp dụng ở bất kỳ route nào trong app/.
 */
import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Kinetix — Agentic Payment Layer",
  description: "Multi-currency swap (USDC/EURC/cirBTC) trên Arc Testnet",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="vi" suppressHydrationWarning>
      <body suppressHydrationWarning>{children}</body>
    </html>
  );
}
