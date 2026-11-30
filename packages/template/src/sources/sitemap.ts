/**
 * Sitemap Source Fetcher
 *
 * Indexes a live documentation website by following its sitemap.xml. Useful
 * for docs that only exist as rendered HTML (no public source repo).
 *
 * Each page is converted to Markdown with the HTML chunker's conversion logic
 * and saved under a path mirroring its URL, so the markdown parser can map the
 * file back to the page URL (see buildFileSourceUrl).
 */

import { writeFileSync, mkdirSync, rmSync, existsSync } from 'fs';
import * as path from 'path';
import { gunzipSync } from 'zlib';
import { SourceConfig } from '../config/schema.js';
import { FetchedSource } from './github.js';
import { fetchWithRetry, HttpError } from './http.js';
import { htmlToMarkdown } from '../parser/chunkers/html-chunker.js';
import { pageUrlToFile } from './page-paths.js';

// =============================================================================
// CONSTANTS
// =============================================================================

const TEMP_DIR = path.join(process.cwd(), '.temp-repos');

/** Product token matched against robots.txt `User-agent` lines. */
const ROBOTS_TOKEN = 'contextmcp';
const DEFAULT_USER_AGENT = 'ContextMCP (+https://github.com/dodopayments/context-mcp)';

/** Upper bound on sitemap files fetched while walking sitemap indexes. */
const MAX_SITEMAP_FILES = 100;

// =============================================================================
// SITEMAP PARSING
// =============================================================================

export interface ParsedSitemap {
  /** True for a <sitemapindex> (its locs are child sitemaps, not pages). */
  isIndex: boolean;
  locs: string[];
}

function decodeXmlText(text: string): string {
  return text
    .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

/** Extract the <loc> entries of a sitemap or sitemap index document. */
export function parseSitemapXml(xml: string): ParsedSitemap {
  const isIndex = /<(?:[\w-]+:)?sitemapindex[\s>]/i.test(xml);
  const locs: string[] = [];
  for (const match of xml.matchAll(/<(?:[\w-]+:)?loc>([\s\S]*?)<\/(?:[\w-]+:)?loc>/gi)) {
    const loc = decodeXmlText(match[1]);
    if (loc) locs.push(loc);
  }
  return { isIndex, locs };
}

// =============================================================================
// URL FILTERS
// =============================================================================

/**
 * Convert a URL path glob to a RegExp. `**` matches across `/`, `*` matches
 * within one path segment, `?` matches one character.
 */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        // "/**" at the end also matches the folder itself ("/docs/**" -> "/docs").
        if (glob[i - 1] === '/' && i + 2 === glob.length) {
          re = re.slice(0, -1) + '(?:/.*)?';
        } else {
          re += '.*';
        }
        i++;
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

/** Whether a URL path passes the include/exclude globs. */
export function matchesUrlFilters(
  pathname: string,
  include: string[] = [],
  exclude: string[] = []
): boolean {
  if (include.length > 0 && !include.some(g => globToRegExp(g).test(pathname))) return false;
  return !exclude.some(g => globToRegExp(g).test(pathname));
}

// =============================================================================
// ROBOTS.TXT
// =============================================================================

interface RobotsRule {
  allow: boolean;
  pattern: string;
}

export interface RobotsPolicy {
  rules: RobotsRule[];
  /** Crawl-delay for our group, in ms. */
  crawlDelayMs?: number;
  /** Sitemap URLs declared anywhere in the file. */
  sitemaps: string[];
}

interface RobotsGroup {
  agents: string[];
  rules: RobotsRule[];
  crawlDelayMs?: number;
}

/**
 * Parse robots.txt (RFC 9309) and select the group that applies to us: the
 * group naming our product token, otherwise the `*` group.
 */
export function parseRobotsTxt(text: string, token: string = ROBOTS_TOKEN): RobotsPolicy {
  const groups: RobotsGroup[] = [];
  const sitemaps: string[] = [];
  let current: RobotsGroup | null = null;
  let lastWasAgent = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    const sep = line.indexOf(':');
    if (sep === -1) continue;
    const key = line.slice(0, sep).trim().toLowerCase();
    const value = line.slice(sep + 1).trim();

    if (key === 'sitemap') {
      if (value) sitemaps.push(value);
      continue;
    }
    if (key === 'user-agent') {
      if (!lastWasAgent || !current) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;

    if (key === 'allow' || key === 'disallow') {
      // An empty Disallow means "allow everything" and adds no rule.
      if (value) current.rules.push({ allow: key === 'allow', pattern: value });
    } else if (key === 'crawl-delay') {
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds >= 0) current.crawlDelayMs = seconds * 1000;
    }
  }

  const ours = token.toLowerCase();
  const matching = groups.filter(g => g.agents.includes(ours));
  const selected = matching.length > 0 ? matching : groups.filter(g => g.agents.includes('*'));

  const delays = selected.map(g => g.crawlDelayMs).filter((d): d is number => d !== undefined);
  return {
    rules: selected.flatMap(g => g.rules),
    crawlDelayMs: delays.length > 0 ? Math.max(...delays) : undefined,
    sitemaps,
  };
}

