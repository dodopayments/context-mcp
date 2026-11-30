import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync, existsSync } from 'fs';
import * as path from 'path';
import { gzipSync } from 'zlib';
import {
  parseSitemapXml,
  globToRegExp,
  matchesUrlFilters,
  parseRobotsTxt,
  isAllowedByRobots,
  fetchSitemapSource,
} from './sitemap.js';
import { pageUrlToFile, fileToPagePath } from './page-paths.js';
import { parseMarkdownSource } from '../parser/chunkers/markdown-chunker.js';
import type { SourceConfig } from '../config/schema.js';
import { SourceSchema } from '../config/schema.js';

describe('parseSitemapXml', () => {
  it('reads page locs from a urlset', () => {
    const xml = `<?xml version="1.0"?>
      <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
        <url><loc>https://x.com/a</loc><lastmod>2026-01-01</lastmod></url>
        <url><loc> https://x.com/b?x=1&amp;y=2 </loc></url>
        <url><loc><![CDATA[https://x.com/c]]></loc></url>
      </urlset>`;
    expect(parseSitemapXml(xml)).toEqual({
      isIndex: false,
      locs: ['https://x.com/a', 'https://x.com/b?x=1&y=2', 'https://x.com/c'],
    });
  });

  it('recognises a sitemap index, including namespaced tags', () => {
    const xml = `<sm:sitemapindex xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9">
        <sm:sitemap><sm:loc>https://x.com/docs.xml</sm:loc></sm:sitemap>
      </sm:sitemapindex>`;
    expect(parseSitemapXml(xml)).toEqual({ isIndex: true, locs: ['https://x.com/docs.xml'] });
  });
});

describe('URL filters', () => {
  it('matches globs against the URL path', () => {
    expect(globToRegExp('/docs/**').test('/docs/a/b')).toBe(true);
    expect(globToRegExp('/docs/**').test('/docs')).toBe(true);
    expect(globToRegExp('/docs/**').test('/docsx')).toBe(false);
    expect(globToRegExp('/docs/*').test('/docs/a')).toBe(true);
    expect(globToRegExp('/docs/*').test('/docs/a/b')).toBe(false);
    expect(globToRegExp('/v?/api').test('/v2/api')).toBe(true);
    expect(globToRegExp('/a.b').test('/aXb')).toBe(false);
  });

  it('applies include then exclude', () => {
    expect(matchesUrlFilters('/blog/x')).toBe(true);
    expect(matchesUrlFilters('/blog/x', ['/docs/**'])).toBe(false);
    expect(matchesUrlFilters('/docs/x', ['/docs/**'], ['/docs/legacy/**'])).toBe(true);
    expect(matchesUrlFilters('/docs/legacy/x', ['/docs/**'], ['/docs/legacy/**'])).toBe(false);
  });
});

describe('robots.txt', () => {
  const robots = `
    # comment
    User-agent: Googlebot
    Disallow: /

    User-agent: *
    Disallow: /private
    Allow: /private/public
    Disallow: /*.pdf$
    Crawl-delay: 2

    Sitemap: https://x.com/sitemap-index.xml
  `;

  it('uses the * group when no group names us', () => {
    const policy = parseRobotsTxt(robots);
    expect(policy.crawlDelayMs).toBe(2000);
    expect(policy.sitemaps).toEqual(['https://x.com/sitemap-index.xml']);
    expect(isAllowedByRobots(policy, '/docs')).toBe(true);
    expect(isAllowedByRobots(policy, '/private/keys')).toBe(false);
    expect(isAllowedByRobots(policy, '/private/public/page')).toBe(true);
    expect(isAllowedByRobots(policy, '/files/a.pdf')).toBe(false);
    expect(isAllowedByRobots(policy, '/files/a.pdf.html')).toBe(true);
  });

  it('prefers a group that names us', () => {
    const policy = parseRobotsTxt(`User-agent: *\nDisallow: /\n\nUser-agent: ContextMCP\nAllow: /`);
    expect(isAllowedByRobots(policy, '/docs')).toBe(true);
  });

  it('shares rules between stacked user-agent lines', () => {
    const policy = parseRobotsTxt(`User-agent: other\nUser-agent: *\nDisallow: /tmp`);
    expect(isAllowedByRobots(policy, '/tmp/x')).toBe(false);
  });

  it('treats an empty Disallow as allow-all', () => {
    const policy = parseRobotsTxt(`User-agent: *\nDisallow:`);
    expect(isAllowedByRobots(policy, '/anything')).toBe(true);
  });
});

