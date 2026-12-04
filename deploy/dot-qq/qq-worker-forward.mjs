const encoder = new TextEncoder();
const signedHeaders = new Set(['accept', 'content-type', 'mcp-protocol-version', 'mcp-method', 'mcp-name']);

function b64(data) {
  return btoa(String.fromCharCode(...data)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

// Use only as apiHandler.fetch inside Cloudflare's OAuthProvider. Its
// authenticated ExecutionContext.props must come from the Access SaaS login.
export async function forwardAuthenticatedMcp(request, env, ctx) {
  const resource = new URL(env.MCP_RESOURCE);
  if (request.url !== resource.href || request.method !== 'POST') return new Response(null, { status: 404 });
  const email = ctx.props?.email;
  if (!email || email !== env.QQ_OWNER_EMAIL) return new Response(null, { status: 403 });
  const secret = env.QQ_WORKER_SIGNING_KEY;
  if (!/^[a-f0-9]{64}$/.test(secret ?? '') || !env.QQ_RELAY?.fetch) return new Response(null, { status: 503 });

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
    return await env.QQ_RELAY.fetch(new Request(upstream, { method: 'POST', headers, body: request.body, redirect: 'error', duplex: 'half' }));
  } catch {
    return new Response(null, { status: 502 });
  }
}
