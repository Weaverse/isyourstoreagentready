import type { CheckContext } from "../types.js";
import { blockOf, fetchText, looksLikeHtml, type Block, type Fetched } from "./http.js";
import { parseRobots } from "./robots.js";

// One budget for the default file, robots.txt declarations and nested indexes.
const MAX_SITEMAPS = 8;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Absolute web links with DNS names, not IP literals, credentials or local service names. */
function webLocation(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.port) return null;
    if (
      !/\.[a-z][a-z0-9-]+\.?$/i.test(url.hostname) ||
      /\.(?:localhost|internal|local|lan|home|onion)\.?$/i.test(url.hostname)
    )
      return null;
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

function prologClose(text: string, at: number): string {
  if (text.startsWith("<?", at)) return "?>";
  return text.startsWith("<!--", at) ? "-->" : "";
}

/** Skip the declaration, including an internal subset, without loading or interpreting its DTD. */
function afterDoctype(text: string): number {
  let inSubset = false;
  for (let i = "<!DOCTYPE".length; i < text.length; i++) {
    const c = text[i];
    if (c === "[") inSubset = true;
    else if (c === "]") inSubset = false;
    else if (c === ">" && !inSubset) return i + 1;
    else {
      const close = c === '"' || c === "'" ? c : prologClose(text, i);
      if (!close) continue;
      const end = text.indexOf(close, i + 1);
      if (end === -1) return -1;
      i = end + close.length - 1;
    }
  }
  return -1;
}

function sitemapRoot(body: string) {
  let text = body.trimStart();
  while (true) {
    const close = prologClose(text, 0);
    let end: number;
    if (close) {
      const at = text.indexOf(close);
      if (at < 0) return undefined;
      end = at + close.length;
    } else if (/^<!DOCTYPE\s/.test(text)) {
      end = afterDoctype(text);
    } else break;
    if (end < 0) return undefined;
    text = text.slice(end).trimStart();
  }
  const tag = /^<(urlset|sitemapindex)(?=[\s/>])/i.exec(text)?.[1];
  return tag ? { xml: text, index: tag.toLowerCase() === "sitemapindex" } : undefined;
}

/** Only <loc>, not image:loc or alternate-language links. */
export function* sitemapLocations(xml: string) {
  for (const match of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
    const url = webLocation(
      match[1]!.replace(/&(amp|lt|gt|quot|apos);/g, (_, key: string) => ENTITIES[key]!),
    );
    if (url) yield url;
  }
}

export function namesProducts(url: URL): boolean {
  return /product/i.test(url.pathname + url.search);
}

type Sitemap = { kind: "sitemap"; file: Fetched; index: boolean; xml: string; root: Fetched };
type Stop =
  | { kind: "blocked"; block: Block }
  | { kind: "missing"; root: Fetched; detail: string }
  | { kind: "limit"; detail: string };

/**
 * The sitemap check needs just the first valid document. Product sampling can
 * keep reading this same search, preferring product indexes and otherwise
 * visiting children and robots.txt declarations in document order.
 */
export async function* discoverSitemaps(
  ctx: Pick<CheckContext, "origin" | "fetch">,
): AsyncGenerator<Sitemap, Stop> {
  const root = await fetchText(ctx, new URL("/sitemap.xml", ctx.origin).href);
  const seen = new Set<string>();
  let pending = [root.url];
  let detail = "the sitemaps checked list no product URLs";
  while (pending.length) {
    const url = pending.pop()!;
    if (seen.has(url)) continue;
    if (seen.size === MAX_SITEMAPS)
      return { kind: "limit", detail: `the search stopped after ${MAX_SITEMAPS} sitemap files` };
    seen.add(url);

    const file = url === root.url ? root : await fetchText(ctx, url);
    const block = blockOf(file);
    if (block) return { kind: "blocked", block };
    const document = file.status === 200 && sitemapRoot(file.body);
    if (document) {
      yield { kind: "sitemap", file, root, ...document };
      detail = "the sitemaps checked list no product URLs";
      if (document.index) {
        const products: string[] = [];
        const others: string[] = [];
        for (const child of sitemapLocations(document.xml))
          (namesProducts(child) ? products : others).push(child.href);
        pending = pending.concat(others.reverse(), products.reverse());
      }
    } else {
      const where = file === root ? "/sitemap.xml" : url;
      detail =
        file.status === 200
          ? `${where} did not return an XML sitemap`
          : `${where} answered HTTP ${file.status}`;
      if (file !== root) continue;
      const robots = await fetchText(ctx, new URL("/robots.txt", ctx.origin).href);
      const robotsBlock = blockOf(robots);
      if (robotsBlock) return { kind: "blocked", block: robotsBlock };
      if (robots.status === 200 && !looksLikeHtml(robots.body)) {
        for (const raw of parseRobots(robots.body).sitemaps.reverse()) {
          const declared = webLocation(raw);
          if (declared) pending.push(declared.href);
        }
      }
    }
  }
  return { kind: "missing", root, detail };
}
