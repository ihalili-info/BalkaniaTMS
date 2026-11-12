"use client";

import { useState } from "react";

import { Icon, cx } from "@/components/ui";
import type { TachoPollRun } from "@/lib/data/fleet";
import type { Driver, Truck } from "@/lib/types";

import { ArchivedList } from "./archived-list";
import { DriversPanel, type DriverAssignment } from "./drivers-panel";
import { FleetManager, type Assignment } from "./fleet-manager";
import { GeotabDriverSync } from "./geotab-driver-sync";
import { GeotabSync } from "./geotab-sync";

type Tab = "trucks" | "drivers";

export function FleetTabs({
  trucks: allTrucks,
  truckAssignments,
  drivers: allDrivers,
  driverAssignments,
  tachoRun,
}: {
  /** Every truck, archived included (split below). */
  trucks: Truck[];
  truckAssignments: Record<string, Assignment>;
  drivers: Driver[];
  driverAssignments: Record<string, DriverAssignment>;
  tachoRun: TachoPollRun | null;
}) {
  const [tab, setTab] = useState<Tab>("trucks");
  // Archived rows (migration 0026) arrive with the rest so they can be
  // restored, but nothing live — cards, counts, pickers — sees them.
  const trucks = allTrucks.filter((t) => t.archived_at === null);
  const drivers = allDrivers.filter((d) => d.archived_at === null);
  // One clock for the render, so relative times inside it agree.
  const [now] = useState(() => new Date());

  const TABS: { key: Tab; label: string; icon: string; count: number }[] = [
    { key: "trucks", label: "Trucks", icon: "local_shipping", count: trucks.length },
    { key: "drivers", label: "Drivers", icon: "badge", count: drivers.length },
  ];

  return (
    <>
      <div className="mb-6 flex items-end justify-between gap-3 border-b border-hairline">
        <div role="tablist" aria-label="Fleet resources" className="flex gap-1">
          {TABS.map((t) => (
            <button
              key={t.key}
              role="tab"
              aria-selected={tab === t.key}
              onClick={() => setTab(t.key)}
              className={cx(
                "-mb-px flex items-center gap-2 border-b-2 px-3 py-2.5 text-body-sm transition-colors",
                tab === t.key
                  ? "border-brand font-medium text-ink"
                  : "border-transparent text-ink-muted hover:text-ink",
              )}
            >
              <Icon
                name={t.icon}
                filled={tab === t.key}
                className={cx("text-[18px]", tab === t.key && "text-brand")}
              />
              {t.label}
              <span className="font-mono text-label tabular text-ink-subtle">
                {t.count}
              </span>
            </button>
          ))}
        </div>

        {/* One sync per tab: vehicles on Trucks, drivers (for the tachograph
            feed) on Drivers. They pull different things, so each dialog only
            ever appears beside what it changes. */}
        <div className="pb-2">
          {tab === "trucks" ? <GeotabSync /> : <GeotabDriverSync />}
        </div>
      </div>

      {tab === "trucks" ? (
        <>
          <FleetManager
            // FleetManager keeps its own copy of the list for optimistic
            // edits; remount it when a restore or archive changes the set.
            key={trucks.map((t) => t.id).join()}
            trucks={trucks}
            assignments={truckAssignments}
            now={now}
          />
          <ArchivedList
            kind="trucks"
            items={allTrucks
              .filter((t) => t.archived_at !== null)
              .map((t) => ({
                id: t.id,
                title: t.license_plate,
                subtitle: t.label ?? t.make_model,
                archivedAt: t.archived_at as string,
              }))}
          />
        </>
      ) : (
        <>
          <DriversPanel
            drivers={drivers}
            trucks={trucks}
            assignments={driverAssignments}
            tachoRun={tachoRun}
            now={now}
          />
          <ArchivedList
            kind="drivers"
            items={allDrivers
              .filter((d) => d.archived_at !== null)
              .map((d) => ({
                id: d.id,
                title: d.full_name,
                subtitle: d.tachograph_card_no,
                archivedAt: d.archived_at as string,
              }))}
          />
        </>
      )}
    </>
  );
}
