import { readFileSync } from "node:fs";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import worker, { app } from "../src/index.js";
import type { Env } from "../src/env.js";
import * as scanner from "../src/scan.js";

const DAY_MS = 86_400_000;

// Execute the actual prepared queries against the checked-in schema. Returning canned
// D1 rows here would let a missing WHERE clause or a misordered bind pass unnoticed.
let sql: DatabaseSync;
let env: Env;
let values: Map<string, string>;
let expiresAt: Map<string, number>;
let metadata: Map<string, unknown>;
let row: number;
beforeEach(() => {
  // Vite 5's built-in module list predates node:sqlite; load it from the Node 24 runtime.
  const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  sql = new sqlite.DatabaseSync(":memory:");
  for (const file of ["0001_init", "0002_scan_history"]) {
    sql.exec(readFileSync(new URL(`../migrations/${file}.sql`, import.meta.url), "utf8"));
  }
  row = 0;
  values = new Map();
  expiresAt = new Map();
  metadata = new Map();
  env = {
    DB: {
      prepare(query: string) {
        const statement = sql.prepare(query);
        return {
          all: async () => ({ results: statement.all() }),
          bind: (...args: SQLInputValue[]) => ({
            all: async () => ({ results: statement.all(...args) }),
            first: async () => statement.get(...args) ?? null,
            run: async () => statement.run(...args),
          }),
        };
      },
    },
    SCANS: {
      async get(key: string | string[], type?: string) {
        const get = (k: string) => {
          const expiration = expiresAt.get(k);
          if (expiration !== undefined && expiration <= Date.now()) return null;
          const value = values.get(k) ?? null;
          return type === "json" && value !== null ? JSON.parse(value) : value;
        };
        if (Array.isArray(key)) {
          if (key.length > 100) throw new Error("KV bulk read exceeds 100 keys");
          return new Map(key.map((k) => [k, get(k)]));
        }
        return get(key);
      },
      async getWithMetadata(key: string, type: string) {
        const value = await this.get(key, type);
        return { value, metadata: value === null ? null : (metadata.get(key) ?? null) };
      },
      async put(key: string, value: string, options?: { expirationTtl?: number; metadata?: unknown }) {
        values.set(key, value);
        if (options?.expirationTtl !== undefined) {
          expiresAt.set(key, Date.now() + options.expirationTtl * 1000);
        } else {
          expiresAt.delete(key);
        }
        if (options?.metadata === undefined) metadata.delete(key);
        else metadata.set(key, options.metadata);
      },
      async delete(key: string) {
        values.delete(key);
        expiresAt.delete(key);
        metadata.delete(key);
      },
    },
    AGENT_SECRET: "fixture",
    MARKETING_BASE_URL: "https://marketing.invalid",
  } as unknown as Env;
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sql.close();
});

function seed(domain: string, stamp: string, overall: number, content = overall, hidden = 0) {
  sql
    .prepare(
      "INSERT INTO scans (id,domain,target_url,overall,grade,category_content,scanned_at,hidden) VALUES (?,?,?,?,?,?,?,?)",
    )
    .run(`seed-${row++}`, domain, `https://${domain}/`, overall, "C", content, stamp, hidden);
}

async function tick(cron: string, t: number) {
  vi.setSystemTime(t + 1500);
  await worker.scheduled(
    { cron, scheduledTime: t + 400, noRetry() {} } as ScheduledController,
    env,
  );
}

async function runNight(start: number) {
  await tick("45 1 * * *", start - 15 * 60_000);
  for (let i = 0; i < 36; i++) await tick("*/5 2-4 * * *", start + i * 5 * 60_000);
}

