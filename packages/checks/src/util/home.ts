import { defaultTreeAdapter, html, parse, type DefaultTreeAdapterTypes } from "parse5";
import type { CheckContext } from "../types.js";
import { fetchText, type Fetched } from "./http.js";
import { resolveHref } from "./links.js";

/** The store's homepage. `runAll` shares it, so every check reads one response. */
export function fetchHome(ctx: Pick<CheckContext, "origin" | "fetch">): Promise<Fetched> {
  return fetchText(ctx, ctx.origin);
}

export interface LinkValue {
  href: string;
  params: Record<string, string>;
}

/** Parse an HTTP Link header (RFC 8288). Multiple headers arrive comma-joined. */
export function parseLinkHeader(value: string | null): LinkValue[] {
  if (!value) return [];
  const out: LinkValue[] = [];
  for (const part of value.split(/,(?=\s*<)/)) {
    const m = part.match(/^\s*<([^>]*)>([\s\S]*)$/);
    if (!m) continue;
    const params: Record<string, string> = {};
    for (const param of (m[2] ?? "").split(";")) {
      const kv = param.match(/^\s*([^=\s]+)\s*(?:=\s*(?:"([^"]*)"|([^\s;]*)))?/);
      if (kv?.[1]) params[kv[1].toLowerCase()] = kv[2] ?? kv[3] ?? "";
    }
    out.push({ href: m[1] ?? "", params });
  }
  return out;
}

export interface UcpLink {
  source: "header" | "tag";
  href: string;
  version?: string;
}

/**
 * Where the homepage advertises its UCP profile with rel="ucp": the Link
 * header (Shopify themes, Hydrogen 2026.10.4+) or a <link> tag.
 */
export function ucpLinkOf(home: Fetched): UcpLink | null {
  const header = parseLinkHeader(home.headers.get("link")).find((l) =>
    (l.params.rel ?? "").toLowerCase().split(/\s+/).includes("ucp"),
  );
  if (header) {
    return { source: "header", href: resolveHref(header.href, home.finalUrl), version: header.params.version };
  }
  return htmlUcpLink(home.body, home.finalUrl);
}

function htmlUcpLink(body: string, responseUrl: string): UcpLink | null {
  if (!/<link[\s/>]/i.test(body)) return null;

  // The parser decodes character references and ignores apparent tags in comments and scripts.
  const pending: DefaultTreeAdapterTypes.ChildNode[] = parse(body).childNodes.reverse();
  let baseHref: string | undefined;
  let linkHref: string | undefined;
  while (pending.length) {
    const node = pending.pop()!;
    if (!defaultTreeAdapter.isElementNode(node)) continue;
    if (node.namespaceURI === html.NS.HTML) {
      if (baseHref === undefined && node.tagName === "base") {
        baseHref = node.attrs.find(({ name }) => name === "href")?.value;
      }
      if (linkHref === undefined && node.tagName === "link") {
        const rel = node.attrs.find(({ name }) => name === "rel")?.value;
        if (rel?.toLowerCase().split(/\s+/).includes("ucp")) {
          linkHref = node.attrs.find(({ name }) => name === "href")?.value;
        }
      }
    }
    if (baseHref !== undefined && linkHref !== undefined) break;
    for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i]!);
  }
  if (!linkHref) return null;

  let baseUrl = responseUrl;
  if (baseHref !== undefined) {
    try {
      const base = new URL(baseHref, responseUrl);
      if (base.protocol !== "data:" && base.protocol !== "javascript:") baseUrl = base.href;
    } catch {
      // The first base with an href could not be resolved; use the document's fallback base.
    }
  }
  return { source: "tag", href: resolveHref(linkHref, baseUrl) };
}

export type Stack = "liquid" | "hydrogen-oxygen" | "hydrogen" | "nextjs" | "other";

/** What serves the storefront, from response headers and page markers. */
export function detectStack(home: Fetched): Stack {
  const poweredBy = (home.headers.get("powered-by") ?? "").toLowerCase();
  const xPoweredBy = (home.headers.get("x-powered-by") ?? "").toLowerCase();
  if (poweredBy.includes("hydrogen") || poweredBy.includes("oxygen")) {
    return poweredBy.includes("oxygen") ? "hydrogen-oxygen" : "hydrogen";
  }
  if (xPoweredBy.includes("next.js") || home.body.includes("/_next/static/")) return "nextjs";
  if (/__reactRouterContext|__remixContext/.test(home.body) && /shopifyScripts/i.test(home.body)) {
    return "hydrogen";
  }
  if (poweredBy.includes("shopify") || home.body.includes("Shopify.theme")) return "liquid";
  return "other";
}

/** Whether a page renders Hydrogen's ShopifyScripts (React Router or Next.js data). */
export function rendersShopifyScripts(home: Fetched): boolean {
  return /shopifyScripts/i.test(home.body);
}

export const STACK_LABELS: Record<Stack, string> = {
  liquid: "a Shopify theme",
  "hydrogen-oxygen": "Hydrogen on Oxygen",
  hydrogen: "Hydrogen",
  nextjs: "Next.js",
  other: "a custom storefront",
};
