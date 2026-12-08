import type { Check } from "./types.js";
import { blockedResult, unscoredResult } from "./util/http.js";
import { discoverSitemaps } from "./util/sitemap.js";

export const sitemapCheck: Check = {
  id: "sitemap-xml",
  name: "Valid XML sitemap",
  category: "discoverability",
  severity: "important",
  async run(ctx) {
    const item = (await discoverSitemaps(ctx).next()).value;
    if (item.kind === "blocked") return blockedResult(item.block);
    if (item.kind === "limit") {
      return unscoredResult(
        "no-sample",
        `Couldn't check: ${item.detail} before finding a valid sitemap. This check is left out of the score.`,
      );
    }
    if (item.kind === "sitemap")
      return {
        passed: true,
        score: 100,
        detail:
          item.file.url !== item.root.url
            ? `No valid sitemap at /sitemap.xml (HTTP ${item.root.status}). Found ${item.file.url} in robots.txt.`
            : "Valid sitemap found.",
        evidence: { sizeBytes: item.file.body.length },
      };
    const res = item.root;
    return {
      passed: false,
      score: res.status === 200 ? 40 : 0,
      detail: `No valid sitemap at /sitemap.xml (HTTP ${res.status}) or at a URL listed in robots.txt.`,
      evidence: res.status === 200 ? { sizeBytes: res.body.length } : { status: res.status },
      fixHint:
        "Publish an XML sitemap at /sitemap.xml or list its URL on a Sitemap: line in robots.txt.",
    };
  },
};
