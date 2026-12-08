import type { CheckContext } from "../types.js";
import { blockOf, fetchText, unscoredResult, type Block } from "./http.js";
import { discoverSitemaps, namesProducts, sitemapLocations } from "./sitemap.js";

const PRODUCT_PATH = /\/products?\/[^/]+/i;
const GIFT_CARD = /\/[^/]*gift-?card/i;
const MAX_PRODUCTS = 3;

export type PdpSample =
  | { kind: "ok"; url: string; html: string }
  | { kind: "blocked"; block: Block }
  | { kind: "missing"; detail: string };

export function noProductSample(detail: string) {
  return unscoredResult(
    "no-sample",
    `Couldn't check: ${detail}. This check is left out of the score.`,
    "Check that your sitemap lists working product URLs. Serve the sitemap at /sitemap.xml or list its URL in robots.txt.",
  );
}

async function readProduct(ctx: Pick<CheckContext, "fetch">, url: string): Promise<PdpSample> {
  const page = await fetchText(ctx, url);
  const block = blockOf(page);
  if (block) return { kind: "blocked", block };
  return page.status === 200
    ? { kind: "ok", url, html: page.body }
    : { kind: "missing", detail: `the product page ${url} answered HTTP ${page.status}` };
}

/** All consumers share these GETs through the scan's fetch cache. */
export async function samplePdp(ctx: Pick<CheckContext, "origin" | "fetch">): Promise<PdpSample> {
  const search = discoverSitemaps(ctx);
  const tried = new Set<string>();
  let lastMiss: Extract<PdpSample, { kind: "missing" }> | undefined;
  let giftCard: string | undefined;
  let homepage: string | undefined;
  while (true) {
    const item = (await search.next()).value;
    if (item.kind === "blocked") return item;
    if (item.kind !== "sitemap") {
      // Some product sitemaps also list the shop homepage. Like a gift card,
      // keep it eligible but never prefer it to a regular product.
      const fallback = giftCard ?? homepage;
      if (!lastMiss && fallback) return readProduct(ctx, fallback);
      return lastMiss ?? { kind: "missing", detail: item.detail };
    }
    if (item.index) continue;
    const named =
      namesProducts(new URL(item.file.url)) || namesProducts(new URL(item.file.finalUrl));
    for (const url of sitemapLocations(item.file.body)) {
      if (!named && !PRODUCT_PATH.test(url.pathname)) continue;
      if (url.pathname === "/" && !url.search) {
        homepage ??= url.href;
        continue;
      }
      if (GIFT_CARD.test(url.pathname)) {
        giftCard ??= url.href;
        continue;
      }
      if (tried.has(url.href)) continue;
      tried.add(url.href);
      const sample = await readProduct(ctx, url.href);
      if (sample.kind !== "missing" || tried.size === MAX_PRODUCTS) return sample;
      lastMiss = sample;
    }
  }
}
