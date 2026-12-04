import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { forwardAuthenticatedMcp } from './qq-worker-forward.mjs';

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
