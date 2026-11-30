/**
 * ContextMCP Configuration Schema
 *
 * Zod schemas for validating config.yaml configuration.
 * This is the single source of truth for configuration structure.
 */

import { z } from 'zod';

// =============================================================================
// SOURCE SCHEMA
// =============================================================================

export const SourceSchema = z
  .object({
    // Identity
    name: z.string().regex(/^[a-z0-9-]+$/, 'Name must be lowercase alphanumeric with hyphens'),
    displayName: z.string().optional(),

    // Source type
    type: z.enum(['github', 'gitlab', 'local', 'url', 'sitemap']),

    // GitHub / GitLab sources
    repository: z.string().optional(),
    branch: z.string().default('main'),
    path: z.string().default('.'),

    // GitLab self-hosted host (default gitlab.com)
    gitlabHost: z.string().optional(),

    // URL sources
    url: z.string().url().optional(),

    // URL sources: bare filename to save fetched content under (no path separators).
    // Parsers select files by extension, so set this when the URL's extension
    // doesn't match the parser (e.g. save a Markdown doc served at `.txt` as `.md`).
    saveAs: z.string().min(1).optional(),

    // URL sources: treat the fetched document as a link index (e.g. an
    // llms.txt) and index the pages it links to instead of the index itself.
    followLinks: z
      .object({
        hostAllowlist: z.array(z.string()).default([]),
        appendExtension: z.string().default(''),
        maxPages: z.number().int().positive().max(2000).default(500),
      })
      .optional(),

    // Sitemap sources: `url` is the site (or its sitemap.xml). Pages listed in
    // the sitemap are downloaded, converted to Markdown and indexed.
    crawl: z
      .object({
        // URL path globs, e.g. "/docs/**". `*` stays within one path segment.
        include: z.array(z.string()).default([]),
        exclude: z.array(z.string()).default([]),
        maxPages: z.number().int().positive().max(5000).default(500),
        // Parallel page requests, and the minimum gap between request starts.
        concurrency: z.number().int().min(1).max(10).default(2),
        delayMs: z.number().int().min(0).default(500),
        respectRobotsTxt: z.boolean().default(true),
        userAgent: z.string().min(1).optional(),
      })
      .optional(),

    // Local sources
    localPath: z.string().optional(),

    // Parser type
    parser: z.enum(['mdx', 'markdown', 'openapi', 'html']),

    // Metadata enrichment
    language: z.string().optional(),
    baseUrl: z.string().url().optional(),

    // Behavior
    optional: z.boolean().default(false),

    // Skip directories by name (e.g., node_modules, .git, test, internal)
    skipDirs: z.array(z.string()).default([]),

    // Skip specific files by name (case-insensitive matching)
    skipFiles: z.array(z.string()).default([]),

    // MDX sources: skip pages whose frontmatter has `openapi:` (Mintlify endpoint stubs).
    // Use it to index the hand-written pages of an API reference folder that an
    // `openapi` source already covers.
    skipOpenApiPages: z.boolean().default(false),

    // For OpenAPI sources: directory with MDX files containing openapi: frontmatter
    // Used to build URL mapping from file paths (e.g., "api-reference")
    // If not set, URLs are generated from operationId pattern
    urlMappingDir: z.string().optional(),
  })
  .refine(
    data => {
      if ((data.type === 'github' || data.type === 'gitlab') && !data.repository) {
        return false;
      }
      if ((data.type === 'url' || data.type === 'sitemap') && !data.url) {
        return false;
      }
      if (data.type === 'local' && !data.localPath) {
        return false;
      }
      return true;
    },
    {
      message:
        'Source must have repository (for github/gitlab), url (for url/sitemap), or localPath (for local)',
    }
  )
  .refine(data => data.type !== 'sitemap' || data.parser === 'markdown', {
    message: "Sitemap sources save pages as Markdown: use parser 'markdown'",
    path: ['parser'],
  });

// =============================================================================
// MAIN CONFIG SCHEMA
// =============================================================================

// Vector database settings
const VectorDbSchema = z.object({
  provider: z.enum(['pinecone']).default('pinecone'),
  indexName: z.string(),
  namespace: z.string().optional(),
  pinecone: z
    .object({
      cloud: z.enum(['aws', 'gcp', 'azure']).default('aws'),
      region: z.string().default('us-east-1'),
    })
    .optional(),
});

// Embedding settings
//
// `EMBEDDING_PROVIDER_IDS` is the single source of truth for which providers are
// accepted. The Zod enum below and the `EmbeddingProvider` union are both
// derived from it, so the schema (what config.yaml accepts) and the provider
// registry in `validate-embeddings.ts` can never drift apart.
export const EMBEDDING_PROVIDER_IDS = ['openai', 'gemini', 'cohere', 'voyage', 'ollama'] as const;
export type EmbeddingProvider = (typeof EMBEDDING_PROVIDER_IDS)[number];

const EmbeddingsSchema = z.object({
  provider: z.enum(EMBEDDING_PROVIDER_IDS).default('openai'),
  model: z.string().default('text-embedding-3-large'),
  dimensions: z.number().default(3072),
  // Ollama-specific: base URL of the local Ollama server.
  ollama: z
    .object({
      baseUrl: z.string().url().default('http://localhost:11434'),
    })
    .optional(),
});

// Reindex settings
const ReindexSchema = z.object({
  clearBeforeReindex: z.boolean().default(true),
  batchSize: z.number().min(1).max(500).default(100),
});

// Chunking settings
const ChunkingSchema = z
  .object({
    maxChunkSize: z.number().min(100).max(10000).default(2000),
    minChunkSize: z.number().min(50).max(5000).default(250),
    idealChunkSize: z.number().min(100).max(5000).default(1000),
  })
  .optional();

export const ConfigSchema = z.object({
  vectordb: VectorDbSchema,
  embeddings: EmbeddingsSchema.optional().transform(
    v => v ?? { provider: 'openai' as const, model: 'text-embedding-3-large', dimensions: 3072 }
  ),
  sources: z.array(SourceSchema).min(1, 'At least one source is required'),
  reindex: ReindexSchema.optional().transform(
    v => v ?? { clearBeforeReindex: true, batchSize: 100 }
  ),
  chunking: ChunkingSchema,
});

// =============================================================================
// TYPE EXPORTS
// =============================================================================

export type SourceConfig = z.infer<typeof SourceSchema>;
export type ContextMCPConfig = z.infer<typeof ConfigSchema>;
