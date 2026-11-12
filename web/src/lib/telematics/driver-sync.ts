"use server";

import { revalidatePath } from "next/cache";

import { requireAccess } from "@/lib/auth/guard";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";

import {
  GEOTAB_MISSING_MESSAGE,
  fetchDrivers,
  fetchDrivingTimeStatus,
  readGeotabConfig,
} from "./geotab";
import { sessionStore } from "./geotab-poll";
import { cardKey, nameKey, normaliseDrivingTime, sameCard } from "./tacho";
import { pollGeotabTachograph } from "./tacho-poll";

/**
 * Bringing Geotab's drivers into `drivers`, so the tachograph poll has rows to
 * write duty onto. The same three rules as the vehicle sync (`sync.ts`):
 *
 *  · **Match on the Geotab user id**, stored in `drivers.geotab_user_id` — the
 *    key the tachograph poll matches on.
 *  · **Adopt before creating.** A driver entered by hand is matched on their
 *    tachograph card number, then on name, and linked — never duplicated — so
 *    their loads stay on one row. A name match is flagged in the preview: two
 *    people can share a name, and a wrong link shows one driver's hours as
 *    another's.
 *  · **Never delete.** A driver gone from MyGeotab may carry load history. It
 *    is reported, not acted on.
 *
 * Geotab owns the user id and the card number (only when it holds one). The
 * name is taken on create and never overwritten — a dispatcher may have
 * corrected it. Phone, CPC, licence, home country and assigned truck are
 * dispatcher-owned and are never touched.
 *
 * Admin only: it reads provider credentials and writes driver rows.
 */

export interface DriverSyncRow {
  geotabUserId: string;
  name: string;
  card: string | null;
  action: "create" | "link" | "update" | "unchanged";
  /** The existing driver row this applies to. Null on create. */
  driverId: string | null;
  /** For a link: what tied the Geotab driver to the existing row. */
  matchedBy: "card" | "name" | null;
  /** Geotab currently has a driving-time snapshot for this driver. */
  hasDutyData: boolean;
}

export interface DriverSyncPlan {
  ok: boolean;
  message: string | null;
  rows: DriverSyncRow[];
  /** Drivers in our table that no Geotab driver matched. Reported only. */
  missingFromGeotab: string[];
  /** Archived in MyGeotab — left out. */
  inactive: number;
  /** Why driving-time data could not be read, when it could not. */
  tachoNote: string | null;
}

const EMPTY: DriverSyncPlan = {
  ok: false,
  message: null,
  rows: [],
  missingFromGeotab: [],
  inactive: 0,
  tachoNote: null,
};

