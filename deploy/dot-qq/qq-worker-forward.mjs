const encoder = new TextEncoder();
const signedHeaders = new Set(['accept', 'content-type', 'mcp-protocol-version', 'mcp-method', 'mcp-name']);
const MAX_RPC_BYTES = 65536;
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

function b64(data) {
  return btoa(String.fromCharCode(...data)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

async function readRpcBody(request, limit=MAX_RPC_BYTES) {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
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

export async function forwardQqImageUpload(request,env) {
  const url=new URL(request.url);
  if(url.origin!==new URL(env.MCP_RESOURCE).origin || url.search || !/^[/]qq-image-upload[/][a-f0-9]{32}$/.test(url.pathname)) return new Response(null,{status:404});
  if(request.method!=='PUT') return new Response(null,{status:405,headers:{Allow:'PUT'}});
  const token=request.headers.get('authorization')??'';
  const hash=request.headers.get('x-content-sha256')??'';
  const size=Number(request.headers.get('content-length'));
  const cred=/^Bearer ([0-9]{10})[.]([a-f0-9]{64})$/.exec(token);
  const signingKey=env.QQ_WORKER_SIGNING_KEY;
  if(!cred||!/^[a-f0-9]{64}$/.test(signingKey??'')||Number(cred[1])<=Date.now()/1000) return new Response(null,{status:401});
  const key=await crypto.subtle.importKey('raw',encoder.encode(signingKey),{name:'HMAC',hash:'SHA-256'},false,['verify']);
  const id=url.pathname.split('/').at(-1);
  const sig=Uint8Array.from(cred[2].match(/../g),part=>parseInt(part,16));
  if(!await crypto.subtle.verify('HMAC',key,sig,encoder.encode('qq-image-upload:v1:'+id+':'+cred[1]))) return new Response(null,{status:401});
  if(!/^[a-f0-9]{64}$/.test(hash) || !Number.isSafeInteger(size) || size<1 || request.headers.get('content-type')!=='application/octet-stream') return new Response(null,{status:400});
  if(size>MAX_UPLOAD_BYTES) return new Response(null,{status:413});
  let bytes;
  try{bytes=await readRpcBody(request,size);}catch{return new Response(null,{status:400});}
  if(!bytes || bytes.length!==size) return new Response(null,{status:400});
  try {
    const upstream=new Request('http://127.0.0.1:4181'+url.pathname,{method:'PUT',redirect:'manual',body:bytes,headers:{authorization:token,'x-content-sha256':hash,'content-type':'application/octet-stream','content-length':String(size)}});
    const response=await env.QQ_RELAY.fetch(upstream);
    if(response.status>=300&&response.status<400) return new Response(null,{status:502});
    return response;
  } catch {return new Response(null,{status:502});}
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