function scanResult(
  host: string,
  incomplete: boolean,
): Awaited<ReturnType<typeof scanner.scanStore>> {
  return {
    id: `${host}-${Date.now()}`,
    target: `https://${host}/`,
    scannedAt: new Date().toISOString(),
    meta: {
      apiVersion: "0.3.0",
      checksCovered: 18,
      checksTotal: 18,
      limitedCoverage: false,
      cached: false,
      durationMs: 5,
    },
    score: { overall: 95, grade: "A", incomplete, categories: [] },
    results: [],
  };
}

it("ranks the latest visible v2 row inside each window; v1, hidden and junk rows take no ranks", async () => {
  vi.setSystemTime(new Date("2026-12-04T06:00:00Z"));
  const old = "2026-12-03T09:41:59.999Z";
  const cutoff = "2026-12-03T09:42:00.000Z";
  seed("legacy.dev", old, 99);
  seed("mixed.dev", old, 98);
  seed("mixed.dev", cutoff, 70, 95);
  seed("mixed.dev", cutoff, 100, 100, 1);
  seed("other.dev", cutoff, 80, 55);
  seed("store.com&quot", cutoff, 100);
  seed("null", cutoff, 100);
  async function board(query: string) {
    const res = await app.request(`/leaderboard?${query}`, {}, env);
    expect(res.status).toBe(200);
    const { entries } = (await res.json()) as {
      entries: Array<{ rank: number; domain: string; score: number }>;
    };
    return entries.map((r) => [r.rank, r.domain, r.score]);
  }
  for (const period of ["all", "7d", "30d"]) {
    expect(await board(`period=${period}`)).toEqual([
      [1, "other.dev", 80],
      [2, "mixed.dev", 70],
    ]);
    expect(await board(`period=${period}&category=content`)).toEqual([
      [1, "mixed.dev", 70],
      [2, "other.dev", 80],
    ]);
  }
  vi.setSystemTime(new Date("2027-01-04T06:00:00Z"));
  seed("mixed.dev", "2026-12-15T09:00:00Z", 75);
  expect(await board("period=7d")).toEqual([]);
  expect(await board("period=30d")).toEqual([[1, "mixed.dev", 75]]);
});

it("gives each planned host its own turn and at most one later retry; alerts use only tonight's stored report", async () => {
  const old = "2026-12-03T09:37:00.000Z";
  const hosts = Array.from({ length: 52 }, (_, i) => `store${i}.dev`);
  for (const host of hosts) seed(host, old, 20);
  seed("hidden.dev", old, 99, 99, 1);
  seed("junk.dev&quot", old, 99);
  // A subscriber needn't have a complete leaderboard row to get monitored.
  const contacts = ["subscriber.dev", "hidden.dev", "store0.dev"].map((shopDomain, i) => ({
    shopDomain,
    email: `sub${i}@example.org`,
  }));
  const fetch = vi.fn(async (url: string) => {
    if (!url.startsWith("https://marketing.invalid/api/contacts/list?"))
      throw new Error(`unexpected fetch: ${url}`);
    return Response.json({ contacts });
  });
  vi.stubGlobal("fetch", fetch);
  values.set("cron:last-attempt:store0.dev", String(Date.parse("2026-12-07T04:00Z")));
  const calls = new Map<string, number[]>();
  const visit = vi.spyOn(scanner, "scanStore").mockImplementation(async (host, deadline) => {
    expect(deadline).toBeInstanceOf(AbortSignal);
    const times = calls.get(host) ?? [];
    times.push(Date.now());
    calls.set(host, times);
    const incomplete = host !== "store1.dev" && !(host === "subscriber.dev" && times.length === 2);
    return {
      id: `${host}-${times.length}`,
      target: `https://${host}/`,
      scannedAt: new Date().toISOString(),
      meta: {
        apiVersion: "0.3.0",
        methodology: "v2",
        checksCovered: 18,
        checksTotal: 18,
        limitedCoverage: false,
        cached: false,
        durationMs: 500,
      },
      score: { overall: 95, grade: "A", incomplete, categories: [] },
      results: [],
    };
  });
  const day = "2026-12-08";
  const start = Date.parse(`${day}T02:00:00Z`);
  const slots = "*/5 2-4 * * *";
  await tick("45 1 * * *", start - 15 * 60_000);
  for (let i = 0; i < 36; i++) {
    const t = start + i * 5 * 60_000;
    const before = visit.mock.calls.length;
    await tick(slots, t);
    expect(visit.mock.calls.length - before).toBeLessThanOrEqual(3); // 53 hosts divided among 18 slots
    await tick(slots, t); // duplicate delivery doesn't consume another attempt
  }
  expect([...calls.keys()].sort()).toEqual([...hosts, "subscriber.dev"].sort());
  expect([...calls.keys()].at(-1)).toBe("store0.dev"); // oldest D1 row, but most recently attempted
  for (const [host, times] of calls) {
    expect(times).toHaveLength(host === "store1.dev" ? 1 : 2);
    if (times.length === 2) expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(3_600_000);
  }
  expect(sql.prepare("SELECT COUNT(*) AS n FROM scans WHERE scanned_at > ?").get(old)?.n).toBe(2);
  const total = visit.mock.calls.length;
  contacts.push({ shopDomain: "late.dev", email: "late@example.org" });
  values.set("cron:result:2026-12-07:late.dev", JSON.stringify({ scanId: "subscriber.dev-2" }));
  await tick("15 5 * * *", start + 195 * 60_000);
  expect(sql.prepare("SELECT domain,last_overall FROM scan_history").all()).toEqual([
    { domain: "subscriber.dev", last_overall: 95 },
  ]);
  expect(visit.mock.calls).toHaveLength(total);
  expect(fetch.mock.calls.every(([url]) => url.includes("/api/contacts/list?"))).toBe(true);
});

