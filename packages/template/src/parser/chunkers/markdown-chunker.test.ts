import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import {
  extractCanonicalUrl,
  parseMarkdownFile,
  buildFileSourceUrl,
  parseMarkdownSource,
} from './markdown-chunker.js';
import type { SourceConfig } from '../../config/schema.js';

function source(partial: Partial<SourceConfig>): SourceConfig {
  return partial as SourceConfig;
}

describe('extractCanonicalUrl', () => {
  it('extracts a plain URL: marker', () => {
    expect(extractCanonicalUrl('URL: https://x.com/a\nmore text')).toBe('https://x.com/a');
  });

  it('extracts a bold/list **URL**: marker', () => {
    expect(extractCanonicalUrl('- **URL**: https://x.com/b')).toBe('https://x.com/b');
  });

  it('strips a trailing period from the captured URL', () => {
    expect(extractCanonicalUrl('URL: https://x.com/e.')).toBe('https://x.com/e');
  });

  it('returns undefined when there is no line-start marker', () => {
    expect(extractCanonicalUrl('see https://x.com/d for details')).toBeUndefined();
    expect(extractCanonicalUrl('no url here, just prose')).toBeUndefined();
  });
});

describe('parseMarkdownFile canonical URL wiring', () => {
  const body = 'Lorem ipsum dolor sit amet consectetur adipiscing elit. '.repeat(8);

  it('uses a section URL marker as the chunk sourceUrl', () => {
    const content = `## Payments\nURL: https://example.com/payments\n\n${body}`;
    const chunks = parseMarkdownFile(content, 'https://fallback.example', 'Test', 'llms-full.md');
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every(c => c.metadata.sourceUrl === 'https://example.com/payments')).toBe(true);
  });

  it('falls back to the provided sourceUrl when no marker is present', () => {
    const content = `## Company\n\n${body}`;
    const chunks = parseMarkdownFile(content, 'https://fallback.example', 'Test', 'llms-full.md');
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every(c => c.metadata.sourceUrl === 'https://fallback.example')).toBe(true);
  });
});

describe('buildFileSourceUrl', () => {
  it('maps a followLinks page file back to its canonical page URL (no extension)', () => {
    const src = source({
      type: 'url',
      baseUrl: 'https://dodopayments.com',
      followLinks: { hostAllowlist: ['dodopayments.com'], appendExtension: '.md', maxPages: 500 },
    });
    expect(buildFileSourceUrl(src, 'payments.md')).toBe('https://dodopayments.com/payments');
    expect(buildFileSourceUrl(src, 'case-studies/peerpush.md')).toBe(
      'https://dodopayments.com/case-studies/peerpush'
    );
  });

  it('uses the site root for a plain (single-file) url source', () => {
    const src = source({ type: 'url', baseUrl: 'https://dodopayments.com' });
    expect(buildFileSourceUrl(src, 'llms-full.md')).toBe('https://dodopayments.com');
  });

  it('builds a GitHub blob URL for repository sources', () => {
    const src = source({ type: 'github', repository: 'dodopayments/dodopayments-go' });
    expect(buildFileSourceUrl(src, 'README.md')).toBe(
      'https://github.com/dodopayments/dodopayments-go/blob/main/README.md'
    );
  });
});

describe('parseMarkdownSource chunk ids', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function write(file: string, title: string) {
    const full = path.join(dir, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, `# ${title}\n\n${`${title} body text about payments. `.repeat(20)}`);
  }

  it('gives files in the same folder distinct ids so none overwrite each other', () => {
    dir = mkdtempSync(path.join(tmpdir(), 'md-ids-'));
    write('README.md', 'Readme');
    write('CONTRIBUTING.md', 'Contributing');
    write('blog/alpha.md', 'Alpha');
    write('blog/beta.md', 'Beta');

    const chunks = parseMarkdownSource(
      source({ name: 'site', displayName: 'Site', type: 'local', skipDirs: [], skipFiles: [] }),
      dir
    );

    const ids = chunks.map(c => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(
      expect.arrayContaining([
        'Site/README.md#0',
        'Site/CONTRIBUTING.md#0',
        'Site/blog/alpha.md#0',
        'Site/blog/beta.md#0',
      ])
    );
    const beta = chunks.find(c => c.id === 'Site/blog/beta.md#0');
    expect(beta?.documentPath).toBe('Site/blog/beta.md');
    expect(beta?.content).toContain('Beta body text');
  });
});