function robotsPatternToRegExp(pattern: string): RegExp {
  const anchored = pattern.endsWith('$');
  const body = (anchored ? pattern.slice(0, -1) : pattern)
    .split('*')
    .map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${body}${anchored ? '$' : ''}`);
}

/**
 * Whether robots rules allow a path (path + query). The longest matching rule
 * wins, and Allow wins a tie.
 */
export function isAllowedByRobots(policy: RobotsPolicy, pathAndQuery: string): boolean {
  let best: RobotsRule | undefined;
  for (const rule of policy.rules) {
    if (!robotsPatternToRegExp(rule.pattern).test(pathAndQuery)) continue;
    if (
      !best ||
      rule.pattern.length > best.pattern.length ||
      (rule.pattern.length === best.pattern.length && rule.allow)
    ) {
      best = rule;
    }
  }
  return best ? best.allow : true;
}

// =============================================================================
// FETCH HELPERS
// =============================================================================

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Spaces out request start times across all workers so the site sees at most
 * one request per `delayMs`, whatever the concurrency.
 */
function createRateLimiter(delayMs: number): () => Promise<void> {
  let nextStart = 0;
  return async () => {
    const now = Date.now();
    const start = Math.max(now, nextStart);
    nextStart = start + delayMs;
    if (start > now) await sleep(start - now);
  };
}

async function readSitemapBody(response: Response): Promise<string> {
  const bytes = Buffer.from(await response.arrayBuffer());
  // .xml.gz sitemaps arrive still gzipped (Content-Encoding is only undone by fetch).
  const isGzip = bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  return (isGzip ? gunzipSync(bytes) : bytes).toString('utf-8');
}

async function fetchRobots(origin: string, init: RequestInit): Promise<RobotsPolicy> {
  try {
    const response = await fetchWithRetry(`${origin}/robots.txt`, { init, maxAttempts: 2 });
    return parseRobotsTxt(await response.text());
  } catch (err) {
    // A missing robots.txt (4xx) means no restrictions.
    if (err instanceof HttpError && err.status >= 400 && err.status < 500) {
      return { rules: [], sitemaps: [] };
    }
    throw new Error(
      `Could not read ${origin}/robots.txt: ${err instanceof Error ? err.message : err}`
    );
  }
}

function isSitemapUrl(url: URL): boolean {
  return /\.xml(?:\.gz)?$/i.test(url.pathname);
}

// =============================================================================
// SITEMAP FETCHER
// =============================================================================

export async function fetchSitemapSource(source: SourceConfig): Promise<FetchedSource> {
  if (!source.url) {
    throw new Error(`Sitemap source '${source.name}' requires 'url' field`);
  }

  const {
    include = [],
    exclude = [],
    maxPages = 500,
    concurrency = 2,
    delayMs = 500,
    respectRobotsTxt = true,
    userAgent = DEFAULT_USER_AGENT,
  } = source.crawl ?? {};

  const start = new URL(source.url);
  const origin = start.origin;
  const init: RequestInit = { headers: { 'User-Agent': userAgent } };

  const robots: RobotsPolicy = respectRobotsTxt
    ? await fetchRobots(origin, init)
    : { rules: [], sitemaps: [] };

  // Sitemap URL: the configured one, else robots.txt's, else /sitemap.xml.
  let sitemapQueue: string[];
  if (isSitemapUrl(start)) {
    sitemapQueue = [start.href];
  } else {
    const declared = robots.sitemaps.filter(s => {
      try {
        return new URL(s).origin === origin;
      } catch {
        return false;
      }
    });
    sitemapQueue = declared.length > 0 ? declared : [`${origin}/sitemap.xml`];
  }

  // Walk sitemaps (and sitemap indexes) until enough pages are found.
  const seenSitemaps = new Set<string>();
  const pages = new Set<string>();
  let offSite = 0;
  let filtered = 0;
  let blocked = 0;

  while (sitemapQueue.length > 0 && pages.size < maxPages) {
    const sitemapUrl = sitemapQueue.shift()!;
    if (seenSitemaps.has(sitemapUrl)) continue;
    if (seenSitemaps.size >= MAX_SITEMAP_FILES) {
      console.warn(`   ⚠️  Stopped after ${MAX_SITEMAP_FILES} sitemap files`);
      break;
    }
    seenSitemaps.add(sitemapUrl);

    let parsed: ParsedSitemap;
    try {
      const response = await fetchWithRetry(sitemapUrl, { init });
      parsed = parseSitemapXml(await readSitemapBody(response));
    } catch (err) {
      // The configured/root sitemap must load; a broken child of an index
      // shouldn't throw away the rest of the site.
      if (seenSitemaps.size === 1) throw err;
      console.warn(`   ⚠️  Skipped ${sitemapUrl}: ${err instanceof Error ? err.message : err}`);
      continue;
    }
    const { isIndex, locs } = parsed;

    for (const loc of locs) {
      let url: URL;
      try {
        url = new URL(loc);
      } catch {
        continue;
      }
      if (url.origin !== origin) {
        if (!isIndex) offSite++;
        continue;
      }
      if (isIndex) {
        sitemapQueue.push(url.href);
        continue;
      }
      if (!matchesUrlFilters(url.pathname, include, exclude)) {
        filtered++;
        continue;
      }
      if (respectRobotsTxt && !isAllowedByRobots(robots, url.pathname + url.search)) {
        blocked++;
        continue;
      }
      // Pages are stored by path, so variants of one path are one page.
      url.hash = '';
      url.search = '';
      pages.add(url.href);
      if (pages.size >= maxPages) break;
    }
  }

  const skipped = [
    offSite && `${offSite} on other hosts`,
    filtered && `${filtered} filtered by include/exclude`,
    blocked && `${blocked} disallowed by robots.txt`,
  ].filter(Boolean);
  const summary =
    `${pages.size} page(s) in ${seenSitemaps.size} sitemap(s)` +
    (skipped.length > 0 ? ` (skipped ${skipped.join(', ')})` : '');
  if (pages.size === 0) {
    throw new Error(`Sitemap source '${source.name}' found no pages to index: ${summary}`);
  }
  console.log(`   🗺️  Found ${summary}`);

  // Crawl-delay from robots.txt overrides a shorter configured delay.
  const effectiveDelay = Math.max(delayMs, robots.crawlDelayMs ?? 0);
  const waitTurn = createRateLimiter(effectiveDelay);

  const localPath = path.join(TEMP_DIR, source.name);
  rmSync(localPath, { recursive: true, force: true });
  mkdirSync(localPath, { recursive: true });
  const base = path.resolve(localPath);

  const queue = [...pages];
  let saved = 0;

  async function worker(): Promise<void> {
    while (queue.length > 0) {
      const pageUrl = queue.shift()!;
      await waitTurn();
      try {
        const response = await fetchWithRetry(pageUrl, { init });

        // Redirects can leave the site; don't index what's on the other side.
        if (response.url && new URL(response.url).origin !== origin) {
          console.warn(`   ⚠️  Skipped ${pageUrl}: redirected to ${response.url}`);
          continue;
        }

        const contentType = response.headers.get('content-type') ?? '';
        const body = await response.text();
        let markdown: string;
        if (/markdown|text\/plain/i.test(contentType)) {
          markdown = body;
        } else if (/html/i.test(contentType) || contentType === '') {
          markdown = htmlToMarkdown(body).markdown;
        } else {
          console.warn(`   ⚠️  Skipped ${pageUrl}: unsupported content type ${contentType}`);
          continue;
        }
        if (!markdown.trim()) continue;

        const dest = path.resolve(localPath, pageUrlToFile(pageUrl));
        if (!dest.startsWith(base + path.sep)) continue;
        mkdirSync(path.dirname(dest), { recursive: true });
        writeFileSync(dest, markdown);
        saved++;
      } catch (err) {
        console.warn(`   ⚠️  Skipped ${pageUrl}: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, () => worker()));
  console.log(`   🌐 Indexed ${saved} page(s) from ${origin}`);

  return {
    name: source.name,
    displayName: source.displayName || source.name,
    localPath,
    cleanup: () => {
      if (existsSync(localPath)) {
        rmSync(localPath, { recursive: true });
      }
    },
  };
}