it("rotates overflow by attempt time, without subscriber-only hosts taking visible stores' slots", async () => {
  const start = Date.parse("2026-12-09T02:00Z");
  const domains = Array.from({ length: 109 }, (_, i) => `shop${i}.dev`);
  for (const host of domains) {
    seed(host, "2026-12-02T00:00:00Z", 20);
    // All but the last domain got a turn last night but couldn't produce a new ranked row.
    if (host !== "shop108.dev") values.set(`cron:last-attempt:${host}`, String(start - 86_400_000));
  }
  vi.stubGlobal("fetch", async () =>
    Response.json({ contacts: [{ shopDomain: "subscriber.dev" }] }),
  );
  const visit = vi.spyOn(scanner, "scanStore").mockResolvedValue({
    id: "partial",
    target: "https://partial.dev/",
    scannedAt: new Date(start).toISOString(),
    meta: {
      apiVersion: "0.3.0",
      checksCovered: 18,
      checksTotal: 18,
      limitedCoverage: false,
      cached: false,
      durationMs: 5,
    },
    score: { incomplete: true },
    results: [],
  });
  await tick("45 1 * * *", start - 15 * 60_000);
  for (let i = 0; i < 18; i++) await tick("*/5 2-4 * * *", start + i * 5 * 60_000);
  const visited = visit.mock.calls.map(([host]) => host);
  expect(visited[0]).toBe("shop108.dev");
  expect(new Set(visited).size).toBe(108);
  expect(visited).not.toContain("subscriber.dev");
  const deferred = domains.find((host) => !visited.includes(host));
  await tick("45 1 * * *", start + 86_400_000 - 15 * 60_000);
  await tick("*/5 2-4 * * *", start + 86_400_000);
  expect(visit.mock.calls[108]?.[0]).toBe(deferred);
});

