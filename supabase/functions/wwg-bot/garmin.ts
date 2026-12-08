// Garmin Connect Personal API (same endpoints as Garmin's official client, and as Splits' garmin_pull.py).
// Needs the GARMIN_PERSONAL_API_KEY Edge Function secret (connect.garmin.com → Settings → Personal API).
import type { GarminActivity } from "./schedule.ts";

const HOST = "https://personal.connectapi.garmin.com";

async function token(): Promise<string> {
  const key = Deno.env.get("GARMIN_PERSONAL_API_KEY");
  if (!key) throw new Error("GARMIN_PERSONAL_API_KEY isn't set in Supabase yet.");
  const res = await fetch(`${HOST}/personalapitoken-service/personal-api/personal-api-key/token`, {
    method: "POST", headers: { Accept: "*/*", Authorization: `ApiKey ${key}` },
  });
  if (!res.ok) {
    throw new Error(`Garmin sign-in failed (HTTP ${res.status})` +
      (res.status === 401 || res.status === 403 ? ": the API key may be wrong or expired." : "."));
  }
  let body = (await res.text()).trim();
  if (body.startsWith("{")) {
    const j = JSON.parse(body);
    body = j.access_token ?? j.accessToken ?? j.token ?? "";
  }
  if (!body) throw new Error("Garmin's sign-in response was empty.");
  return body;
}

/** Activities between two local dates (YYYY-MM-DD, inclusive). */
export async function garminActivities(startDate: string, endDate: string): Promise<GarminActivity[]> {
  const auth = { Accept: "application/json", Authorization: `Bearer ${await token()}` };
  const out: GarminActivity[] = [];
  for (let start = 0; ; start += 100) {
    const qs = new URLSearchParams({ start: String(start), limit: "100", startDate, endDate });
    const res = await fetch(`${HOST}/activitylist-service/activities/search/activities?${qs}`, { headers: auth });
    if (!res.ok) throw new Error(`Garmin activity pull failed (HTTP ${res.status}).`);
    let batch = await res.json();
    if (!Array.isArray(batch)) batch = batch?.activityList ?? batch?.activities ?? [];
    out.push(...batch);
    if (batch.length < 100) break;
  }
  return out;
}
