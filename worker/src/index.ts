import { handleScheduledCloudflareBackup } from './backup';
import { RealtimeHubDO } from './realtimeHub';
import { handleApiRequest } from './routes';
import { applySecurityHeaders } from './security';
import { Env, errorResponse } from './types';

export { RealtimeHubDO };

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    // 1. Authenticated WebSocket Realtime Hub (Durable Objects WebSocket Hibernation API)
    if (url.pathname === '/ws') {
      const id = env.REALTIME_HUB.idFromName('global');
      const stub = env.REALTIME_HUB.get(id);
      return stub.fetch(req);
    }

    // 2. Complete Backend REST API (/api/*)
    if (url.pathname.startsWith('/api/')) {
      try {
        const res = await handleApiRequest(req, env);
        const headers = new Headers(res.headers);
        applySecurityHeaders(headers);
        return new Response(res.body, {
          status: res.status,
          statusText: res.statusText,
          headers
        });
      } catch (err: any) {
        console.error('[Worker API Error]', err);
        return errorResponse(err?.message || 'Internal Worker Error', 500);
      }
    }

    // 3. Static React SPA Assets (Same-origin Cloudflare Workers Assets)
    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(req);
      const headers = new Headers(assetRes.headers);
      applySecurityHeaders(headers);
      return new Response(assetRes.body, {
        status: assetRes.status,
        statusText: assetRes.statusText,
        headers
      });
    }

    return new Response('ERROREX Worker Online (Static assets not bound in test env).', {
      status: 200
    });
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      handleScheduledCloudflareBackup(env).catch(err => {
        console.error('[Scheduled Cloudflare Backup Error]', err);
      })
    );
  }
};