it("reaches a healthy store on night two when the 100 oldest visible stores fail", async () => {
  const start = Date.parse("2026-12-10T02:00Z");
  const failing = Array.from({ length: 100 }, (_, i) => `failing${i}.dev`);
  for (const host of failing) seed(host, "2026-12-01T00:00:00Z", 20);
  for (let i = 0; i < 8; i++) seed(`other${i}.dev`, "2026-12-02T00:00:00Z", 30);
  seed("healthy.dev", "2026-12-03T00:00:00Z", 40);
  vi.stubGlobal("fetch", async () => Response.json({ contacts: [] }));
  const visit = vi
    .spyOn(scanner, "scanStore")
    .mockImplementation(async (host) => scanResult(host, host.startsWith("failing")));

  await runNight(start);
  const firstNight = visit.mock.calls.map(([host]) => host);
  expect(new Set(firstNight).size).toBe(108);
  expect(firstNight.slice(0, 100).sort()).toEqual(failing.sort());
  expect(firstNight).not.toContain("healthy.dev");
  const failingRows = sql.prepare("SELECT COUNT(*) AS n FROM scans WHERE domain LIKE 'failing%'");
  expect(failingRows.get()?.n).toBe(100);

  visit.mockClear();
  await runNight(start + DAY_MS);
  expect(visit.mock.calls[0]?.[0]).toBe("healthy.dev");
  expect(
    sql.prepare("SELECT MAX(overall) AS score FROM scans WHERE domain = 'healthy.dev'").get()?.score,
  ).toBe(95);
});

it("reaches the healthy store on night nine when 864 older domains keep failing", async () => {
  const start = Date.parse("2026-12-10T02:00Z");
  for (let i = 0; i < 864; i++) seed(`failing${i}.dev`, "2026-12-01T00:00:00Z", 20);
  seed("healthy.dev", "2026-12-03T00:00:00Z", 40);
  vi.stubGlobal("fetch", async () => Response.json({ contacts: [] }));
  vi.spyOn(console, "error").mockImplementation(() => {});
  const visit = vi.spyOn(scanner, "scanStore").mockImplementation(async (host) => {
    if (host !== "healthy.dev") throw new Error("Host unreachable");
    return scanResult(host, false);
  });

  for (let day = 0; day < 8; day++) {
    visit.mockClear();
    await runNight(start + day * DAY_MS);
    expect(visit).toHaveBeenCalledTimes(108);
    expect(visit.mock.calls.map(([host]) => host)).not.toContain("healthy.dev");
  }

  visit.mockClear();
  const ninthNight = start + 8 * DAY_MS;
  await runNight(ninthNight);
  expect(visit.mock.calls[0]?.[0]).toBe("healthy.dev");
  const score = sql.prepare(
    "SELECT overall FROM scans WHERE domain = 'healthy.dev' AND scanned_at >= ?",
  );
  expect(score.get(new Date(ninthNight).toISOString())?.overall).toBe(95);
});

