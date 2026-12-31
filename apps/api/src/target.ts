import { parsePublicHttpUrl } from "@agent-ready/checks";

/**
 * The public hostname a scan target refers to, or null when the input is not
 * a plausible store domain (junk such as `allbirds.com&quot`, IP addresses,
 * single labels, ports, credentials or reserved names). Accepts a bare domain
 * or a URL; only the hostname is kept.
 */
export function parseStoreHost(raw: string | null | undefined): string | null {
  const input = (raw ?? "").trim().toLowerCase();
  if (!input || input.length > 300) return null;
  const url = parsePublicHttpUrl(/^https?:\/\//.test(input) ? input : `https://${input}`);
  return url?.hostname.replace(/\.$/, "") ?? null;
}
