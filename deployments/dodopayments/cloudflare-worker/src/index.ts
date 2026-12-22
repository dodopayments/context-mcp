/**
 * Dodo Payments MCP Server - Cloudflare Workers
 *
 * A remote MCP server with built-in Pinecone search.
 * Uses Cloudflare's agents framework for proper MCP support.
 *
 * Environment variables (set via wrangler secret):
 * - OPENAI_API_KEY: Required when EMBEDDING_PROVIDER=openai (default)
 * - GEMINI_API_KEY: Required when EMBEDDING_PROVIDER=gemini
 * - PINECONE_API_KEY: Required for vector search
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createMcpHandler } from 'agents/mcp';
import { Pinecone } from '@pinecone-database/pinecone';
import OpenAI from 'openai';
import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import { onePerPage } from './one-per-page';
import { preferDocs } from './prefer-docs';
import { overLimit, tooManyRequests } from './rate-limit';

// =============================================================================
// TYPES
// =============================================================================

interface Env {
  // Secrets (set via wrangler secret put)
  OPENAI_API_KEY: string;
  PINECONE_API_KEY: string;
  GEMINI_API_KEY: string;

  // Variables (set in wrangler.jsonc)
  PINECONE_INDEX_NAME: string;
  EMBEDDING_PROVIDER: string; // 'openai' | 'gemini'
  EMBEDDING_MODEL: string;
  EMBEDDING_DIMENSIONS: string;
  DEFAULT_TOP_K: string;
  MAX_TOP_K: string;

  // Reranking configuration
  ENABLE_RERANK: string;
  RERANK_MODEL: string;
  RERANK_FETCH_COUNT: string;
  MAX_RERANK_CHARS: string;
  // Score multiplier for GitHub README results, so docs pages win close calls. 1 turns it off.
  GITHUB_SCORE_FACTOR?: string;

  // Per-IP limits (`ratelimits` in wrangler.jsonc)
  HOST_LIMITER?: RateLimit;
  SEARCH_LIMITER?: RateLimit;
}

interface SearchResult {
  score: number;
  title: string;
  heading: string;
  content: string;
  url?: string;
  method?: string;
  path?: string;
  language?: string;
}

// =============================================================================
// SEARCH FUNCTIONALITY
// =============================================================================

async function generateQueryEmbedding(env: Env, query: string): Promise<number[]> {
  const provider = env.EMBEDDING_PROVIDER || 'openai';
  const dimensions = parseInt(env.EMBEDDING_DIMENSIONS, 10) || 3072;

  if (provider === 'gemini') {
    const gemini = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
    const response = await gemini.models.embedContent({
      model: env.EMBEDDING_MODEL,
      contents: [{ parts: [{ text: query }], role: 'user' }],
      config: {
        taskType: 'RETRIEVAL_QUERY' as const,
        outputDimensionality: dimensions,
      },
    });
    return response.embeddings?.[0]?.values ?? [];
  }

  // Default: OpenAI. Only text-embedding-3+ accept the `dimensions` param.
  const openai = new OpenAI({ apiKey: env.OPENAI_API_KEY });
  const supportsDimensions = env.EMBEDDING_MODEL.startsWith('text-embedding-3');
  const response = await openai.embeddings.create({
    model: env.EMBEDDING_MODEL,
    input: [query],
    ...(supportsDimensions ? { dimensions } : {}),
  });
  return response.data[0].embedding;
}

// =============================================================================
// PINECONE RE-RANKING
// =============================================================================

async function rerankWithPinecone(
  pinecone: Pinecone,
  query: string,
  documents: SearchResult[],
  topN: number,
  env: Env
): Promise<SearchResult[]> {
  try {
    const maxRerankChars = parseInt(env.MAX_RERANK_CHARS, 10) || 1200;
    const rerankModel = env.RERANK_MODEL || 'pinecone-rerank-v0';

    const docsForRerank = documents.map((d, idx) => {
      const fullText = `${d.title} - ${d.heading}\n${d.content}`;
      const text =
        fullText.length > maxRerankChars ? fullText.slice(0, maxRerankChars) + '...' : fullText;
      return { id: String(idx), text };
    });

    const rerankResult = await pinecone.inference.rerank(rerankModel, query, docsForRerank, {
      topN,
      returnDocuments: false,
    });

    return rerankResult.data.map(r => ({
      ...documents[r.index],
      score: Math.round((r.score || 0) * 100) / 100,
    }));
  } catch (error) {
    console.error('[Rerank] Failed:', error);
    return documents.slice(0, topN);
  }
}

async function searchDocs(
  pinecone: Pinecone,
  env: Env,
  query: string,
  limit?: number
): Promise<SearchResult[]> {
  const defaultTopK = parseInt(env.DEFAULT_TOP_K, 10) || 10;
  const maxTopK = parseInt(env.MAX_TOP_K, 10) || 20;
  const rerankEnabled = env.ENABLE_RERANK !== 'false';
  const rerankFetchCount = parseInt(env.RERANK_FETCH_COUNT, 10) || 30;
  const githubFactor = parseFloat(env.GITHUB_SCORE_FACTOR ?? '0.8');

  const returnCount = Math.min(Math.max(1, Math.floor(limit ?? defaultTopK)), maxTopK);
  const index = pinecone.index(env.PINECONE_INDEX_NAME);
  const queryEmbedding = await generateQueryEmbedding(env, query);

  // Fetch more chunks than we return, so results stay full after one-per-page.
  const fetchCount = Math.max(rerankFetchCount, returnCount);

  const results = await index.query({
    vector: queryEmbedding,
    topK: fetchCount,
    includeMetadata: true,
  });

  const searchResults: SearchResult[] =
    results.matches?.map(match => ({
      score: Math.round((match.score || 0) * 100) / 100,
      title: String(match.metadata?.documentTitle || ''),
      heading: String(match.metadata?.heading || ''),
      content: String(match.metadata?.content || ''),
      url: match.metadata?.sourceUrl as string | undefined,
      method: match.metadata?.method as string | undefined,
      path: match.metadata?.path as string | undefined,
      language: match.metadata?.language as string | undefined,
    })) || [];

  if (searchResults.length > 0 && rerankEnabled) {
    // Rerank every fetched chunk, then keep one per page.
    const reranked = await rerankWithPinecone(
      pinecone,
      query,
      searchResults,
      searchResults.length,
      env
    );
    return onePerPage(preferDocs(reranked, githubFactor), returnCount);
  }

  return onePerPage(preferDocs(searchResults, githubFactor), returnCount);
}

function formatResults(results: SearchResult[], query: string): string {
  const lines: string[] = [
    '# Dodo Payments Documentation',
    `> Query: ${query}`,
    `> Results: ${results.length}`,
    '',
  ];

  const separator = '-'.repeat(40);

  results.forEach(result => {
    lines.push(separator);
    lines.push(`## ${result.title}`);
    if (result.url) lines.push(`Source: ${result.url}`);
    if (result.method && result.path) lines.push(`API: ${result.method} ${result.path}`);
    if (result.language) lines.push(`Language: ${result.language}`);
    lines.push('');
    lines.push(result.content);
    lines.push('');
  });

  return lines.join('\n');
}

// =============================================================================
// MCP SERVER
// =============================================================================

// Stateless: a fresh server per request, no Durable Object or session storage.
// The only tool is a pure search, so there is no per-session state to keep.
function createServer(env: Env, request: Request): McpServer {
  const server = new McpServer({
    name: 'dodo-knowledge-mcp',
    version: '1.0.0',
  });

  server.registerTool(
    'search_docs',
    {
      title: 'Search Dodo Payments Documentation',
      description:
        'Search the Dodo Payments documentation using semantic search across API Reference, SDK docs, BillingSDK, and guides.',
      inputSchema: {
        query: z
          .string()
          .describe(
            'Search query - describe what you want to find in the documentation. Be specific and mention the framework/language or any other relevant information in query for precise retrieval'
          ),
        limit: z
          .number()
          .min(1)
          .max(parseInt(env.MAX_TOP_K, 10) || 20)
          .optional()
          .describe(
            `Number of results to return (default: ${env.DEFAULT_TOP_K || '10'}, max: ${env.MAX_TOP_K || '20'})`
          ),
      },
    },
    async ({ query, limit }) => {
      // Counted per call, not per request: one JSON-RPC batch can hold many calls.
      if (await overLimit(env.SEARCH_LIMITER, request)) {
        return {
          content: [
            { type: 'text', text: 'Too many searches from this IP. Wait a minute, then retry.' },
          ],
          isError: true,
        };
      }
      try {
        // Built per call, not per request: initialize and tools/list never need it.
        const pinecone = new Pinecone({ apiKey: env.PINECONE_API_KEY });
        const results = await searchDocs(pinecone, env, query, limit);
        const formatted = formatResults(results, query);

        return {
          content: [{ type: 'text', text: formatted }],
        };
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        return {
          content: [
            {
              type: 'text',
              text: `Error searching documentation: ${message}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  return server;
}

// =============================================================================
// LANDING PAGE
// =============================================================================

function generateLandingPage(baseUrl: string): string {
  const mcpUrl = `${baseUrl}/mcp`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Dodo Knowledge MCP</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 800px; margin: 0 auto; padding: 2rem; line-height: 1.6; }
    pre, code { background: #1e1e1e; color: #d4d4d4; }
    pre { padding: 1rem; border-radius: 6px; overflow-x: auto; }
    code { padding: 0.2rem 0.4rem; border-radius: 3px; font-size: 0.9em; }
    h1 { margin-bottom: 0.5rem; }
    h2 { margin-top: 2rem; }
    a { color: #0066cc; }
    hr { margin: 2rem 0; border: none; border-top: 1px solid #ddd; }
  </style>
</head>
<body>
  <h1>Dodo Knowledge MCP</h1>
  <p>This MCP server is available at:</p>
  <pre>${mcpUrl}</pre>

  <h2>Cursor</h2>
  <ol>
    <li>Edit your Cursor MCP configuration file at <code>~/.cursor/mcp.json</code></li>
    <li>Add the following configuration:</li>
  </ol>
  <pre>{
  "mcpServers": {
    "dodo-knowledge-mcp": {
      "url": "${mcpUrl}"
    }
  }
}</pre>

  <h2>Windsurf</h2>
  <ol>
    <li>Edit your Windsurf configuration file at <code>~/.codeium/windsurf/mcp_config.json</code></li>
    <li>Add the following configuration:</li>
  </ol>
  <pre>{
  "mcpServers": {
    "dodo-knowledge-mcp": {
      "serverUrl": "${mcpUrl}"
    }
  }
}</pre>

  <h2>Claude Desktop</h2>
  <p>Claude Desktop requires using the <code>mcp-remote</code> package:</p>
  <ol>
    <li>Edit your Claude Desktop configuration file:
      <ol>
        <li>macOS: <code>~/Library/Application Support/Claude/claude_desktop_config.json</code></li>
        <li>Windows: <code>%APPDATA%\\Claude\\claude_desktop_config.json</code></li>
      </ol>
    </li>
    <li>Add the following configuration:</li>
  </ol>
  <pre>{
  "mcpServers": {
    "dodo-knowledge-mcp": {
      "command": "npx",
      "args": ["-y", "mcp-remote@latest", "${mcpUrl}"]
    }
  }
}</pre>
  <ol start="3">
    <li>Restart Claude Desktop (look for the hammer icon)</li>
  </ol>

  <h2>Troubleshooting</h2>
  <p>If you encounter issues connecting:</p>
  <ol>
    <li>Ensure you have Node.js 18 or higher installed</li>
    <li>Try clearing MCP authentication cache: <code>rm -rf ~/.mcp-auth</code></li>
    <li>Restart your MCP client application</li>
    <li>Check client logs for error messages</li>
  </ol>

  <h2>Learn More</h2>
  <p>For more information about MCP:</p>
  <ul>
    <li><a href="https://modelcontextprotocol.io">MCP Introduction</a></li>
    <li><a href="https://www.npmjs.com/package/mcp-remote">mcp-remote package</a></li>
  </ul>

  <hr>
  <p>&copy; ${new Date().getFullYear()} DodoPayments. All rights reserved.</p>
</body>
</html>`;
}

// =============================================================================
// CLOUDFLARE WORKERS HANDLER
// =============================================================================

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (await overLimit(env.HOST_LIMITER, request)) return tooManyRequests();

    const url = new URL(request.url);

    // MCP endpoint (Streamable HTTP)
    if (url.pathname === '/mcp') {
      // No server-initiated messages, so no standalone SSE stream. The spec allows
      // 405 here, and clients then stop reopening a stream that never carries data.
      if (request.method === 'GET') {
        // Same CORS headers createMcpHandler sends, so a browser client can read the 405.
        return new Response('Method Not Allowed', {
          status: 405,
          headers: {
            Allow: 'POST',
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
            'Access-Control-Allow-Headers':
              'Content-Type, Accept, mcp-session-id, mcp-protocol-version',
            'Access-Control-Expose-Headers': 'mcp-session-id',
          },
        });
      }
      return createMcpHandler(createServer(env, request), { route: '/mcp' })(request, env, ctx);
    }

    // Health check endpoint
    if (url.pathname === '/health') {
      return new Response(
        JSON.stringify({
          status: 'ok',
          service: 'dodo-knowledge-mcp',
          endpoints: {
            mcp: '/mcp',
            rest: 'GET /search?query=...',
          },
          pineconeIndex: env.PINECONE_INDEX_NAME,
        }),
        {
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }

    // REST API endpoint for direct search
    if (url.pathname === '/search') {
      const corsHeaders = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      };

      // Handle CORS preflight
      if (request.method === 'OPTIONS') {
        return new Response(null, { headers: corsHeaders });
      }

      try {
        let query: string | null = null;
        let limit: number | undefined = undefined;

        if (request.method === 'GET') {
          // GET /search?query=...&limit=...
          query = url.searchParams.get('query');
          const limitParam = url.searchParams.get('limit');
          if (limitParam) limit = parseInt(limitParam, 10) || limit;
        } else if (request.method === 'POST') {
          // POST /search with JSON body
          const body = (await request.json()) as { query?: string; limit?: number };
          query = body.query || null;
          if (body.limit) limit = body.limit;
        } else {
          return new Response(JSON.stringify({ error: 'Method not allowed' }), {
            status: 405,
            headers: { 'Content-Type': 'application/json', ...corsHeaders },
          });
        }

        if (!query) {
          return new Response(JSON.stringify({ error: 'Missing required parameter: query' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json', ...corsHeaders },
          });
        }

        if (await overLimit(env.SEARCH_LIMITER, request)) return tooManyRequests();

        const pinecone = new Pinecone({ apiKey: env.PINECONE_API_KEY });
        const results = await searchDocs(pinecone, env, query, limit);
        const formatted = formatResults(results, query);

        return new Response(formatted, {
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            ...corsHeaders,
          },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        return new Response(JSON.stringify({ error: message }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    // Landing page
    if (url.pathname === '/') {
      const baseUrl = url.origin;
      const html = generateLandingPage(baseUrl);
      return new Response(html, {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }

    return new Response('Not found', { status: 404 });
  },
};
