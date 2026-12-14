// A place in a relayed room (worker/duo-relay.js), for games whose devices can't link to each
// other directly. School and office networks often block direct links; the relay is an ordinary
// secure web socket, which they let through.
//
//   DetourRelay.open('host', room, { max })   a room for up to `max` guests (1 to 8)
//   DetourRelay.open('guest', room, { id })   a place in it; `id` names this guest to the host
//
// Both resolve once the relay has given the socket its place, with a link:
//   link.send(msg)        guest: to the host.  host: to every guest
//   link.send(msg, id)    host: to that guest only
//   link.on('data', fn)   a message from the other side (objects, sent as JSON)
//   link.on('peer', fn)   host: fn(true | false, id) as a guest arrives or leaves
//   link.on('end', fn)    guest: the host left the room;  'back': the host is here again
//   link.on('close', fn)  the socket dropped (not called after link.close())
// A place that can't be had rejects with an error whose `type` is 'unavailable-id' (the room
// already has a host), 'full', 'peer-unavailable' (no host in the room), 'timeout' or 'relay'.
var DetourRelay = (() => {
  'use strict';

  const LOCAL = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
  // On a development machine the relay is `npx wrangler dev -c duo-relay.toml --port 8787`.
  const URL_ = LOCAL ? 'ws://' + location.hostname + ':8787' : 'wss://duo-relay.adish-parakh.workers.dev';
  const REFUSED = { 4001: 'unavailable-id', 4003: 'full', 4004: 'peer-unavailable', 4006: 'replaced' };
  const typed = (type) => Object.assign(new Error(type), { type });

  function open(who, room, opts) {
    const o = opts || {};
    return new Promise((resolve, reject) => {
      let ws;
      const query = who === 'host' ? '?role=host&max=' + (o.max || 1) : '?role=guest&id=' + encodeURIComponent(o.id || '');
      try { ws = new WebSocket(URL_ + '/room/' + encodeURIComponent(room) + query); } catch { reject(typed('relay')); return; }
      const handlers = { data: [], peer: [], end: [], back: [], close: [] };
      const emit = (type, a, b) => handlers[type].slice().forEach((fn) => fn(a, b));
      let ready = false;
      let beat = 0;
      const link = {
        relay: true, open: false,
        on(type, fn) { if (handlers[type]) handlers[type].push(fn); return link; },
        send(msg, to) {
          if (ws.readyState !== 1) return;
          try { ws.send((to ? '>' + to + ' ' : '') + JSON.stringify(msg)); } catch { /* the socket just dropped */ }
        },
        busy: () => ws.bufferedAmount > 300000,
        close() { link.open = false; clearInterval(beat); try { ws.close(1000); } catch { /* already closed */ } },
      };
      const timer = setTimeout(() => { if (!ready) { try { ws.close(); } catch { /* never opened */ } reject(typed('timeout')); } }, o.wait || 8000);
      ws.onmessage = (e) => {
        if (e.data === 'pong') return;
        let msg = null;
        try { msg = JSON.parse(e.data); } catch { return; }
        if (!msg || typeof msg !== 'object') return;
        if (msg._ === 'ready') {
          ready = true;
          link.open = true;
          clearTimeout(timer);
          beat = setInterval(() => { if (ws.readyState === 1) ws.send('ping'); }, 25000); // idle sockets get dropped
          resolve(link);
        } else if (msg._ === 'peer') emit('peer', !!msg.on, String(msg.id || ''));
        else if (msg._ === 'end') emit('end');
        else if (msg._ === 'back') emit('back');
        else if (!msg._) emit('data', msg);
      };
      ws.onclose = (e) => {
        clearTimeout(timer);
        clearInterval(beat);
        const was = link.open;
        link.open = false;
        if (!ready) reject(typed(REFUSED[e.code] || 'relay'));
        else if (was) emit('close', REFUSED[e.code] || '');
      };
    });
  }

  return { open, url: URL_ };
})();
