"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";

import { signOut } from "@/lib/auth/actions";
import { Icon, cx } from "@/components/ui";
import { relativeTime } from "@/lib/format";
import type { AppUser } from "@/lib/auth/session";
import { ROLES, groupsFor } from "@/lib/auth/roles";

/** Live figures for the rail, resolved server-side and passed down. */
export interface ShellStats {
  activeLoads: number;
  unassignedOrders: number;
  outOfService: number;
  trucksOnline: number;
  trucksTotal: number;
  /** ISO timestamp of the freshest GPS fix, or null when there are none. */
  newestFix: string | null;
}

/**
 * Compact mark, for the rail.
 *
 * Not the full lockup. Two reasons it has to be a different drawing:
 *
 *  · At 32px the vertical "TMS" in the ribbon is about three pixels tall —
 *    illegible, and it reads as dirt on the glyph. The wordmark beside it
 *    already says TMS, so the lettering is redundant here anyway.
 *  · The brand navy sits at 1.17:1 against the rail. Invisible. On dark the
 *    B is drawn in white (≈17:1) with the violet carrying the brand.
 *
 * Inline rather than a file because it has to change colour with its
 * surroundings, which an <img> cannot do.
 */
function BrandMark({ tone = "dark" }: { tone?: "dark" | "light" }) {
  const letter = tone === "dark" ? "#FFFFFF" : "var(--color-brand)";
  const accent = tone === "dark" ? "var(--color-accent-rail)" : "var(--color-accent)";

  return (
    <svg
      viewBox="0 0 104 104"
      className="size-8 shrink-0"
      role="img"
      aria-label="Balkania TMS"
    >
      {/* ribbon, reduced to its silhouette */}
      <path fill={accent} d="M30 8 L12 15 C7 17 5 21 5 26 L5 70 L30 70 Z" />
      {/* drop */}
      <path
        fill={accent}
        d="M30 68 L30 86 C34 89 40 91 46 92 C38 96 28 96 22 93 A15 15 0 1 1 30 68 Z"
      />
      {/* B */}
      <path
        fill={letter}
        fillRule="evenodd"
        d="M34 6 L64 6 C82 6 91 14 91 26 C91 35 85 41 76 43
           C87 46 95 54 95 65 C95 78 83 82 63 82 L34 82 Z
           M52 20 L52 37 L63 37 C71 37 75 34 75 29 C75 23 71 20 63 20 Z
           M52 51 L52 68 L65 68 C74 68 79 65 79 59 C79 54 74 51 65 51 Z"
      />
    </svg>
  );
}

/**
 * The rail is permanent from `lg` up. Below that it is an off-canvas drawer:
 * a phone cannot spare 15rem of a ~23rem screen for navigation. Same markup in
 * both modes — only position and visibility change — so the module list, the
 * role filtering and the `prefetch={false}` rule below cannot drift apart
 * between a "desktop nav" and a "mobile nav".
 */