/** Fetches from Geotab and works out what a sync would do. Writes nothing. */
export async function planDriverSync(): Promise<DriverSyncPlan> {
  try {
    await requireAccess("/integration-settings");

    const config = readGeotabConfig();
    if (!config) return { ...EMPTY, message: GEOTAB_MISSING_MESSAGE };

    // A human pressed the button, so the failed-login backoff does not apply.
    const store = sessionStore(createServiceClient());
    const { drivers: geotab, inactive } = await fetchDrivers(config, store, {
      force: true,
    });

    // Which Geotab drivers have duty data — shown so a dispatcher can see
    // before applying whether linking will fill anything. Best-effort.
    let withDuty = new Set<string>();
    let tachoNote: string | null = null;
    try {
      const statuses = await fetchDrivingTimeStatus(config, store, { force: true });
      withDuty = new Set(
        statuses
          .map(normaliseDrivingTime)
          .filter((r) => r.ok)
          .map((r) => (r.ok ? r.snapshot.geotabUserId : "")),
      );
    } catch (e) {
      tachoNote = `Driving-time data could not be read: ${(e as Error).message}`;
    }

    const supabase = await createClient();
    const { data: existing, error } = await supabase
      .from("drivers")
      .select("id, full_name, tachograph_card_no, geotab_user_id, archived_at");
    if (error) return { ...EMPTY, message: error.message };

    const ours = existing ?? [];
    const claimed = new Set<string>();
    const rows: DriverSyncRow[] = [];

    // Exact user-id matches first, so a looser match can never steal a row
    // another Geotab driver is already linked to.
    const pending: typeof geotab = [];
    for (const g of geotab) {
      const current = ours.find((d) => d.geotab_user_id === g.id);
      if (!current) {
        pending.push(g);
        continue;
      }
      claimed.add(current.id);
      const card = g.tachographCard ?? current.tachograph_card_no;
      rows.push({
        geotabUserId: g.id,
        name: current.full_name,
        card,
        action:
          cardKey(card) !== cardKey(current.tachograph_card_no) ? "update" : "unchanged",
        driverId: current.id,
        matchedBy: null,
        hasDutyData: withDuty.has(g.id),
      });
    }

    for (const g of pending) {
      const free = ours.filter((d) => !claimed.has(d.id) && !d.geotab_user_id);
      const byCard = g.tachographCard
        ? free.find((d) => sameCard(d.tachograph_card_no, g.tachographCard))
        : undefined;
      const byName = free.find(
        (d) => nameKey(d.full_name) !== "" && nameKey(d.full_name) === nameKey(g.fullName),
      );
      const adopt = byCard ?? byName;

      if (adopt) {
        claimed.add(adopt.id);
        rows.push({
          geotabUserId: g.id,
          name: adopt.full_name,
          card: g.tachographCard ?? adopt.tachograph_card_no,
          action: "link",
          driverId: adopt.id,
          matchedBy: byCard ? "card" : "name",
          hasDutyData: withDuty.has(g.id),
        });
        continue;
      }

      rows.push({
        geotabUserId: g.id,
        name: g.fullName,
        card: g.tachographCard,
        action: "create",
        driverId: null,
        matchedBy: null,
        hasDutyData: withDuty.has(g.id),
      });
    }

    return {
      ok: true,
      message: null,
      rows,
      // Archived drivers are expected to be gone from Geotab; not news.
      missingFromGeotab: ours
        .filter((d) => !claimed.has(d.id) && !d.archived_at)
        .map((d) => d.full_name),
      inactive,
      tachoNote,
    };
  } catch (e) {
    return { ...EMPTY, message: (e as Error).message };
  }
}

export interface DriverSyncResult {
  ok: boolean;
  created: number;
  updated: number;
  message: string | null;
  /** Outcome of the duty refresh run straight after linking. */
  dutyNote: string | null;
}

const UNIQUE_VIOLATION = "23505";

/** Applies the plan, then pulls duty once so the cards fill immediately. */
export async function applyDriverSync(): Promise<DriverSyncResult> {
  const fail = (message: string | null, created = 0, updated = 0) => ({
    ok: false,
    created,
    updated,
    message,
    dutyNote: null,
  });

  try {
    await requireAccess("/integration-settings");

    const plan = await planDriverSync();
    if (!plan.ok) return fail(plan.message);

    const supabase = await createClient();
    let created = 0;
    let updated = 0;

    for (const row of plan.rows) {
      if (row.action === "unchanged") continue;

      const cardTaken = (code: string | undefined) =>
        code === UNIQUE_VIOLATION
          ? `${row.name}: tachograph card ${row.card} is already on another driver — correct it on the Drivers tab, then sync again.`
          : null;

      if (row.action === "create" || row.driverId === null) {
        const { error } = await supabase.from("drivers").insert({
          full_name: row.name,
          tachograph_card_no: row.card,
          geotab_user_id: row.geotabUserId,
        });
        if (error) {
          return fail(cardTaken(error.code) ?? `${row.name}: ${error.message}`, created, updated);
        }
        created += 1;
        continue;
      }

      // Only what Geotab owns. The name stays as the dispatcher has it.
      const { error } = await supabase
        .from("drivers")
        .update({ geotab_user_id: row.geotabUserId, tachograph_card_no: row.card })
        .eq("id", row.driverId);
      if (error) {
        return fail(cardTaken(error.code) ?? `${row.name}: ${error.message}`, created, updated);
      }
      updated += 1;
    }

    // A human pressed the button: skip the failed-login backoff.
    const duty = await pollGeotabTachograph(createServiceClient(), "manual", {
      force: true,
    });

    revalidatePath("/fleet");
    revalidatePath("/active-loads");
    return {
      ok: true,
      created,
      updated,
      message: null,
      dutyNote: duty.ok
        ? `Driving time read for ${duty.updated} driver${duty.updated === 1 ? "" : "s"}.`
        : `Drivers saved, but driving time could not be read: ${duty.message}`,
    };
  } catch (e) {
    return fail((e as Error).message);
  }
}
