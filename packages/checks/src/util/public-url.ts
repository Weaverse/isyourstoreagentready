// Reserved names (RFC 2606 and RFC 6761), plus common internal suffixes.
const RESERVED_TLDS = new Set(["example", "invalid", "localhost", "test", "local", "internal", "home", "lan", "onion"]);
const RESERVED_DOMAINS = new Set(["example.com", "example.net", "example.org"]);
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

/** Validate the URL and hostname syntax. DNS resolution and egress filtering are up to the runtime. */
export function parsePublicHttpUrl(raw: string, base?: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    return null;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.port) {
    return null;
  }

  const host = url.hostname.replace(/\.$/, "");
  if (host.length > 253) return null;
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every((label) => LABEL_RE.test(label))) return null;
  const tld = labels[labels.length - 1]!;
  if (!TLD_RE.test(tld) || RESERVED_TLDS.has(tld)) return null;
  if (RESERVED_DOMAINS.has(labels.slice(-2).join("."))) return null;
  return url;
}
