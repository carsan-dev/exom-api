/** Public path of the media fallback, including the global prefix. */
export const MEDIA_FALLBACK_PATH = '/api/v1/media/r2';

function normalizePath(pathname: string): string {
  // Express routing is case-insensitive and tolerates a trailing slash.
  return pathname.toLowerCase().replace(/\/+$/, '');
}

/** True when a raw request URL targets the media fallback route. */
export function isMediaFallbackRequest(url: string): boolean {
  const end = url.search(/[?#]/);
  return (
    normalizePath(end === -1 ? url : url.slice(0, end)) === MEDIA_FALLBACK_PATH
  );
}

/**
 * Error bodies echo the request path. For the media fallback the query holds a
 * presigned URL, which is a credential (MF-D7), so only the path is echoed.
 */
export function publicRequestPath(url: string): string {
  if (!isMediaFallbackRequest(url)) return url;
  const end = url.search(/[?#]/);
  return end === -1 ? url : url.slice(0, end);
}

/**
 * The `src` of a fallback URL. `undefined` when the URL is not a fallback URL,
 * `null` when it is one but is not exactly `?src=<one value>`.
 */
export function mediaFallbackSource(url: URL): string | null | undefined {
  if (normalizePath(url.pathname) !== MEDIA_FALLBACK_PATH) return undefined;
  const names = [...url.searchParams.keys()];
  if (names.length !== 1 || names[0] !== 'src') return null;
  return url.searchParams.get('src') || null;
}
