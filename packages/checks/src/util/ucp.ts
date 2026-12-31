import type { CheckContext } from "../types.js";
import { ucpLinkOf, type UcpLink } from "./home.js";
import { blockOf, fetchText, httpStatusText, MAX_REDIRECT_REQUESTS, type Block, type Fetched } from "./http.js";
import { parsePublicHttpUrl } from "./public-url.js";

/**
 * UCP business profile, version 2026-08-25
 * (https://ucp.dev/latest/specification/overview/): a top-level `ucp`
 * object whose `version`, `services` and `payment_handlers` are required
 * (registries present even when empty) and `capabilities` is optional.
 */
export const UCP_WELL_KNOWN = "/.well-known/ucp";
export const UCP_CURRENT_VERSION = "2026-08-25";
/** Released UCP versions (https://github.com/Universal-Commerce-Protocol/ucp/releases). */
export const UCP_KNOWN_VERSIONS = new Set(["2026-08-25", "2026-04-08", "2026-01-23", "2026-01-11"]);
export const UCP_PERMALINK_CAPABILITY = "dev.ucp.shopping.permalink";
const MAX_PROFILE_BYTES = 200_000;

export interface UcpService {
  name: string;
  transport?: string;
  endpoint?: string;
}

export interface UcpProfile {
  url: string;
  /** Required members that are missing or of the wrong type. */
  missing: string[];
  version?: string;
  services: UcpService[];
  capabilities: string[];
  paymentHandlers: number;
  signingKeys: boolean;
  /** `config.endpoint` of dev.ucp.shopping.permalink, if advertised. */
  permalinkEndpoint?: string;
}

export type UcpLoad =
  | { kind: "ok"; profile: UcpProfile }
  | { kind: "blocked"; block: Block }
  | { kind: "missing"; url: string; status: number; detail: string };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

function isRegistry(value: Json): boolean {
  return (value !== null && typeof value === "object") || Array.isArray(value);
}

function entries(registry: Json): Array<[string, Json[]]> {
  if (!registry || typeof registry !== "object" || Array.isArray(registry)) return [];
  return Object.entries(registry).map(([name, list]) => [name, Array.isArray(list) ? list : [list]]);
}

export function readUcpProfile(url: string, json: Json): UcpProfile {
  const ucp = json?.ucp;
  const missing: string[] = [];
  if (!ucp || typeof ucp !== "object") missing.push("ucp");
  if (typeof ucp?.version !== "string") missing.push("ucp.version");
  if (!isRegistry(ucp?.services)) missing.push("ucp.services");
  if (!isRegistry(ucp?.payment_handlers)) missing.push("ucp.payment_handlers");

  const services = entries(ucp?.services).flatMap(([name, list]) =>
    list.map((s) => ({
      name,
      transport: typeof s?.transport === "string" ? s.transport : undefined,
      endpoint: typeof s?.endpoint === "string" ? s.endpoint : undefined,
    })),
  );
  const capabilityEntries = entries(ucp?.capabilities);
  const permalink = capabilityEntries.find(([name]) => name === UCP_PERMALINK_CAPABILITY)?.[1];
  const permalinkEndpoint = permalink?.map((c) => c?.config?.endpoint).find((e) => typeof e === "string");

  return {
    url,
    missing,
    version: typeof ucp?.version === "string" ? ucp.version : undefined,
    services,
    capabilities: capabilityEntries.map(([name]) => name),
    paymentHandlers: entries(ucp?.payment_handlers).length,
    signingKeys: Array.isArray(json?.keys) && json.keys.length > 0,
    permalinkEndpoint,
  };
}

/** Fetch and read /.well-known/ucp on the store's own domain. */
export async function loadUcp(ctx: Pick<CheckContext, "origin" | "fetch">): Promise<UcpLoad> {
  const url = parsePublicHttpUrl(UCP_WELL_KNOWN, ctx.origin);
  if (!url) return { kind: "missing", url: UCP_WELL_KNOWN, status: 0, detail: "The profile URL is not a public HTTP or HTTPS URL" };
  return fetchUcp(ctx, url.href);
}

