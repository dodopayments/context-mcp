/**
 * True when this client IP is over the limit. Fails open: a missing binding, a missing IP
 * (a call through a service binding has none) or a limiter error lets the request through.
 */
export async function overLimit(
  limiter: RateLimit | undefined,
  request: Request
): Promise<boolean> {
  const key = request.headers.get('cf-connecting-ip');
  if (!limiter || !key) return false;
  try {
    return !(await limiter.limit({ key })).success;
  } catch (error) {
    console.error('[RateLimit] Limiter failed, request allowed:', error);
    return false;
  }
}

/** A 429 that MCP clients can parse: a JSON-RPC error without a request id. */
export function tooManyRequests(): Response {
  return Response.json(
    {
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Too many requests from this IP. Retry in 60 seconds.' },
      id: null,
    },
    {
      status: 429,
      headers: {
        'Retry-After': '60',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': 'Retry-After',
      },
    }
  );
}
