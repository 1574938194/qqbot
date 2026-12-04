const encoder = new TextEncoder();
const signedHeaders = new Set(['accept', 'content-type', 'mcp-protocol-version', 'mcp-method', 'mcp-name']);
const MAX_RPC_BYTES = 65536;

function b64(data) {
  return btoa(String.fromCharCode(...data)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

async function readRpcBody(request) {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RPC_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const body = new Uint8Array(size);
  let pos = 0;
  for (const chunk of chunks) { body.set(chunk, pos); pos += chunk.byteLength; }
  return body;
}

// Use only as apiHandler.fetch inside Cloudflare's OAuthProvider. Its
// authenticated ExecutionContext.props must come from the Access SaaS login.
export async function forwardAuthenticatedMcp(request, env, ctx) {
  const resource = new URL(env.MCP_RESOURCE);
  if (request.url !== resource.href) return new Response(null, { status: 404 });
  const email = ctx.props?.email;
  if (!email || email !== env.QQ_OWNER_EMAIL) return new Response(null, { status: 403 });
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  const secret = env.QQ_WORKER_SIGNING_KEY;
  if (!/^[a-f0-9]{64}$/.test(secret ?? '') || !env.QQ_RELAY?.fetch) return new Response(null, { status: 503 });
  let body;
  try { body = await readRpcBody(request); } catch { return new Response(null,{status:400}); }
  if (!body) return new Response(null, {status:413});

  const now = Math.floor(Date.now() / 1000);
  const header = b64(encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const claims = b64(encoder.encode(JSON.stringify({
    iss: resource.origin, aud: 'qq-mcp-relay', sub: email, iat: now, exp: now + 30,
  })));
  const payload = header + '.' + claims;
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(payload)));
  const headers = new Headers({ 'x-qq-worker-assertion': payload + '.' + b64(signature) });
  for (const [key, value] of request.headers) {
    if (signedHeaders.has(key) || key.startsWith('mcp-param-')) headers.set(key, value);
  }
  const upstream = new URL('http://127.0.0.1:4181/mcp');
  try {
    const response = await env.QQ_RELAY.fetch(new Request(upstream, { method: 'POST', headers, body, redirect: 'manual' }));
    if (response.status >= 300 && response.status < 400) return new Response(null, { status: 502 });
    return response;
  } catch {
    return new Response(null, { status: 502 });
  }
}
