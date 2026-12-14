// The relay for online play: a Cloudflare Worker that passes messages between the devices of a
// room when they can't link to each other directly (school and office networks often block
// that). It is ordinary secure web traffic on port 443. The head-to-head games (duo/online.js),
// the table games (duo/party.js) and Byway's convoys (byway/convoy.js) all use it, through
// relay.js at the top of the site.
//
// One room is one Durable Object holding the WebSockets of one host and its guests:
//   /room/<name>?role=host&max=<1 to 8 guests>      /room/<name>?role=guest&id=<who>
// What a guest sends goes to the host, unread. What the host sends goes to every guest, or to
// one of them when it starts with ">" + that guest's id + a space. The relay's own notes to a
// device are JSON with a "_" key:
//   {"_":"ready"}                       the socket has its place in the room
//   {"_":"peer","on":true,"id":"…"}     to the host: a guest arrived (false: that guest left)
//   {"_":"end"}                         to the guests: the host left
//   {"_":"back"}                        to the guests: the host is here again
// A socket that can't have a place is closed with a code: 4001 the room already has a host,
// 4003 it is full, 4004 there is no host in it, 4006 the same guest joined again elsewhere.
//
// Deploy:  npx wrangler deploy -c duo-relay.toml
// Optional plain variable: ALLOW (comma-separated extra origins)

const ORIGINS = ['https://more-minotaur.github.io', 'https://adish-parakh.github.io', 'http://localhost:8765', 'http://127.0.0.1:8765'];
const MAX_MESSAGE = 1000000; // characters; a board's HTML or one picture of a canvas is far smaller

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const m = /^\/room\/([a-z0-9-]{6,80})$/i.exec(url.pathname);
    if (!m) return new Response('Detour relay', { status: 404 });
    const allowed = ORIGINS.concat(String(env.ALLOW || '').split(',').map((s) => s.trim()).filter(Boolean));
    if (!allowed.includes(request.headers.get('Origin'))) return new Response('forbidden', { status: 403 });
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected a websocket', { status: 426 });
    return env.ROOMS.get(env.ROOMS.idFromName(m[1].toLowerCase())).fetch(request);
  },
};

export class Room {
  constructor(ctx) {
    this.ctx = ctx;
    // Keep-alives are answered without waking the room.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  others(role, except) {
    return this.ctx.getWebSockets(role).filter((s) => s !== except && s.readyState === 1);
  }

  async fetch(request) {
    const q = new URL(request.url).searchParams;
    const role = q.get('role') === 'host' ? 'host' : 'guest';
    const id = String(q.get('id') || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
    const [client, server] = Object.values(new WebSocketPair());
    const hosts = this.others('host');
    // A guest who joins again (a reload, a dropped signal) takes over their old place.
    const mine = role === 'guest' && id ? this.others('g:' + id) : [];
    const guests = this.others('guest').filter((g) => !mine.includes(g));
    const max = hosts.length ? (hosts[0].deserializeAttachment() || {}).max || 1 : 1;
    const refuse = role === 'host' ? (hosts.length ? [4001, 'taken'] : null)
      : !hosts.length ? [4004, 'no room'] : guests.length >= max ? [4003, 'full'] : null;
    if (refuse) {
      server.accept();
      server.close(refuse[0], refuse[1]);
      return new Response(null, { status: 101, webSocket: client });
    }
    mine.forEach((old) => { try { old.close(4006, 'joined again'); } catch { /* already closed */ } });
    this.ctx.acceptWebSocket(server, role === 'host' ? ['host'] : ['guest', 'g:' + id]);
    server.serializeAttachment(role === 'host' ? { max: Math.max(1, Math.min(8, Number(q.get('max')) || 1)) } : { id });
    server.send('{"_":"ready"}');
    if (role === 'guest') hosts.forEach((h) => h.send(JSON.stringify({ _: 'peer', on: true, id })));
    else guests.forEach((g) => { try { g.send('{"_":"back"}'); } catch { /* closing */ } });
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, message) {
    if (typeof message !== 'string' || message.length > MAX_MESSAGE) return;
    const send = (to, text) => { try { to.send(text); } catch { /* it is closing; its own close event tidies up */ } };
    if (this.ctx.getTags(ws)[0] !== 'host') { this.others('host').forEach((h) => send(h, message)); return; }
    const one = /^>([A-Za-z0-9_-]{1,24}) /.exec(message);
    if (one) this.others('g:' + one[1]).forEach((g) => send(g, message.slice(one[0].length)));
    else this.others('guest').forEach((g) => send(g, message));
  }

  gone(ws) {
    if (this.ctx.getTags(ws)[0] === 'host') {
      // The guests keep their places: a host who comes back finds them still there.
      if (!this.others('host', ws).length) this.others('guest').forEach((g) => { try { g.send('{"_":"end"}'); } catch { /* already closed */ } });
      return;
    }
    const id = (ws.deserializeAttachment() || {}).id || '';
    // Not when the same guest has already joined again: they never left.
    if (id && this.others('g:' + id, ws).length) return;
    this.others('host').forEach((h) => { try { h.send(JSON.stringify({ _: 'peer', on: false, id })); } catch { /* already closed */ } });
  }

  webSocketClose(ws, code) {
    this.gone(ws);
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code); } catch { /* already closed */ }
  }

  webSocketError(ws) {
    this.gone(ws);
  }
}
