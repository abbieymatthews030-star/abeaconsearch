import { Agent, getAgentByName } from 'agents';
import { probe } from './checks.js';
import { dashboard } from './dashboard.js';

class Monitor extends Agent {
  initialState = { count: 0, history: [] };

  async onStart() {
    if (!this.state.started) {
      await this.scheduleEvery(this.hours * 3600, 'sample');
      await this.schedule(1, 'sample', {}, { idempotent: true });
      this.setState({ ...this.state, started: true });
    }
  }

  async sample() {
    if (this.running || Date.now() - (this.state.history[0]?.at ?? 0) < 60000) return;
    this.running = true;
    try {
      const result = await probe(this.kind, this.state.count);
      this.setState({
        started: true,
        count: this.state.count + 1,
        history: [result, ...this.state.history].slice(0, 24),
      });
    } finally {
      this.running = false;
    }
  }

  snapshot() {
    return { hours: this.hours, history: this.state.history };
  }
}

export class Availability extends Monitor {
  kind = 'health';
  hours = 1;
}

export class SearchQuality extends Monitor {
  kind = 'search';
  hours = 6;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!['/', '/status.json'].includes(url.pathname)) return new Response(null, { status: 404 });
    if (request.method !== 'GET')
      return new Response(null, { status: 405, headers: { Allow: 'GET' } });
    url.search = '';
    const cached = await caches.default.match(url.href);
    if (cached) return cached;
    const [availability, search] = await Promise.all(
      [env.Availability, env.SearchQuality].map(async (binding) => {
        const agent = await getAgentByName(binding, 'primary');
        return agent.snapshot();
      }),
    );
    const data = { availability, search };
    const response =
      url.pathname === '/'
        ? new Response(dashboard(data), { headers: { 'content-type': 'text/html; charset=utf-8' } })
        : Response.json(data);
    response.headers.set(
      'cache-control',
      availability.history.length && search.history.length ? 'public, max-age=60' : 'no-store',
    );
    response.headers.set(
      'content-security-policy',
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    );
    response.headers.set('x-content-type-options', 'nosniff');
    if (availability.history.length && search.history.length)
      ctx.waitUntil(caches.default.put(url.href, response.clone()));
    return response;
  },
};