describe('page paths', () => {
  it.each([
    ['https://x.com/', 'index.md', ''],
    ['https://x.com/docs/', 'docs/index.md', 'docs/'],
    ['https://x.com/docs/intro', 'docs/intro.md', 'docs/intro'],
    ['https://x.com/guide/setup.html', 'guide/setup.html.md', 'guide/setup.html'],
  ])('%s <-> %s', (url, file, pagePath) => {
    expect(pageUrlToFile(url)).toBe(file);
    expect(fileToPagePath(file)).toBe(pagePath);
  });
});

describe('sitemap source config', () => {
  const base = { name: 'site', type: 'sitemap', url: 'https://x.com' };

  it('requires the markdown parser', () => {
    expect(SourceSchema.safeParse({ ...base, parser: 'markdown' }).success).toBe(true);
    expect(SourceSchema.safeParse({ ...base, parser: 'html' }).success).toBe(false);
  });

  it('requires a url', () => {
    expect(
      SourceSchema.safeParse({ name: 'site', type: 'sitemap', parser: 'markdown' }).success
    ).toBe(false);
  });
});

// =============================================================================
// FULL CRAWL (mocked site)
// =============================================================================

const page = (title: string, body: string) =>
  `<html><head><title>${title}</title></head><body>
    <nav>Home | Docs | Pricing</nav>
    <main><h1>${title}</h1><p>${body}</p></main>
    <footer>© Example</footer>
  </body></html>`;

const longText = (word: string) => `${word} explains how payments and refunds work. `.repeat(15);

const SITE: Record<string, { status?: number; type?: string; body: string | Buffer }> = {
  'https://docs.example.com/robots.txt': {
    type: 'text/plain',
    body: 'User-agent: *\nDisallow: /internal\n\nSitemap: https://docs.example.com/sitemap-index.xml',
  },
  'https://docs.example.com/sitemap-index.xml': {
    type: 'application/xml',
    body: `<sitemapindex>
      <sitemap><loc>https://docs.example.com/sitemap-docs.xml.gz</loc></sitemap>
      <sitemap><loc>https://docs.example.com/sitemap-blog.xml</loc></sitemap>
      <sitemap><loc>https://docs.example.com/sitemap-index.xml</loc></sitemap>
      <sitemap><loc>https://docs.example.com/sitemap-gone.xml</loc></sitemap>
    </sitemapindex>`,
  },
  'https://docs.example.com/sitemap-docs.xml.gz': {
    type: 'application/gzip',
    body: gzipSync(`<urlset>
      <url><loc>https://docs.example.com/docs/</loc></url>
      <url><loc>https://docs.example.com/docs/payments</loc></url>
      <url><loc>https://docs.example.com/docs/payments?ref=nav#top</loc></url>
      <url><loc>https://docs.example.com/docs/refunds</loc></url>
      <url><loc>https://docs.example.com/internal/secrets</loc></url>
      <url><loc>https://other.example.com/docs/elsewhere</loc></url>
      <url><loc>https://docs.example.com/docs/missing</loc></url>
      <url><loc>https://docs.example.com/docs/guide.pdf</loc></url>
    </urlset>`),
  },
  'https://docs.example.com/sitemap-blog.xml': {
    type: 'application/xml',
    body: `<urlset><url><loc>https://docs.example.com/blog/launch</loc></url></urlset>`,
  },
  'https://docs.example.com/docs/': { body: page('Overview', longText('Overview')) },
  'https://docs.example.com/docs/payments': { body: page('Payments', longText('Payments')) },
  'https://docs.example.com/docs/refunds': { body: page('Refunds', longText('Refunds')) },
  'https://docs.example.com/docs/guide.pdf': { type: 'application/pdf', body: '%PDF-1.4' },
  'https://docs.example.com/blog/launch': { body: page('Launch', longText('Launch')) },
};

function mockSite() {
  const requested: string[] = [];
  const headers: Array<Record<string, string>> = [];
  globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requested.push(url);
    headers.push((init?.headers ?? {}) as Record<string, string>);
    const entry = SITE[url];
    if (!entry) return new Response('not found', { status: 404 });
    const body = typeof entry.body === 'string' ? entry.body : new Uint8Array(entry.body);
    return new Response(body, {
      status: entry.status ?? 200,
      headers: { 'content-type': entry.type ?? 'text/html; charset=utf-8' },
    });
  }) as typeof fetch;
  return { requested, headers };
}

