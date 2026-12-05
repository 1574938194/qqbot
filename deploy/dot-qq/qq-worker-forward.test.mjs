import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { forwardAuthenticatedMcp, forwardQqImageUpload } from './qq-worker-forward.mjs';

const url = 'https://qq-mcp.example-account.workers.dev/mcp';
const email = 'owner@example.org';
const key = 'a'.repeat(64);
const request = (u = url) => new Request(u, {
  method: 'POST', body: '{"jsonrpc":"2.0"}',
  headers: { authorization: 'Bearer client-token', 'x-qq-worker-assertion': 'fake', 'mcp-method': 'tools/list' },
});

test('checks owner and resource before accessing the tunnel', async () => {
  const env = { MCP_RESOURCE: url, QQ_OWNER_EMAIL: email, QQ_WORKER_SIGNING_KEY: key,
    QQ_RELAY: { fetch() { assert.fail('unauthorized request reached tunnel'); } } };
  assert.equal((await forwardAuthenticatedMcp(request(), env, {})).status, 403);
  assert.equal((await forwardAuthenticatedMcp(request(), env, { props: { email: 'other@example.org' } })).status, 403);
  assert.equal((await forwardAuthenticatedMcp(request(url + '?x=1'), env, { props: { email } })).status, 404);
  const probe = await forwardAuthenticatedMcp(new Request(url), env, { props: { email } });
  assert.equal(probe.status, 405);
  assert.equal(probe.headers.get('allow'), 'POST');
});

test('forwards MCP body and short-lived Worker assertion without client credentials', async () => {
  const env = { MCP_RESOURCE: url, QQ_OWNER_EMAIL: email, QQ_WORKER_SIGNING_KEY: key,
    QQ_RELAY: { async fetch(req) {
      assert.equal(req.url, 'http://127.0.0.1:4181/mcp');
      assert.equal(req.redirect, 'manual');
      assert.equal(req.headers.get('authorization'), null);
      assert.equal(req.headers.get('mcp-method'), 'tools/list');
      assert.equal(await req.text(), '{"jsonrpc":"2.0"}');
      const [header, payload, signature] = req.headers.get('x-qq-worker-assertion').split('.');
      assert.equal(signature, createHmac('sha256', key).update(header + '.' + payload).digest('base64url'));
      const claims = JSON.parse(Buffer.from(payload, 'base64url'));
      assert.equal(claims.iss, new URL(url).origin);
      assert.equal(claims.sub, email);
      assert.equal(claims.aud, 'qq-mcp-relay');
      assert.equal(claims.exp - claims.iat, 30);
      return new Response('ok');
    } } };
  assert.equal(await (await forwardAuthenticatedMcp(request(), env, { props: { email } })).text(), 'ok');
});

test('bounds RPC bodies and rejects redirects from the private origin', async () => {
  let requests = 0;
  const env = { MCP_RESOURCE: url, QQ_OWNER_EMAIL: email, QQ_WORKER_SIGNING_KEY: key,
    QQ_RELAY: { async fetch() { requests++; return Response.redirect('https://example.org/', 307); } } };
  const ctx = { props: { email } };
  const big = new Request(url, { method: 'POST', body: 'x'.repeat(65537) });
  assert.equal((await forwardAuthenticatedMcp(big, env, ctx)).status, 413);
  assert.equal(requests, 0);
  assert.equal((await forwardAuthenticatedMcp(request(), env, ctx)).status, 502);
  assert.equal(requests, 1);
});

test('image uploads require a valid path-bound signature before contacting the origin',async()=>{
  const id='a'.repeat(32), stamp=String(Math.floor(Date.now()/1000)+60);
  const hex=createHmac('sha256',key).update('qq-image-upload:v1:'+id+':'+stamp).digest('hex');
  const prefix=new URL(url).origin+'/qq-image-upload/';
  let calls=0;
  const env={MCP_RESOURCE:url,QQ_WORKER_SIGNING_KEY:key,QQ_RELAY:{async fetch(req){calls++;assert.equal(new URL(req.url).pathname,'/qq-image-upload/'+id);assert.equal(req.redirect,'manual');assert.equal(await req.text(),'test');return new Response(null,{status:201});}}};
  const put=(target,token,bytes='4')=>new Request(prefix+target,{method:'PUT',headers:{authorization:'Bearer '+token,'content-type':'application/octet-stream','content-length':bytes,'x-content-sha256':'a'.repeat(64)},body:'test'});
  assert.equal((await forwardQqImageUpload(put('b'.repeat(32),stamp+'.'+hex),env)).status,401);
  assert.equal((await forwardQqImageUpload(put(id,stamp+'.'+hex,'8388609'),env)).status,413);
  assert.equal((await forwardQqImageUpload(put(id,stamp+'.'+hex,'3'),env)).status,400);
  assert.equal(calls,0);
  assert.equal((await forwardQqImageUpload(put(id,stamp+'.'+hex),env)).status,201);
  assert.equal(calls,1);
});
