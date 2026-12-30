import type { Env } from "./env.js";
import { listAgentReadySubscribers } from "./marketing.js";
import { persistScan, scanStore } from "./scan.js";
import { domainsForRescan, readScanById, type StoredScan } from "./storage.js";
import { parseStoreHost } from "./target.js";

const SLOT_MS = 5 * 60_000;
const SLOTS_PER_PASS = 18;
const MAX_BATCH = 6;
const DAY_SECONDS = 86_400;
const MIN_COOLDOWN_NIGHTS = 3;
const HOUR_MS = 3_600_000;

function night(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

function planKey(time: number): string {
  return `cron:plan:${night(time)}`;
}

function attemptKey(host: string): string {
  return `cron:last-attempt:${host}`;
}

function cooldownKey(host: string): string {
  return `cron:cooldown:${host}`;
}

function resultKey(time: number, host: string): string {
  return `cron:result:${night(time)}:${host}`;
}

interface NightResult {
  scanId: string | null;
  retryAfter: number | null;
}

interface RescanCooldown {
  failedNight: string;
  eligibleNight: string | null;
}

interface RescanPlanMetadata {
  cooldownNights: number;
}

// Hidden-only domains must not be reintroduced by a subscription or a plan made before they were hidden.
async function isHidden(db: D1Database, host: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT hidden FROM scans WHERE domain = ? ORDER BY hidden LIMIT 1")
    .bind(host)
    .first<{ hidden: number }>();
  return row?.hidden === 1;
}

/** Freeze tonight's order before anyone scans. One slot never selects from another slot's changing KV state. */
export async function planRescans(env: Env, time: number): Promise<void> {
  if (!env.SCANS || !env.DB) throw new Error("Nightly rescans require SCANS and DB");
  if (await env.SCANS.get(planKey(time))) return;
  // Consider all visible hosts (including v1-only) before applying nightly capacity.
  const visible = new Set(await domainsForRescan(env, 2 ** 31 - 1));
  const hosts = new Set(visible);
  try {
    const subscribers = await listAgentReadySubscribers(env);
    const { results } = await env.DB.prepare(
      "SELECT domain FROM scans GROUP BY domain HAVING MIN(hidden) = 1",
    ).all<{ domain: string }>();
    const hidden = new Set(results.map((r) => r.domain));
    for (const subscriber of subscribers) {
      const host = parseStoreHost(subscriber.shopDomain);
      if (host && !hidden.has(host)) hosts.add(host);
    }
  } catch (e) {
    console.error(
      "[cron] subscriber roster unavailable; planning visible stores:",
      (e as Error).message,
    );
  }
  const roster = [...hosts];
  const candidates: { host: string; lastAttempt: number }[] = [];
  const tonight = night(time);
  for (let i = 0; i < roster.length; i += 100) {
    const batch = roster.slice(i, i + 100);
    const [timestamps, cooldowns] = await Promise.all([
      env.SCANS.get(batch.map(attemptKey), "text"),
      env.SCANS.get<RescanCooldown>(batch.map(cooldownKey), "json"),
    ]);
    for (const host of batch) {
      const eligibleNight = cooldowns.get(cooldownKey(host))?.eligibleNight;
      if (eligibleNight && eligibleNight > tonight) continue;
      candidates.push({ host, lastAttempt: Number(timestamps.get(attemptKey(host)) ?? 0) });
    }
  }
  // Stable ties keep the D1 order (oldest complete scan first).
  candidates.sort((a, b) => a.lastAttempt - b.lastAttempt);
  const capacity = SLOTS_PER_PASS * MAX_BATCH;
  const rotationNights = Math.max(1, Math.ceil(visible.size / capacity));
  const metadata: RescanPlanMetadata = {
    cooldownNights: Math.max(MIN_COOLDOWN_NIGHTS, 2 * rotationNights),
  };
  // Reserve visible stores' nightly turns before using spare capacity for subscriber-only hosts.
  const selected = new Set<string>();
  for (const { host } of candidates) {
    if (visible.has(host)) selected.add(host);
    if (selected.size === capacity) break;
  }
  for (const { host } of candidates) {
    if (selected.size === capacity) break;
    selected.add(host);
  }
  const plan: string[] = [];
  for (const { host } of candidates) {
    if (selected.has(host)) plan.push(host);
  }
  if (plan.length < candidates.length)
    console.warn(`[cron] ${candidates.length - plan.length} hosts deferred to another night`);
  // Freeze the cooldown with the roster without changing the stored hostname array.
  await env.SCANS.put(planKey(time), JSON.stringify(plan), { expirationTtl: DAY_SECONDS, metadata });
}

async function trackRescan(
  kv: KVNamespace,
  host: string,
  time: number,
  complete: boolean,
  cooldownNights: number,
) {
  const key = cooldownKey(host);
  const previous = await kv.get<RescanCooldown>(key, "json");
  if (complete) {
    if (previous) await kv.delete(key);
    return;
  }
  const tonight = night(time);
  if (previous?.failedNight === tonight) return;
  // No TTL: missing a turn (including during cooldown) must not erase the failure streak.
  const state: RescanCooldown = {
    failedNight: tonight,
    eligibleNight: previous ? night(time + cooldownNights * DAY_SECONDS * 1000) : null,
  };
  await kv.put(key, JSON.stringify(state));
}

async function attempt(
  env: Env,
  host: string,
  time: number,
  retry: boolean,
  cooldownNights: number,
): Promise<void> {
  const kv = env.SCANS!;
  if (Number(await kv.get(attemptKey(host))) >= time || (await isHidden(env.DB!, host))) return;
  if (retry) {
    const first = await kv.get<NightResult>(resultKey(time, host), "json");
    if (!first?.retryAfter || Date.now() < first.retryAfter) return;
  }
  // Reserve before network I/O; separate keys avoid a second write to the same KV key in one second.
  const stopBy = time + SLOT_MS - 10_000;
  if (Date.now() >= stopBy) return;
  await kv.put(attemptKey(host), String(Date.now()));
  const remaining = stopBy - Date.now();
  if (remaining <= 0) return;
  const deadline = AbortSignal.timeout(Math.min(40_000, remaining));
  let scanId: string | null = null;
  let incomplete = false;
  let complete = false;
  try {
    const scan = await scanStore(host, deadline);
    incomplete = Boolean(scan.score.incomplete);
    complete = !incomplete;
    await persistScan(env, scan);
    scanId = scan.id;
  } catch (e) {
    incomplete ||= deadline.aborted;
    console.error(`[cron] rescan failed for ${host}:`, (e as Error).message);
  }
  const result: NightResult = {
    scanId,
    retryAfter: !retry && incomplete ? Date.now() + HOUR_MS : null,
  };
  await kv.put(resultKey(time, host), JSON.stringify(result), { expirationTtl: DAY_SECONDS });
  await trackRescan(kv, host, time, complete, cooldownNights);
}

/** 02:00–03:25 UTC first pass; 03:30–04:55 the same slots revisit only incomplete attempts. */
export async function runRescanSlot(env: Env, time: number): Promise<void> {
  if (!env.SCANS || !env.DB) throw new Error("Nightly rescans require SCANS and DB");
  const start = Date.parse(`${night(time)}T02:00:00Z`);
  const slot = (time - start) / SLOT_MS;
  if (
    !Number.isInteger(slot) ||
    slot < 0 ||
    slot >= 2 * SLOTS_PER_PASS ||
    Date.now() < time ||
    Date.now() >= time + SLOT_MS
  )
    return;
  const { value: plan, metadata } = await env.SCANS.getWithMetadata<string[], RescanPlanMetadata>(
    planKey(time),
    "json",
  );
  if (!plan) throw new Error(`Missing nightly rescan plan for ${night(time)}`);
  const cooldownNights = metadata?.cooldownNights ?? MIN_COOLDOWN_NIGHTS;
  const index = slot % SLOTS_PER_PASS;
  const offset = (i: number) => Math.ceil((i * plan.length) / SLOTS_PER_PASS);
  let failed = false;
  for (const host of plan.slice(offset(index), offset(index + 1))) {
    try {
      await attempt(env, host, time, slot >= SLOTS_PER_PASS, cooldownNights);
    } catch (e) {
      failed = true;
      console.error(`[cron] could not track attempt for ${host}:`, (e as Error).message);
    }
  }
  if (failed) throw new Error("Could not track every attempt in this rescan slot");
}

/** Neither a visitor's scan nor yesterday's complete D1 row is a substitute for tonight's attempt. */
export async function readNightScan(
  env: Env,
  host: string,
  time: number,
): Promise<StoredScan | null> {
  const result = await env.SCANS?.get<NightResult>(resultKey(time, host), "json");
  return result?.scanId ? readScanById(env, result.scanId) : null;
}