const realFetch = globalThis.fetch;

describe('fetchSitemapSource', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  function sitemapSource(crawl: Record<string, unknown> = {}): SourceConfig {
    return SourceSchema.parse({
      name: 'test-sitemap-site',
      displayName: 'Example Docs',
      type: 'sitemap',
      url: 'https://docs.example.com',
      parser: 'markdown',
      crawl: { delayMs: 0, ...crawl },
    });
  }

  it('crawls the site, follows robots.txt, and indexes each page under its own URL', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { requested, headers } = mockSite();
    const source = sitemapSource();

    const fetched = await fetchSitemapSource(source);
    cleanup = fetched.cleanup;

    // Disallowed and off-site pages are never requested; the self-referencing
    // index entry is only fetched once.
    expect(requested).not.toContain('https://docs.example.com/internal/secrets');
    expect(requested).not.toContain('https://other.example.com/docs/elsewhere');
    expect(requested.filter(u => u.endsWith('sitemap-index.xml'))).toHaveLength(1);
    // A broken child sitemap is skipped; query/hash variants are one page.
    expect(requested).toContain('https://docs.example.com/sitemap-gone.xml');
    expect(requested.filter(u => u.includes('/docs/payments'))).toEqual([
      'https://docs.example.com/docs/payments',
    ]);
    expect(headers.every(h => h['User-Agent']?.startsWith('ContextMCP'))).toBe(true);

    const md = readFileSync(path.join(fetched.localPath, 'docs/payments.md'), 'utf-8');
    expect(md).toContain('# Payments');
    expect(md).not.toContain('Home | Docs | Pricing');
    expect(existsSync(path.join(fetched.localPath, 'docs/index.md'))).toBe(true);
    // 404 and non-HTML pages are skipped, not fatal.
    expect(existsSync(path.join(fetched.localPath, 'docs/missing.md'))).toBe(false);
    expect(existsSync(path.join(fetched.localPath, 'docs/guide.pdf.md'))).toBe(false);

    const chunks = parseMarkdownSource(source, fetched.localPath);
    const urls = new Set(chunks.map(c => c.metadata.sourceUrl));
    expect(urls).toEqual(
      new Set([
        'https://docs.example.com/docs/',
        'https://docs.example.com/docs/payments',
        'https://docs.example.com/docs/refunds',
        'https://docs.example.com/blog/launch',
      ])
    );
    expect(new Set(chunks.map(c => c.id)).size).toBe(chunks.length);
  });

  it('applies include/exclude globs and the maxPages cap', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { requested } = mockSite();

    const fetched = await fetchSitemapSource(
      sitemapSource({ include: ['/docs/**'], exclude: ['/docs/refunds'], maxPages: 2 })
    );
    cleanup = fetched.cleanup;

    const pages = requested.filter(u => !/robots\.txt|sitemap/.test(u));
    expect(pages).toEqual([
      'https://docs.example.com/docs/',
      'https://docs.example.com/docs/payments',
    ]);
  });

  it('accepts a sitemap URL directly and can ignore robots.txt', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { requested } = mockSite();

    const source = sitemapSource({ respectRobotsTxt: false });
    source.url = 'https://docs.example.com/sitemap-blog.xml';
    const fetched = await fetchSitemapSource(source);
    cleanup = fetched.cleanup;

    expect(requested).toEqual([
      'https://docs.example.com/sitemap-blog.xml',
      'https://docs.example.com/blog/launch',
    ]);
  });

  it('fails clearly when nothing is left to index', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    mockSite();
    await expect(fetchSitemapSource(sitemapSource({ include: ['/nope/**'] }))).rejects.toThrow(
      /found no pages to index.*filtered by include\/exclude/
    );
  });

  it('spaces out requests by delayMs', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    mockSite();
    const started = Date.now();
    const fetched = await fetchSitemapSource(
      sitemapSource({ include: ['/docs/**'], maxPages: 3, delayMs: 60, concurrency: 3 })
    );
    cleanup = fetched.cleanup;
    // 3 page requests: the 2nd and 3rd wait 60ms and 120ms.
    expect(Date.now() - started).toBeGreaterThanOrEqual(115);
  });
});
