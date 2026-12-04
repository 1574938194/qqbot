import { env } from 'cloudflare:workers';
import OAuthProvider from '@cloudflare/workers-oauth-provider';
import { handleAccessRequest } from './access-handler';
import { forwardAuthenticatedMcp } from '../../qq-worker-forward.mjs';

const oauth = new OAuthProvider({
  apiHandler: { fetch: forwardAuthenticatedMcp },
  apiRoute: '/mcp',
  authorizeEndpoint: '/authorize',
  clientRegistrationEndpoint: '/register',
  defaultHandler: { fetch: handleAccessRequest },
  tokenEndpoint: '/token',
  resourceMetadata: { resource: env.MCP_RESOURCE },
});

export default {
  fetch(request: Request, bindings: typeof env, ctx: ExecutionContext) {
    const required = ['ACCESS_ISSUER', 'ACCESS_CLIENT_ID', 'ACCESS_CLIENT_SECRET', 'ACCESS_TOKEN_URL', 'ACCESS_AUTHORIZATION_URL', 'ACCESS_JWKS_URL', 'COOKIE_ENCRYPTION_KEY', 'QQ_OWNER_EMAIL', 'QQ_WORKER_SIGNING_KEY'];
    if (!required.every(key => Boolean(bindings[key]))) {
      return new Response('QQ MCP authorization is not configured.', { status: 503, headers: { 'Cache-Control': 'no-store' } });
    }
    return oauth.fetch(request, bindings, ctx);
  },
};
