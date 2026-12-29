import { describe, expect, it, vi } from "vitest";
import { headlessWiringCheck } from "../src/headless-wiring.js";
import { runCheck } from "../src/index.js";
import type { Check } from "../src/types.js";
import { ucpProfileCheck } from "../src/ucp-profile.js";
import { ctxFor, fixture, type RouteMap } from "./helpers/mock-fetch.js";

const ORIGIN = "https://store.dev";
const CANONICAL = `${ORIGIN}/.well-known/ucp`;
const PROFILE = {
  body: fixture("ucp-profile", "profile-shopify-2026-08-25.json"),
  headers: { "content-type": "application/json" },
};
const CATALOG: RouteMap = {
  "/sitemap.xml": fixture("cart-permalink", "sitemap.xml"),
  "/products/wool-runner": fixture("cart-permalink", "pdp-liquid-product-group.html"),
  "/products/wool-runner.js": fixture("cart-permalink", "products-wool-runner.js.json"),
  "/buy/30674260066384:1": { body: "Not found", status: 404 },
};
const NON_PROFILE_URLS = new Set([ORIGIN, ...Object.keys(CATALOG).map((path) => `${ORIGIN}${path}`)]);
const redirect = (location: string) => ({ body: "", status: 302, headers: { location } });

async function checkWithLink(check: Check, href: string, routes: RouteMap = {}) {
  const ctx = ctxFor({
    ...CATALOG,
    "/": { body: "<html></html>", headers: { link: `<${href}>; rel="ucp"` } },
    [CANONICAL]: PROFILE,
    ...routes,
  }, ORIGIN);
  const fetch = vi.fn(ctx.fetch);
  const result = await runCheck(check, { ...ctx, fetch });
  const profileCalls = fetch.mock.calls
    .map(([input, init]) => [String(input), init?.redirect] as const)
    .filter(([url]) => !NON_PROFILE_URLS.has(url));
  return { result, profileCalls };
}

describe.each([
  { check: ucpProfileCheck, validScore: 100, brokenScore: 85 },
  { check: headlessWiringCheck, validScore: 70, brokenScore: 50 },
])("$check.id UCP profile URL policy", ({ check, validScore, brokenScore }) => {
  it.each([
    "ftp://profiles.store.dev/profile",
    "https://merchant:secret@profiles.store.dev/profile",
    "https://profiles.store.dev:8443/profile",
    "https://192.0.2.10/profile",
    "https://[2001:db8::10]/profile",
    "https://inventory.internal/profile",
    "https://profile.example.net/profile",
  ])("rejects %s before requesting it", async (href) => {
    const { result, profileCalls } = await checkWithLink(check, href, { [href]: PROFILE });
    expect(result.score).toBe(brokenScore);
    expect(result.fixHint).toContain("/.well-known/ucp");
    expect(profileCalls).toEqual([[CANONICAL, "manual"]]);
  });

  it("follows a public cross-origin redirect, then resolves a relative Location on that origin", async () => {
    const { result, profileCalls } = await checkWithLink(check, "/discovery", {
      "/discovery": redirect("https://profiles.store.dev/versions/start"),
      "https://profiles.store.dev/versions/start": redirect("../profile"),
      "https://profiles.store.dev/profile": PROFILE,
    });
    expect(result.score).toBe(validScore);
    expect(profileCalls).toEqual([
      [CANONICAL, "manual"],
      [`${ORIGIN}/discovery`, "manual"],
      ["https://profiles.store.dev/versions/start", "manual"],
      ["https://profiles.store.dev/profile", "manual"],
    ]);
  });

  it("rejects a forbidden target at a later hop without requesting it", async () => {
    const forbidden = "https://inventory.internal/profile";
    const { result, profileCalls } = await checkWithLink(check, "/discovery", {
      "/discovery": redirect("/next"),
      "/next": redirect(forbidden),
      [forbidden]: PROFILE,
    });
    expect(result.score).toBe(brokenScore);
    expect(result.fixHint).toContain("/.well-known/ucp");
    expect(profileCalls).toEqual([
      [CANONICAL, "manual"],
      [`${ORIGIN}/discovery`, "manual"],
      [`${ORIGIN}/next`, "manual"],
    ]);
  });

  it.each([
    { name: "loop", next: redirect("/discovery#again"), paths: ["/discovery", "/next"] },
    { name: "missing Location", next: { body: "", status: 302 }, paths: ["/discovery", "/next"] },
    { name: "hop limit", next: redirect("/third"), paths: ["/discovery", "/next", "/third"] },
  ])("treats a redirect $name as broken discovery", async ({ next, paths }) => {
    const { result, profileCalls } = await checkWithLink(check, "/discovery", {
      "/discovery": redirect("/next"),
      "/next": next,
      "/third": redirect("/fourth"),
      "/fourth": PROFILE,
    });
    expect(result.score).toBe(brokenScore);
    expect(result.fixHint).toContain("/.well-known/ucp");
    expect(profileCalls).toEqual([[CANONICAL, "manual"], ...paths.map((path) => [`${ORIGIN}${path}`, "manual"])]);
  });

  it("reuses the canonical request and its validated redirect for discovery", async () => {
    const { result, profileCalls } = await checkWithLink(check, "/.well-known/ucp", {
      [CANONICAL]: redirect("/current-profile"),
      "/current-profile": PROFILE,
    });
    expect(result.score).toBe(validScore);
    expect(profileCalls).toEqual([[CANONICAL, "manual"], [`${ORIGIN}/current-profile`, "manual"]]);
  });

  it("does not follow a forbidden redirect from the canonical URL", async () => {
    const forbidden = "https://profiles.store.dev:8443/profile";
    const { result, profileCalls } = await checkWithLink(check, "/.well-known/ucp", {
      [CANONICAL]: redirect(forbidden),
      [forbidden]: PROFILE,
    });
    expect(result.score).toBe(0);
    expect(result.unscored).toBeUndefined();
    expect(result.fixHint).toContain("/.well-known/ucp");
    expect(profileCalls).toEqual([[CANONICAL, "manual"]]);
  });
});
