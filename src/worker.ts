// Worker entry. Static assets (public/) are served by Cloudflare before this runs;
// only /api/* reaches the Worker (see run_worker_first in wrangler.toml).
import { handleApi } from './api';
import type { Env } from './env';
import { scheduledSync } from './sync';

export default {
  async fetch(req, env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/')) return handleApi(req, env);
    return env.ASSETS.fetch(req);
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(
      scheduledSync(env, new Date(controller.scheduledTime)).catch((e) => console.error('scheduled sync failed', e)),
    );
  },
} satisfies ExportedHandler<Env>;