it.each([
  [324, 6],
  [432, 8],
])("scans every failing store less often than healthy stores over 24 nights (%i visible)", async (domainCount, expectedCooldown) => {
  const start = Date.parse("2026-12-10T02:00Z");
  const hosts = Array.from({ length: domainCount }, (_, i) => `shop${i}.dev`);
  const failing = new Set(hosts.slice(0, domainCount / 3));
  for (const host of hosts) {
    seed(host, failing.has(host) ? "2026-12-01T00:00:00Z" : "2026-12-02T00:00:00Z", 20);
  }
  vi.stubGlobal("fetch", async () => Response.json({ contacts: [] }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const visit = vi
    .spyOn(scanner, "scanStore")
    .mockImplementation(async (host) => scanResult(host, failing.has(host)));
  const nightsByHost = new Map(hosts.map((host) => [host, [] as number[]]));

  for (let day = 0; day < 24; day++) {
    visit.mockClear();
    await runNight(start + day * DAY_MS);
    const visited = new Set(visit.mock.calls.map(([host]) => host));
    for (const host of visited) nightsByHost.get(host)!.push(day);
  }

  const failingNights = hosts.filter((host) => failing.has(host)).map((host) => nightsByHost.get(host)!);
  const healthyNights = hosts.filter((host) => !failing.has(host)).map((host) => nightsByHost.get(host)!);
  const failingCounts = failingNights.map((nights) => nights.length);
  const healthyCounts = healthyNights.map((nights) => nights.length);
  // At least one probe after two failed nights; each count excludes same-night retries.
  expect(Math.min(...failingCounts)).toBeGreaterThan(2);
  expect(Math.max(...failingCounts)).toBeLessThan(Math.min(...healthyCounts));
  for (const nights of failingNights) {
    for (let i = 2; i < nights.length; i++) {
      expect(nights[i]! - nights[i - 1]!).toBeGreaterThanOrEqual(expectedCooldown);
    }
  }
});

it("skips two intervening rosters, cools down again after a failed probe and resets on a complete scan", async () => {
  const start = Date.parse("2026-12-10T02:00Z");
  seed("flaky.dev", "2026-12-03T00:00:00Z", 20);
  vi.stubGlobal("fetch", async () => Response.json({ contacts: [] }));
  vi.spyOn(console, "error").mockImplementation(() => {});
  const visit = vi.spyOn(scanner, "scanStore").mockRejectedValue(new Error("Host unreachable"));
  const nightlyVisits = async (day: number) => {
    visit.mockClear();
    await runNight(start + day * DAY_MS);
    return visit.mock.calls.map(([host]) => host);
  };

  expect(await nightlyVisits(0)).toEqual(["flaky.dev"]);
  // A roster written before cooldown metadata was added still uses the three-night minimum.
  values.set("cron:plan:2026-12-11", JSON.stringify(["flaky.dev"]));
  expect(await nightlyVisits(1)).toEqual(["flaky.dev"]);
  for (const day of [2, 3]) expect(await nightlyVisits(day)).toEqual([]);
  expect(await nightlyVisits(4)).toEqual(["flaky.dev"]); // three UTC dates after the second failure
  for (const day of [5, 6]) expect(await nightlyVisits(day)).toEqual([]);
  visit.mockImplementationOnce(async (host) => scanResult(host, false));
  expect(await nightlyVisits(7)).toEqual(["flaky.dev"]);
  expect(await nightlyVisits(8)).toEqual(["flaky.dev"]);
  expect(await nightlyVisits(9)).toEqual(["flaky.dev"]); // the failure after recovery was only strike one
  expect(await nightlyVisits(10)).toEqual([]);
});

it("counts a failed first attempt and retry as one UTC night and clears the streak on a successful retry", async () => {
  const start = Date.parse("2026-12-10T02:00Z");
  seed("retry.dev", "2026-12-03T00:00:00Z", 20);
  vi.stubGlobal("fetch", async () => Response.json({ contacts: [] }));
  const visit = vi
    .spyOn(scanner, "scanStore")
    .mockImplementation(async (host) => scanResult(host, true));

  await runNight(start);
  expect(visit.mock.calls.map(([host]) => host)).toEqual(["retry.dev", "retry.dev"]);
  visit.mockClear();
  visit
    .mockImplementationOnce(async (host) => scanResult(host, true))
    .mockImplementationOnce(async (host) => scanResult(host, false));
  await runNight(start + DAY_MS);
  expect(visit.mock.calls.map(([host]) => host)).toEqual(["retry.dev", "retry.dev"]);
  expect(
    sql.prepare("SELECT MAX(overall) AS score FROM scans WHERE domain = 'retry.dev'").get()?.score,
  ).toBe(95);
  visit.mockClear();
  await runNight(start + 2 * DAY_MS);
  expect(visit.mock.calls.map(([host]) => host)).toEqual(["retry.dev", "retry.dev"]);
  visit.mockClear();
  await runNight(start + 3 * DAY_MS);
  expect(visit.mock.calls.map(([host]) => host)).toEqual(["retry.dev", "retry.dev"]);
  visit.mockClear();
  await runNight(start + 4 * DAY_MS);
  expect(visit.mock.calls).toEqual([]);
});