function Sidebar({
  pathname,
  user,
  stats,
  open,
  onClose,
}: {
  pathname: string;
  user: AppUser;
  stats: ShellStats;
  open: boolean;
  onClose: () => void;
}) {
  const counts: Record<string, { value: number; tone?: "warn" } | undefined> = {
    "active-loads": { value: stats.activeLoads },
    "orders-queue": { value: stats.unassignedOrders },
    fleet: { value: stats.outOfService, tone: "warn" },
  };

  return (
    <aside
      id="app-nav"
      className={cx(
        "fixed inset-y-0 left-0 z-50 flex w-rail max-w-[85vw] flex-col bg-rail transition-transform duration-200 lg:translate-x-0",
        open ? "translate-x-0 shadow-pop" : "-translate-x-full",
      )}
    >
      <div className="flex h-topbar items-center gap-2.5 border-b border-rail-line px-4">
        <BrandMark tone="dark" />
        <span className="flex min-w-0 flex-1 flex-col leading-none">
          <span className="truncate text-heading tracking-tight text-rail-ink-strong">
            Balkania
          </span>
          <span className="mt-0.5 font-mono text-label uppercase text-accent-rail">
            TMS
          </span>
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close navigation"
          className="-mr-1 rounded-sm p-1.5 text-rail-ink transition-colors hover:bg-rail-hover hover:text-rail-ink-strong lg:hidden"
        >
          <Icon name="close" className="text-[20px]" />
        </button>
      </div>

      <nav className="flex-1 overflow-y-auto px-3 py-4">
        {/* Only the modules this role may open. The proxy and the page guards
            enforce it; this keeps people from being shown locked doors. */}
        {groupsFor(user.role).map(({ group, modules }) => (
          <div key={group} className="mb-5 last:mb-0">
            <p className="px-2 pb-2 font-mono text-label uppercase text-rail-ink/60">
              {group}
            </p>
            <ul className="space-y-0.5">
              {modules.map((item) => {
                const active = pathname.startsWith(item.href);
                const count = counts[item.id];
                return (
                  <li key={item.href}>
                    <Link
                      href={item.href}
                      // Every dashboard route is dynamic and none has a
                      // `loading.tsx`, so a prefetch renders the whole page on
                      // the server. Seven nav links then meant seven full
                      // renders per page view — including Active Loads and the
                      // Live Fleet Map, which each bill the routing provider for a
                      // traffic-aware route. Navigation is a click, not a
                      // hover; the renders were not.
                      prefetch={false}
                      aria-current={active ? "page" : undefined}
                      className={cx(
                        "group relative flex items-center gap-2.5 rounded-sm px-2 py-2 text-body-sm transition-colors",
                        active
                          ? "bg-rail-hover font-medium text-rail-ink-strong"
                          : "text-rail-ink hover:bg-rail-raised hover:text-rail-ink-strong",
                      )}
                    >
                      {active ? (
                        <span className="absolute inset-y-1.5 -left-3 w-0.5 rounded-r-full bg-accent-rail" />
                      ) : null}
                      <Icon
                        name={item.icon}
                        filled={active}
                        className={cx(
                          "text-[19px]",
                          active ? "text-accent-rail" : "text-rail-ink/70",
                        )}
                      />
                      <span className="flex-1 truncate">{item.label}</span>
                      {count && count.value > 0 ? (
                        <span
                          className={cx(
                            "rounded-full px-1.5 py-px font-mono text-label tabular",
                            count.tone === "warn"
                              ? "bg-warn/20 text-warn"
                              : active
                                ? "bg-accent-rail text-rail"
                                : "bg-rail-hover text-rail-ink",
                          )}
                        >
                          {count.value}
                        </span>
                      ) : null}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>

      <div className="border-t border-rail-line p-3">
        <div className="mb-3 rounded-md bg-rail-raised p-3">
          <div className="flex items-center justify-between">
            <span className="font-mono text-label uppercase text-rail-ink/70">
              Fleet online
            </span>
            <span className="font-mono text-data-sm tabular text-rail-ink-strong">
              {stats.trucksOnline}/{stats.trucksTotal}
            </span>
          </div>
          <div className="mt-2 h-1 overflow-hidden rounded-full bg-rail">
            <div
              className="h-full rounded-full bg-ok"
              style={{
                width: `${stats.trucksTotal === 0 ? 0 : (stats.trucksOnline / stats.trucksTotal) * 100}%`,
              }}
            />
          </div>
        </div>

        <div className="flex items-center gap-1">
          <Link
            href="/account"
            // Same reason as the module links above: the account page was being
            // server-rendered as often as the board itself.
            prefetch={false}
            aria-current={pathname.startsWith("/account") ? "page" : undefined}
            title="Account settings"
            className={cx(
              "-mx-1 flex min-w-0 flex-1 items-center gap-2.5 rounded-sm px-1 py-1 transition-colors",
              pathname.startsWith("/account")
                ? "bg-rail-hover"
                : "hover:bg-rail-raised",
            )}
          >
            <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-rail-hover text-caption font-medium text-rail-ink-strong">
              {user.fullName
                .split(" ")
                .map((part) => part[0])
                .slice(0, 2)
                .join("")}
            </span>
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-body-sm font-medium text-rail-ink-strong">
                {user.fullName}
              </span>
              <span className="truncate text-caption text-rail-ink/70">
                {ROLES[user.role].label} · {user.email ?? user.depot}
              </span>
            </span>
          </Link>
          <form action={signOut}>
            <button
              type="submit"
              title="Sign out"
              className="rounded-sm p-1.5 text-rail-ink transition-colors hover:bg-rail-hover hover:text-rail-ink-strong"
            >
              <Icon name="logout" className="text-[18px]" />
            </button>
          </form>
        </div>

      </div>
    </aside>
  );
}

function Topbar({
  stats,
  navOpen,
  onOpenNav,
}: {
  stats: ShellStats;
  navOpen: boolean;
  onOpenNav: () => void;
}) {
  return (
    <header className="fixed inset-x-0 top-0 z-40 flex h-topbar items-center gap-3 border-b border-hairline bg-surface/85 px-3 backdrop-blur-md sm:gap-4 sm:px-6 lg:left-rail">
      <button
        type="button"
        onClick={onOpenNav}
        aria-label="Open navigation"
        aria-controls="app-nav"
        aria-expanded={navOpen}
        className="rounded-sm p-2 text-ink-muted transition-colors hover:bg-surface-muted hover:text-ink lg:hidden"
      >
        <Icon name="menu" className="text-[22px]" />
      </button>
      <span className="flex items-center gap-2 sm:hidden">
        <BrandMark tone="light" />
      </span>

      <label className="hidden h-9 w-full max-w-md items-center gap-2 rounded-sm border border-hairline bg-surface-muted px-3 focus-within:border-brand-border focus-within:bg-surface sm:flex">
        <Icon name="search" className="text-[18px] text-ink-subtle" />
        <input
          type="search"
          placeholder="Search loads, plates, CRM orders or customers"
          className="w-full bg-transparent text-body-sm text-ink outline-none placeholder:text-ink-subtle"
        />
      </label>

      <div className="ml-auto flex items-center gap-3">
        <div className="hidden flex-col items-end border-r border-hairline pr-3 lg:flex">
          <span className="font-mono text-label uppercase text-ink-subtle">
            GPS sync
          </span>
          <span
            className="font-mono text-data-sm text-ok"
            title="Newest position from the Geotab poll"
          >
            {stats.newestFix
              ? relativeTime(stats.newestFix, new Date())
              : "no fixes yet"}
          </span>
        </div>

        <button
          type="button"
          title="Alerts"
          className="relative rounded-sm p-2 text-ink-muted transition-colors hover:bg-surface-muted hover:text-ink"
        >
          <Icon name="notifications" className="text-[20px]" />
          <span className="absolute right-1.5 top-1.5 size-2 rounded-full border-2 border-surface bg-danger" />
        </button>
      </div>
    </header>
  );
}

export function AppShell({
  user,
  stats,
  children,
}: {
  user: AppUser;
  stats: ShellStats;
  children: ReactNode;
}) {
  const pathname = usePathname() ?? "";
  const [navOpen, setNavOpen] = useState(false);

  // A tap on a nav link changes the route; the drawer should not still be
  // covering the page that just loaded. Adjusting state during render on a
  // changed value is React's recommended form of this (no effect, no flash).
  const [navPath, setNavPath] = useState(pathname);
  if (navPath !== pathname) {
    setNavPath(pathname);
    setNavOpen(false);
  }

  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setNavOpen(false);
    };
    // Stop the page scrolling underneath the open drawer on touch screens.
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = previous;
      window.removeEventListener("keydown", onKey);
    };
  }, [navOpen]);

  return (
    <div className="min-h-screen bg-canvas">
      <Sidebar
        pathname={pathname}
        user={user}
        stats={stats}
        open={navOpen}
        onClose={() => setNavOpen(false)}
      />
      {navOpen ? (
        <div
          className="fixed inset-0 z-45 bg-ink/40 lg:hidden"
          onClick={() => setNavOpen(false)}
          aria-hidden="true"
        />
      ) : null}
      <Topbar stats={stats} navOpen={navOpen} onOpenNav={() => setNavOpen(true)} />
      <main className="pt-topbar lg:pl-rail">{children}</main>
    </div>
  );
}
