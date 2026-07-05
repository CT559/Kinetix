/**
 * app/dashboard/layout.tsx
 * ─────────────────────────────────────────────────────────────────────────────
 * Kinetix — Dashboard Shell (Web3 Neon)
 * ─────────────────────────────────────────────────────────────────────────────
 */

"use client";

import { usePathname } from "next/navigation";
import Link from "next/link";
import {
  LayoutDashboard,
  History,
  Settings2,
  Zap,
  Activity,
  type LucideIcon,
} from "lucide-react";

interface NavItem {
  label: string;
  href: string;
  icon: LucideIcon;
}

const NAV_ITEMS: NavItem[] = [
  { label: "Overview", href: "/dashboard", icon: LayoutDashboard },
  { label: "Transaction History", href: "/dashboard/history", icon: History },
  { label: "Bot Configuration", href: "/dashboard/config", icon: Settings2 },
];

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname();

  return (
    <div className="min-h-screen bg-base-950 text-zinc-100 relative">
      {/* ── Background grid pattern — subtle, Web3-signature ─────────────────── */}
      <div
        aria-hidden
        className="pointer-events-none fixed inset-0 z-0 opacity-[0.04]"
        style={{
          backgroundImage:
            "linear-gradient(rgba(34,211,238,1) 1px, transparent 1px), linear-gradient(90deg, rgba(34,211,238,1) 1px, transparent 1px)",
          backgroundSize: "48px 48px",
        }}
      />

      {/* ── Ambient glow ────────────────────────────────────────────────────── */}
      <div aria-hidden className="pointer-events-none fixed inset-0 z-0 overflow-hidden">
        <div className="absolute -top-32 -left-32 h-[500px] w-[500px] rounded-full bg-neon-cyan/[0.08] blur-[140px]" />
        <div className="absolute top-1/2 -right-32 h-[460px] w-[460px] rounded-full bg-neon-violet/[0.08] blur-[140px]" />
        <div className="absolute bottom-0 left-1/3 h-[400px] w-[400px] rounded-full bg-neon-magenta/[0.05] blur-[140px]" />
      </div>

      <div className="relative z-10 flex min-h-screen">
        {/* ── Sidebar — Desktop ───────────────────────────────────────────── */}
        <aside className="hidden lg:flex lg:w-64 lg:flex-col lg:fixed lg:inset-y-0 border-r border-neon-cyan/[0.08] bg-base-900/70 backdrop-blur-2xl">
          <SidebarContent pathname={pathname} />
        </aside>

        {/* ── Main content ────────────────────────────────────────────────── */}
        <div className="flex-1 lg:pl-64">
          <header className="lg:hidden sticky top-0 z-20 flex items-center gap-2 border-b border-neon-cyan/[0.08] bg-base-900/90 backdrop-blur-2xl px-5 py-4">
            <BrandMark />
          </header>

          <main className="px-5 py-8 sm:px-8 lg:px-10 lg:py-10 pb-24 lg:pb-10">
            {children}
          </main>
        </div>
      </div>

      {/* ── Bottom nav — Mobile ─────────────────────────────────────────────── */}
      <nav className="lg:hidden fixed bottom-0 inset-x-0 z-20 border-t border-neon-cyan/[0.08] bg-base-900/95 backdrop-blur-2xl">
        <ul className="flex items-stretch justify-around">
          {NAV_ITEMS.map((item) => {
            const active = pathname === item.href;
            const Icon = item.icon;
            return (
              <li key={item.href} className="flex-1">
                <Link
                  href={item.href}
                  className={`flex flex-col items-center gap-1 py-3 text-[11px] font-medium transition-colors ${
                    active ? "text-neon-cyan" : "text-zinc-500"
                  }`}
                >
                  <Icon
                    size={20}
                    strokeWidth={active ? 2.25 : 1.75}
                    className={active ? "drop-shadow-[0_0_8px_rgba(34,211,238,0.7)]" : ""}
                  />
                  {item.label}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
    </div>
  );
}

function SidebarContent({ pathname }: { pathname: string }) {
  return (
    <div className="flex h-full flex-col">
      <div className="px-6 pt-7 pb-6">
        <BrandMark />
      </div>

      <nav className="flex-1 px-3">
        <ul className="space-y-1">
          {NAV_ITEMS.map((item) => {
            const active = pathname === item.href;
            const Icon = item.icon;
            return (
              <li key={item.href}>
                <Link
                  href={item.href}
                  className={`group relative flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-all duration-200 ${
                    active
                      ? "bg-neon-cyan/[0.08] text-neon-cyan"
                      : "text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200"
                  }`}
                >
                  {active && (
                    <span className="absolute left-0 top-1/2 h-5 w-[2px] -translate-y-1/2 rounded-full bg-neon-cyan shadow-[0_0_10px_rgba(34,211,238,0.9)]" />
                  )}
                  <Icon
                    size={18}
                    strokeWidth={active ? 2.25 : 1.75}
                    className={active ? "drop-shadow-[0_0_5px_rgba(34,211,238,0.6)]" : ""}
                  />
                  {item.label}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>

      <div className="px-6 pb-6 pt-4 border-t border-neon-cyan/[0.08]">
        <div className="flex items-center gap-2 text-[11px] text-zinc-500">
          <span className="relative flex h-2 w-2">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-neon-emerald opacity-60" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-neon-emerald shadow-[0_0_6px_rgba(52,211,153,0.8)]" />
          </span>
          Arc Testnet · Online
        </div>
      </div>
    </div>
  );
}

function BrandMark() {
  return (
    <div className="flex items-center gap-2.5">
      <div className="relative flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-neon-cyan to-neon-violet shadow-[0_0_20px_rgba(34,211,238,0.4)]">
        <Zap size={17} strokeWidth={2.5} className="text-base-950" />
      </div>
      <div className="flex flex-col leading-none">
        <span className="text-sm font-bold tracking-tight bg-gradient-to-r from-neon-cyan to-neon-violet bg-clip-text text-transparent">
          Kinetix
        </span>
        <span className="text-[10px] font-medium tracking-wide text-zinc-500 flex items-center gap-1 mt-0.5">
          <Activity size={9} /> Agentic Payment Layer
        </span>
      </div>
    </div>
  );
}
