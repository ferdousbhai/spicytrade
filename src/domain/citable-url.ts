/**
 * Whether a parsed address is one a citation may name: https on its default port, no
 * credentials, and a host name rather than a literal address. A published source is never a
 * literal address, and that shape is what turns a reading tool into a probe of somewhere it was
 * never meant to reach; credentials in the authority are how a link names one host and reaches
 * another. The one acceptance rule for a cited page, whether it is keyed for a re-read, stored
 * as a citation, or rendered as a link from model text.
 */
export function isCitablePageUrl(url: URL): boolean {
  if (url.protocol !== 'https:' || url.username || url.password) return false
  if (url.port !== '' && url.port !== '443') return false
  return !/^\[|^\d{1,3}(\.\d{1,3}){3}$/.test(url.hostname)
}

/** `isCitablePageUrl` for a string that may not parse at all. */
export function isCitablePageAddress(value: string): boolean {
  try {
    return isCitablePageUrl(new URL(value))
  } catch {
    return false
  }
}

/** The host a reader is shown for a cited page, without a leading `www.`. */
export function sourceHost(url: string): string {
  return new URL(url).hostname.replace(/^www\./, '')
}
