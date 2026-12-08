import { describe, expect, it } from "vitest";
import { productJsonLdCheck } from "../src/product-jsonld.js";
import { productVariantsCheck } from "../src/product-variants.js";
import { ogTwitterCheck } from "../src/og-twitter.js";
import { sitemapCheck } from "../src/sitemap.js";
import { runCheck } from "../src/index.js";
import { ctxFor, fixture } from "./helpers/mock-fetch.js";

const sitemap = () => fixture("product-jsonld", "sitemap.xml");

describe("product-jsonld check", () => {
  it("accepts sitemap doctypes and scores 90 for the four required fields plus a SKU", async () => {
    // Synthetic prologs on the captured index and product sitemap.
    const ctx = ctxFor({
      "/sitemap.xml": fixture("product-jsonld", "sitemap-index.xml").replace("?>", "?>\n<!DOCTYPE sitemapindex>"),
      "/sitemap_products_1.xml": sitemap().replace("?>", "?>\n<!DOCTYPE urlset [<!ELEMENT urlset (url*)>]>"),
      "/": "<html><title>Store</title></html>",
      "/products/blue-shirt": fixture("product-jsonld", "pdp-pass.html"),
    });
    expect((await runCheck(sitemapCheck, ctx)).score).toBe(100);
    const r = await runCheck(productJsonLdCheck, ctx);
    expect(r.passed).toBe(true);
    expect(r.score).toBe(90);
    expect(r.evidence).toMatchObject({
      sampledPdp: "https://example.com/products/blue-shirt",
      extras: { brand: false, identifier: true, policies: false },
    });
    expect(r.fixHint).toMatch(/^Optional: add brand/);
  });

  it("scores partial when Product node is present but fields are missing", async () => {
    const r = await runCheck(
      productJsonLdCheck,
      ctxFor({
        "/sitemap.xml": sitemap(),
        "/products/blue-shirt": fixture("product-jsonld", "pdp-partial.html"),
      }),
    );
    expect(r.score).toBeGreaterThanOrEqual(60);
    expect(r.score).toBeLessThan(100);
  });

  it("scores 25 when JSON-LD exists but no Product node", async () => {
    const r = await runCheck(
      productJsonLdCheck,
      ctxFor({
        "/sitemap.xml": sitemap(),
        "/products/blue-shirt": fixture("product-jsonld", "pdp-no-product.html"),
      }),
    );
    expect(r.score).toBe(25);
    expect(r.passed).toBe(false);
  });

  it("scores 0 when no JSON-LD on the PDP", async () => {
    const r = await runCheck(
      productJsonLdCheck,
      ctxFor({
        "/sitemap.xml": sitemap(),
        "/products/blue-shirt": fixture("product-jsonld", "pdp-no-jsonld.html"),
      }),
    );
    expect(r.score).toBe(0);
  });

  it("fails the missing sitemap but leaves all three product checks unscored without a sample", async () => {
    const ctx = ctxFor({});
    const sitemapResult = await runCheck(sitemapCheck, ctx);
    expect(sitemapResult.passed).toBe(false);
    expect(sitemapResult.unscored).toBeUndefined();
    for (const check of [productJsonLdCheck, productVariantsCheck, ogTwitterCheck]) {
      const r = await runCheck(check, ctx);
      expect(r.unscored, check.id).toBe("no-sample");
      expect(r.detail).toMatch(/sitemap\.xml.*404/);
    }
  });

  it("does not judge a non-product page when the sitemap lists no product URLs", async () => {
    const r = await runCheck(
      productJsonLdCheck,
      ctxFor({
        "/sitemap.xml":
          '<urlset><url><loc>https://example.com/pages/contact</loc></url></urlset>',
        "/pages/contact": fixture("product-jsonld", "pdp-no-product.html"),
      }),
    );
    expect(r.unscored).toBe("no-sample");
    expect(r.detail).toMatch(/no product URLs/);
  });

  it("recognises Schema.org ProductGroup (used by Shopify for variant families)", async () => {
    const r = await runCheck(
      productJsonLdCheck,
      ctxFor({
        "/sitemap.xml": sitemap(),
        "/products/blue-shirt": fixture("product-jsonld", "pdp-product-group.html"),
      }),
    );
    expect(r.score).toBe(85);
    expect(r.passed).toBe(true);
  });

  it("reads offers through hasVariant and rewards brand, identifiers and policy markup", async () => {
    const r = await runCheck(
      productJsonLdCheck,
      ctxFor({
        "/sitemap.xml": sitemap(),
        "/products/blue-shirt": fixture("product-jsonld", "pdp-product-group-variants.html"),
      }),
    );
    expect(r.score).toBe(100);
    expect(r.evidence).toMatchObject({
      type: "ProductGroup",
      variants: 2,
      fields: { offers: true },
      extras: { brand: true, identifier: true, policies: true },
    });
  });

  it.each([
    {
      label: "a nested index after a non-product child",
      index: "sitemap-nested.xml",
      children: { "/sitemap_shopify.xml": fixture("product-jsonld", "sitemap-shopify.xml") },
      productMap: "/sitemap/products/1.xml",
      leaf: "sitemap-custom-products.xml",
      path: "/p/harvester",
    },
    {
      label: "a locale-specific product sitemap",
      index: "sitemap-locale.xml",
      children: {},
      productMap: "/sitemap/en-us/products.xml",
      leaf: "sitemap-locale-products.xml",
      path: "/en-us/p/notebook/prd-abc",
    },
  ])("samples a custom product URL in $label", async ({ index, children, productMap, leaf, path }) => {
    const r = await runCheck(productJsonLdCheck, ctxFor({
      "/sitemap.xml": fixture("product-jsonld", index),
      ...children,
      [productMap]: fixture("product-jsonld", leaf),
      [path]: fixture("product-jsonld", "pdp-pass.html"),
    }));
    expect(r).toMatchObject({ passed: true, evidence: { sampledPdp: `https://example.com${path}` } });
  });

  it("tries up to three distinct product pages after ordinary failures but stops on a block", async () => {
    // Synthetic edge: stale product URLs before one that still works.
    const routes = {
      "/sitemap.xml": sitemap().replace("</urlset>", [
        "<url><loc>https://example.com/products/boots</loc></url>",
        "<url><loc>https://example.com/products/coat</loc></url></urlset>",
      ].join("")),
      "/products/blue-shirt": { body: "gone", status: 404 },
      "/products/red-hat": { body: "unavailable", status: 500 },
      "/products/boots": fixture("product-jsonld", "pdp-pass.html"),
      "/products/coat": fixture("product-jsonld", "pdp-pass.html"),
    };
    const r = await runCheck(productJsonLdCheck, ctxFor(routes));
    expect(r).toMatchObject({ passed: true, evidence: { sampledPdp: "https://example.com/products/boots" } });
    const exhausted = await runCheck(productJsonLdCheck, ctxFor({
      ...routes, "/products/boots": { body: "gone", status: 410 },
    }));
    expect(exhausted.unscored).toBe("no-sample");
    expect(exhausted.detail).toMatch(/410/);
    const blocked = await runCheck(productJsonLdCheck, ctxFor({
      ...routes, "/products/blue-shirt": { body: "slow down", status: 429 },
    }));
    expect(blocked.unscored).toBe("rate-limited");
  });
});