async function fetchUcp(ctx: Pick<CheckContext, "fetch">, url: string): Promise<UcpLoad> {
  let current = url;
  let seen: Set<string> | undefined;
  for (;;) {
    const res = await fetchText(ctx, current, { redirect: "manual" });
    const block = blockOf(res);
    if (block) return { kind: "blocked", block };
    if (res.status !== 301 && res.status !== 302 && res.status !== 303 && res.status !== 307 && res.status !== 308) {
      return readUcpResponse(url, res);
    }
    const location = res.headers.get("location");
    if (!location) {
      return { kind: "missing", url, status: res.status, detail: "A profile redirect has no Location header" };
    }
    const next = parsePublicHttpUrl(location, current);
    if (!next) {
      return { kind: "missing", url, status: res.status, detail: "A profile redirect points to a URL that isn't allowed" };
    }
    // Fragments don't change the HTTP request, so they don't make a distinct hop.
    next.hash = "";
    seen ??= new Set([url]);
    if (seen.has(next.href)) {
      return { kind: "missing", url, status: res.status, detail: "The profile redirects in a loop" };
    }
    if (seen.size >= MAX_REDIRECT_REQUESTS) {
      return { kind: "missing", url, status: res.status, detail: "The profile has too many redirects" };
    }
    current = next.href;
    seen.add(current);
  }
}

/** Keep the originally requested URL so the discovery check can reuse this result. */
function readUcpResponse(url: string, res: Fetched): UcpLoad {
  if (res.status < 200 || res.status >= 300) {
    return { kind: "missing", url, status: res.status, detail: `${url} answered ${httpStatusText(res)}` };
  }
  if (res.body.length > MAX_PROFILE_BYTES) {
    return { kind: "missing", url, status: res.status, detail: `${url} is larger than ${MAX_PROFILE_BYTES} bytes` };
  }
  try {
    return { kind: "ok", profile: readUcpProfile(url, JSON.parse(res.body)) };
  } catch {
    return { kind: "missing", url, status: res.status, detail: `${url} is not JSON` };
  }
}

interface UcpDiscovery {
  outcome: { kind: "valid" | "invalid" } | { kind: "blocked"; reason: Block["reason"] };
  link: (Omit<UcpLink, "href"> & { href?: string }) | null;
  detail: string;
}

/** Verify the homepage's link without re-requesting the canonical profile. */
export async function checkUcpDiscovery(
  ctx: Pick<CheckContext, "fetch">,
  home: Fetched,
  canonical: Exclude<UcpLoad, { kind: "blocked" }>,
): Promise<UcpDiscovery> {
  const link = ucpLinkOf(home);
  if (!link) return { outcome: { kind: "invalid" }, link, detail: 'no rel="ucp" link' };

  const source = link.source === "header" ? "the Link header" : "a <link> tag";
  const advertised = `rel="ucp" in ${source}`;
  const url = parsePublicHttpUrl(link.href);
  if (!url) {
    return {
      outcome: { kind: "invalid" },
      link: { source: link.source, version: link.version },
      detail: `${advertised} has a target URL that isn't allowed`,
    };
  }

  // A fragment doesn't change the HTTP request; the origin, path and query do.
  url.hash = "";
  const canonicalUrl = canonical.kind === "ok" ? canonical.profile.url : canonical.url;
  const target = url.href === canonicalUrl ? canonical : await fetchUcp(ctx, url.href);
  if (target.kind === "blocked") {
    return { outcome: { kind: "blocked", reason: target.block.reason }, link, detail: `${advertised} couldn't be checked` };
  }
  if (target.kind === "ok" && target.profile.missing.length === 0) {
    return { outcome: { kind: "valid" }, link, detail: `${advertised} points to a valid UCP profile` };
  }
  return { outcome: { kind: "invalid" }, link, detail: `${advertised} doesn't lead to a valid UCP profile` };
}

/** MCP endpoints advertised by the profile's services. */
export function mcpEndpoints(profile: UcpProfile): string[] {
  return [...new Set(profile.services.filter((s) => s.transport === "mcp" && s.endpoint).map((s) => s.endpoint!))];
}
