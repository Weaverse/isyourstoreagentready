import { describe, expect, it } from "vitest";
import { allChecks, runAll } from "../src/index.js";
import { ctxFor, fixture } from "./helpers/mock-fetch.js";

const origin = "https://store.dev";

describe("runAll", () => {
  it("shares the sitemap declared in robots.txt with the product checks when /sitemap.xml is missing", async () => {
    const calls: string[] = [];
    const results = await runAll(
      ctxFor(
        {
          "/": "<html><head><title>Store</title></head><body></body></html>",
          // Trimmed live shape: a 404 HTML page at the default path and seven declared sitemaps.
          "/robots.txt": fixture("robots-txt", "declared-sitemaps.txt").replaceAll("https://example.com", origin),
          "/sitemap.xml": { status: 404, body: "<!DOCTYPE html><html lang=\"en\"><title>Store</title></html>" },
          "/products-sitemap.xml": fixture("product-jsonld", "sitemap-declared.xml").replaceAll("https://example.com", origin),
          "/products/wool-runner": fixture("cart-permalink", "pdp-hydrogen.html"),
          "/cart/50283605098803:1": { body: "", status: 302, headers: { location: "/checkouts/cn/x" } },
        },
        origin,
        calls,
      ),
    );
    expect(results).toHaveLength(allChecks.length);
    const sitemap = results.find((r) => r.id === "sitemap-xml");
    expect(sitemap).toMatchObject({ passed: true, score: 100 });
    expect(sitemap?.detail).toMatch(/\/sitemap\.xml.*404.*robots\.txt/i);
    expect(results.find((r) => r.id === "product-jsonld")?.evidence).toMatchObject({
      sampledPdp: "https://store.dev/products/wool-runner",
    });
    const repeated = calls.filter((c, i) => calls.indexOf(c) !== i);
    expect(repeated).toEqual([]);
    expect(calls.filter((c) => c === "https://store.dev/products/wool-runner")).toHaveLength(1);
  });

  it("counts a password on the Shopify store behind a headless storefront once, in Catalog eligibility", async () => {
    const shop = "https://checkout.store.dev"; // the profile's /buy endpoint
    const mcp = "https://example-hydrogen.myshopify.com"; // the profile's MCP endpoint
    const html = (body: string, headers: Record<string, string> = {}) => ({
      body,
      headers: { "content-type": "text/html", ...headers },
    });
    const results = await runAll(
      ctxFor(
        {
          "/": html("<html></html>", { "x-powered-by": "Next.js" }),
          "/.well-known/ucp": {
            body: fixture("ucp-profile", "profile-hydrogen.json"),
            headers: { "content-type": "application/json" },
          },
          "/sitemap.xml": fixture("cart-permalink", "sitemap.xml"),
          "/products/wool-runner": fixture("cart-permalink", "pdp-liquid-product-group.html"),
          "/products/wool-runner.js": fixture("cart-permalink", "products-wool-runner.js.json"),
          "/policies/terms-of-service": html(fixture("catalog-eligibility", "policy-shopify-theme.html")),
          "/policies/privacy-policy": html(fixture("catalog-eligibility", "policy-hydrogen-theme.html")),
          "/policies/refund-policy": html(fixture("catalog-eligibility", "policy-hydrogen.html")),
          // A password-protected Shopify store: every page redirects to /password,
          // and /buy links go to its homepage.
          [`${shop}/`]: { body: "", status: 302, headers: { location: `${shop}/password` } },
          [`${shop}/buy/30674260066384:1`]: { body: "", status: 303, headers: { location: `${shop}/` } },
          [`${mcp}/api/ucp/mcp/server-card`]: { body: "", status: 302, headers: { location: `${mcp}/password` } },
        },
        origin,
      ),
    );
    const byId = new Map(results.map((r) => [r.id, r]));
    expect(byId.get("catalog-eligibility")).toMatchObject({ passed: false, score: 0, evidence: { passwordAt: [shop] } });
    expect(byId.get("catalog-eligibility")?.unscored).toBeUndefined();
    expect(byId.get("cart-permalink")?.unscored).toBe("password");
    expect(byId.get("mcp-card")?.unscored).toBe("password");
    expect(byId.get("headless-wiring")).toMatchObject({ evidence: { permalink: { outcome: "password" } } });
    expect(byId.get("headless-wiring")?.unscored).toBeUndefined();
  });

  it("keeps counting a password that Catalog eligibility doesn't see, so it never costs nothing", async () => {
    // The profile's /buy endpoint is the storefront itself and forwards to a
    // password-protected Shopify store, which Catalog eligibility doesn't check.
    const shop = "https://shop.store.dev";
    const html = (body: string, headers: Record<string, string> = {}) => ({
      body,
      headers: { "content-type": "text/html", ...headers },
    });
    const results = await runAll(
      ctxFor(
        {
          "/": html("<html></html>", { "x-powered-by": "Next.js" }),
          "/.well-known/ucp": {
            body: fixture("ucp-profile", "profile-shopify-2026-08-25.json"),
            headers: { "content-type": "application/json" },
          },
          "/sitemap.xml": fixture("cart-permalink", "sitemap.xml"),
          "/products/wool-runner": fixture("cart-permalink", "pdp-liquid-product-group.html"),
          "/products/wool-runner.js": fixture("cart-permalink", "products-wool-runner.js.json"),
          "/policies/terms-of-service": html(fixture("catalog-eligibility", "policy-shopify-theme.html")),
          "/policies/privacy-policy": html(fixture("catalog-eligibility", "policy-hydrogen-theme.html")),
          "/policies/refund-policy": html(fixture("catalog-eligibility", "policy-hydrogen.html")),
          "/buy/30674260066384:1": { body: "", status: 303, headers: { location: `${shop}/buy/30674260066384:1` } },
          [`${shop}/buy/30674260066384:1`]: { body: "", status: 303, headers: { location: `${shop}/` } },
          [`${shop}/`]: { body: "", status: 302, headers: { location: `${shop}/password` } },
          "/cart/30674260066384:1": { body: "", status: 302, headers: { location: `${shop}/password` } },
        },
        origin,
      ),
    );
    const byId = new Map(results.map((r) => [r.id, r]));
    expect(byId.get("catalog-eligibility")).toMatchObject({ passed: true, score: 100 });
    expect(byId.get("cart-permalink")).toMatchObject({ passed: false, score: 0 });
    expect(byId.get("cart-permalink")?.unscored).toBeUndefined();
    expect(byId.get("headless-wiring")).toMatchObject({ passed: false, score: 50 });
  });

  it("never reports 'not found' for a store that rate-limits every request", async () => {
    const results = await runAll(
      { url: `${origin}/`, origin, fetch: (async () => new Response("", { status: 429 })) as typeof fetch },
      { sleep: async () => undefined },
    );
    for (const r of results) {
      expect(r.unscored, r.id).toBe("rate-limited");
      expect(r.detail, r.id).not.toMatch(/not found/i);
    }
  });
});
