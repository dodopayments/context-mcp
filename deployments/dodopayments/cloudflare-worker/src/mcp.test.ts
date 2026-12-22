import { describe, it, expect, vi, beforeEach } from 'vitest';

const pineconeCtor = vi.fn();
const query = vi.fn(async () => ({
  matches: [
    {
      score: 0.9,
      metadata: {
        documentTitle: 'Webhooks',
        heading: 'Intro',
        content: 'Webhook content',
        sourceUrl: 'https://docs.dodopayments.com/webhooks',
      },
    },
  ],
}));

vi.mock('@pinecone-database/pinecone', () => ({
  Pinecone: class {
    constructor(opts: unknown) {
      pineconeCtor(opts);
    }
    index() {
      return { query };
    }
  },
}));

vi.mock('openai', () => ({
  default: class {
    embeddings = { create: async () => ({ data: [{ embedding: [0.1, 0.2] }] }) };
  },
}));

const { default: worker } = await import('./index');

const env = {
  OPENAI_API_KEY: 'k',
  PINECONE_API_KEY: 'k',
  GEMINI_API_KEY: '',
  PINECONE_INDEX_NAME: 'idx',
  EMBEDDING_PROVIDER: 'openai',
  EMBEDDING_MODEL: 'text-embedding-3-large',
  EMBEDDING_DIMENSIONS: '2',
  DEFAULT_TOP_K: '10',
  MAX_TOP_K: '20',
  ENABLE_RERANK: 'false',
  RERANK_MODEL: '',
  RERANK_FETCH_COUNT: '30',
  MAX_RERANK_CHARS: '1200',
};

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
  props: {},
} as unknown as ExecutionContext;

async function rpc(body: object, headers: Record<string, string> = {}, limiters: object = {}) {
  const res = await worker.fetch(
    new Request('https://mcp.test/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify(body),
    }),
    { ...env, ...limiters },
    ctx
  );
  const text = await res.text();
  const data = text
    .split('\n')
    .find(line => line.startsWith('data: '))
    ?.slice('data: '.length);
  return { res, json: JSON.parse(data ?? text) };
}

describe('/mcp (stateless)', () => {
  beforeEach(() => {
    pineconeCtor.mockClear();
    query.mockClear();
  });

  it('initializes without issuing a session or creating a Pinecone client', async () => {
    const { res, json } = await rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('mcp-session-id')).toBeNull();
    expect(json.result.serverInfo.name).toBe('dodo-knowledge-mcp');
    expect(pineconeCtor).not.toHaveBeenCalled();
  });

  it('lists tools without creating a Pinecone client', async () => {
    const { res, json } = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(res.status).toBe(200);
    expect(json.result.tools.map((t: { name: string }) => t.name)).toEqual(['search_docs']);
    expect(pineconeCtor).not.toHaveBeenCalled();
  });

  it('serves tools/call even with a stale mcp-session-id header', async () => {
    const { res, json } = await rpc(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'search_docs', arguments: { query: 'webhooks', limit: 1 } },
      },
      { 'mcp-session-id': 'stale-session-from-old-do' }
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('mcp-session-id')).toBeNull();
    expect(json.result.isError).toBeUndefined();
    expect(json.result.content[0].text).toContain('Webhook content');
    expect(pineconeCtor).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('rejects GET with 405 instead of opening an SSE stream', async () => {
    const res = await worker.fetch(
      new Request('https://mcp.test/mcp', { headers: { Accept: 'text/event-stream' } }),
      env,
      ctx
    );
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('POST');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });
});

describe('rate limits', () => {
  const ip = { 'cf-connecting-ip': '203.0.113.7' };
  const call = (id: number) => ({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'search_docs', arguments: { query: 'webhooks' } },
  });
  /** Allows `allowed` calls, then refuses. */
  const limiter = (allowed: number) => ({
    limit: vi.fn(async (_: { key: string }) => ({ success: allowed-- > 0 })),
  });
  const broken = {
    limit: async () => {
      throw new Error('limiter down');
    },
  };
  const search = (limiters: object, headers: Record<string, string> = ip) =>
    worker.fetch(
      new Request('https://mcp.test/search?query=webhooks', { headers }),
      { ...env, ...limiters },
      ctx
    );

  beforeEach(() => query.mockClear());

  it('answers 429 with a JSON-RPC error and Retry-After over the host limit', async () => {
    const HOST_LIMITER = limiter(1);
    expect((await rpc(call(1), ip, { HOST_LIMITER })).res.status).toBe(200);
    const { res, json } = await rpc(call(2), ip, { HOST_LIMITER });
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('60');
    expect(json).toMatchObject({ jsonrpc: '2.0', error: { code: -32000 }, id: null });
    expect(HOST_LIMITER.limit).toHaveBeenCalledWith({ key: '203.0.113.7' });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('refuses a search over the search limit without calling Pinecone', async () => {
    const SEARCH_LIMITER = limiter(1);
    expect((await rpc(call(1), ip, { SEARCH_LIMITER })).json.result.isError).toBeUndefined();
    const { res, json } = await rpc(call(2), ip, { SEARCH_LIMITER });
    expect(res.status).toBe(200);
    expect(json.result.isError).toBe(true);
    expect((await search({ SEARCH_LIMITER })).status).toBe(429);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('does not count tools/list as a search', async () => {
    const SEARCH_LIMITER = limiter(0);
    const { json } = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, ip, {
      SEARCH_LIMITER,
    });
    expect(json.result.tools).toHaveLength(1);
    expect(SEARCH_LIMITER.limit).not.toHaveBeenCalled();
  });

  it('counts each search of a JSON-RPC batch', async () => {
    const SEARCH_LIMITER = limiter(1);
    await rpc([call(1), call(2), call(3)], ip, { SEARCH_LIMITER });
    expect(SEARCH_LIMITER.limit).toHaveBeenCalledTimes(3);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('fails open without a binding, on a limiter error and without a client IP', async () => {
    expect((await search({})).status).toBe(200);
    expect((await search({ HOST_LIMITER: broken, SEARCH_LIMITER: broken })).status).toBe(200);
    // A service binding call (dodopayments-api-mcp-server) carries no client IP.
    const refuse = limiter(0);
    expect((await search({ HOST_LIMITER: refuse, SEARCH_LIMITER: refuse }, {})).status).toBe(200);
    expect(refuse.limit).not.toHaveBeenCalled();
  });
});
