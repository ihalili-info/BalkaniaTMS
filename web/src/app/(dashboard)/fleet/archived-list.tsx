"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Button, Icon } from "@/components/ui";
import { restoreDriver, restoreTruck } from "@/lib/data/mutations";
import { formatDateFull } from "@/lib/format";

export interface ArchivedItem {
  id: string;
  title: string;
  subtitle: string | null;
  archivedAt: string;
}

/**
 * Archived trucks or drivers (migration 0026), collapsed under the live list.
 *
 * Archived rows are kept because past loads name them; this is the one place
 * they still appear, so a mistaken archive can be undone.
 */
export function ArchivedList({
  kind,
  items,
}: {
  kind: "trucks" | "drivers";
  items: ArchivedItem[];
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [, startTransition] = useTransition();

  if (items.length === 0) return null;

  const restore = (id: string) => {
    setError(null);
    setBusyId(id);
    startTransition(async () => {
      const result =
        kind === "trucks" ? await restoreTruck(id) : await restoreDriver(id);
      setBusyId(null);
      if (result.ok) router.refresh();
      else setError(result.message ?? "Could not restore.");
    });
  };

  return (
    <details className="mt-6 rounded-lg border border-hairline bg-surface shadow-card">
      <summary className="flex cursor-pointer items-center gap-2 px-4 py-3 text-body-sm text-ink-muted hover:text-ink">
        <Icon name="inventory_2" className="text-[18px] text-ink-subtle" />
        Archived {kind} ({items.length})
        <span className="text-caption text-ink-subtle">
          — kept for load history, hidden from planning and the map
        </span>
      </summary>

      {error ? (
        <p
          role="alert"
          className="mx-4 mb-3 flex items-start gap-2 rounded-sm border border-danger-border bg-danger-soft px-3 py-2 text-body-sm text-danger"
        >
          <Icon name="error" className="mt-px text-[17px]" />
          {error}
        </p>
      ) : null}

      <ul className="divide-y divide-hairline border-t border-hairline">
        {items.map((item) => (
          <li key={item.id} className="flex items-center gap-3 px-4 py-2.5">
            <div className="min-w-0 flex-1">
              <p className="truncate text-body-sm text-ink">{item.title}</p>
              <p className="truncate text-caption text-ink-subtle">
                {item.subtitle ? `${item.subtitle} · ` : ""}archived{" "}
                {formatDateFull(item.archivedAt)}
              </p>
            </div>
            <Button
              icon={busyId === item.id ? "progress_activity" : "unarchive"}
              disabled={busyId !== null}
              onClick={() => restore(item.id)}
            >
              Restore
            </Button>
          </li>
        ))}
      </ul>
    </details>
  );
}
