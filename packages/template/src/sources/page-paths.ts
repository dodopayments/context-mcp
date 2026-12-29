/**
 * Page <-> file mapping for crawled websites
 *
 * Kept free of imports so both the sitemap fetcher and the markdown parser can
 * use it without an import cycle.
 */

// =============================================================================
// PAGE PATHS
// =============================================================================

/**
 * Local file for a page, mirroring its URL path so the markdown parser can map
 * it back: `/` -> `index.md`, `/docs/` -> `docs/index.md`, `/docs/a` ->
 * `docs/a.md`.
 */
export function pageUrlToFile(pageUrl: string): string {
  const pathname = new URL(pageUrl).pathname;
  const relative = pathname.replace(/^\/+/, '');
  if (relative === '' || relative.endsWith('/')) return `${relative}index.md`;
  return `${relative}.md`;
}

/** Reverse of pageUrlToFile: the URL path (without leading slash) for a file. */
export function fileToPagePath(file: string): string {
  const withoutExt = file.replace(/\\/g, '/').replace(/\.md$/i, '');
  if (withoutExt === 'index') return '';
  if (withoutExt.endsWith('/index')) return withoutExt.slice(0, -'index'.length);
  return withoutExt;
}
