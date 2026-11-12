"use server";

import { revalidatePath } from "next/cache";

import { getCurrentUser } from "@/lib/auth/session";
import { createServiceClient } from "@/lib/supabase/service";

import { pollGeotabPositions, type PollSummary } from "./geotab-poll";

/**
 * "Sync GPS" — the same poll the cron runs, on demand.
 *
 * Geotab returns the whole fleet in one call, so this is cheap enough to be a
 * button. It is the cron's code path exactly, which makes a press a real test
 * of the feed; what it does *not* prove is that the cron is firing — the GPS
 * feed card and the Live Fleet Map strip answer that from `gps_poll_runs`.
 *
 * The service-role client is used because the Geotab session row is
 * service-only. The session check below is therefore the access control.
 */

export type PollResult = PollSummary;

export async function syncGpsNow(): Promise<PollResult> {
  const failed = (message: string): PollResult => ({
    ok: false,
    message,
    updated: 0,
    unchanged: 0,
    rejected: 0,
    unmatched: [],
    lines: [],
    autoDelivered: false,
  });

  try {
    const user = await getCurrentUser();
    if (!user) return failed("Not signed in.");

    const result = await pollGeotabPositions(createServiceClient(), "manual");

    revalidatePath("/active-loads");
    revalidatePath("/live-fleet-map");
    revalidatePath("/fleet");
    if (result.autoDelivered) {
      revalidatePath("/orders-queue");
      revalidatePath("/");
    }
    return result;
  } catch (e) {
    return failed((e as Error).message);
  }
}
