import { timingSafeEqual } from "node:crypto";

import { revalidatePath } from "next/cache";

import { createServiceClient } from "@/lib/supabase/service";
import { pollGeotabPositions } from "@/lib/telematics/geotab-poll";
import { pollGeotabTachograph } from "@/lib/telematics/tacho-poll";

/**
 * The GPS position poll, driven by Vercel Cron (`web/vercel.json`, every
 * minute).
 *
 * Geotab has no push feed, so this is how positions arrive: one
 * `Get DeviceStatusInfo` call for the whole fleet, then a write and a geofence
 * evaluation per truck that moved.
 *
 * Vercel sends `Authorization: Bearer <CRON_SECRET>` on cron invocations when
 * that variable is set. The URL is public, so without the secret anybody could
 * spend the Geotab rate limit for us — unset means refuse, not allow.
 *
 * Uses the service-role client (there is no user on a cron). That client
 * bypasses RLS, so this route returns counts and never rows.
 */

export const dynamic = "force-dynamic";
// One Geotab call, one reverse-geocode call and a few small writes per truck.
// Comfortably inside this; the ceiling is here so a hung upstream cannot hold
// a function open into the next minute's run indefinitely.
export const maxDuration = 60;

function authorised(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;

  const given = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret}`);
  if (given.length !== expected.length) {
    // Still burn a comparison so length is not a timing oracle.
    timingSafeEqual(expected, expected);
    return false;
  }
  return timingSafeEqual(given, expected);
}

export async function GET(request: Request) {
  if (!authorised(request)) {
    return new Response("Unauthorized", { status: 401 });
  }

  if (
    !process.env.NEXT_PUBLIC_SUPABASE_URL ||
    !process.env.SUPABASE_SERVICE_ROLE_KEY
  ) {
    return Response.json({ error: "database not configured" }, { status: 503 });
  }

  const supabase = createServiceClient();
  const result = await pollGeotabPositions(supabase, "cron");

  // Driver duty rides on the same minute and the same Geotab session. It is
  // logged to its own table and never affects this route's status: a missing
  // tachograph licence must not turn the GPS feed red.
  const tacho = await pollGeotabTachograph(supabase, "cron");

  // A stop flipping to delivered changes the dispatch board, the queue and the
  // map. Position-only updates do not — those pages read the live position on
  // navigation.
  if (result.autoDelivered) {
    revalidatePath("/active-loads");
    revalidatePath("/orders-queue");
    revalidatePath("/live-fleet-map");
    revalidatePath("/");
  }

  return Response.json(
    {
      ok: result.ok,
      error: result.message,
      updated: result.updated,
      unchanged: result.unchanged,
      rejected: result.rejected,
      unmatched: result.unmatched.length,
      autoDelivered: result.autoDelivered,
      tacho: { ok: tacho.ok, error: tacho.message, updated: tacho.updated },
    },
    // A failed poll is already in `gps_poll_runs`; the status is for the
    // Vercel cron log, where a red row is the quickest signal.
    { status: result.ok ? 200 : 502 },
  );
}
