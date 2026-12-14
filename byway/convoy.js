// Byway convoys: the same trip with friends, each on their own device.
//
// One player hosts. The host keeps the one true copy of the game and sends every player a
// full snapshot after each change, so a player who drops and comes back simply picks up the
// latest snapshot.
//
// Players reach the host one of three ways. First choice is a direct browser-to-browser link
// (WebRTC, set up through the free public PeerJS service). Many phone and school networks
// block those, so anyone who can't get one meets the host at the site's own relay instead
// (../relay.js and worker/duo-relay.js): a secure web socket, which is ordinary web traffic.
// The last resort, for when that relay can't be reached either, is the free public ntfy.sh
// service. It only allows each network a small number of messages, which a whole school shares
// and a convoy soon uses up, so it is never the first choice.
//
// A player who loses the host keeps trying all three ways for a couple of minutes before
// giving up, and the host keeps its own places (PeerJS and the relay) open the same way.

var BywayConvoy = (() => {
  'use strict';

  const { el, show, toast, store, PROMPTS, TIERS, STOPS, tierClass } = BywayKit;
  const NAME = BywayKit.title || 'Byway';   // the edition's name (Byway, Topbinz)

  const SECONDS = 30;          // per stop; a little longer than solo, for phone keyboards
  const GRACE = 2500;          // how long the host waits past the clock for late answers
  const RETURN = 8000;         // how long a stop waits for a player who dropped out mid-question
  const MAX_PLAYERS = 8;
  const PEER_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/peerjs/1.5.4/peerjs.min.js';
  const PREFIX = 'byway-convoy-3-';
  const RELAY = 'https://ntfy.sh/';
  const DIRECT_WAIT = 7000;    // how long a joiner tries for a direct link before using the relay
  const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';   // no I or O: they read as 1 and 0

  const FORCE_RELAY = new URLSearchParams(location.search).has('relay');
  const RETRY_WAITS = [1000, 2000, 3000, 5000, 5000, 8000];   // between a guest's attempts to get back to the host
  const typed = (type) => Object.assign(new Error(type), { type });
  const BY_ID = new Map(PROMPTS.map((p) => [p.id, p]));

  // Players must hold the same question bank, or answer numbers would mean different things.
  const BANK = (() => {
    const text = PROMPTS.map((p) => p.id + ':' + p.answers.length).join('|');
    let h = 5381;
    for (let i = 0; i < text.length; i++) h = (Math.imul(h, 33) ^ text.charCodeAt(i)) >>> 0;
    return PROMPTS.length + '.' + h.toString(36);
  })();

  // Two players on the same answer split the road: half points, rounded up to a five.
  const split = (points) => Math.ceil(points / 10) * 5;

  // Kept per tab, so a reload rejoins as the same player.
  const session = {
    get(key) {
      try { return JSON.parse(sessionStorage.getItem('byway.' + key)); } catch { return null; }
    },
    set(key, value) {
      try {
        if (value == null) sessionStorage.removeItem('byway.' + key);
        else sessionStorage.setItem('byway.' + key, JSON.stringify(value));
      } catch { /* storage unavailable */ }
    },
  };

  const pid = session.get('pid') || Math.random().toString(36).slice(2, 12);
  session.set('pid', pid);

  // ---------- state ----------

  let role = null;        // 'host' | 'guest' while in a convoy
  let peer = null;
  let code = '';
  let myName = '';
  let snap = null;        // the latest snapshot: everything on screen is drawn from it
  let viewKey = '';
  let ticker = 0;
  let mine = null;        // my answer for the stop on screen: { key, pick }
  let host = null;        // host only: { players, ids, i, phase, round, deadline, timer }
  const who = new Map();  // host only: connection -> player id
  let link = null;        // guest only: the connection to the host
  let retries = 0;
  let retryTimer = 0;
  let onPeerError = null; // guest only: lets a pending connect hear "no such convoy"

  // ---------- small helpers ----------

  const cleanName = (text) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, 14);
  const cleanCode = (text) => String(text || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
  const randomCode = () => Array.from({ length: 4 }, () => LETTERS[Math.floor(Math.random() * LETTERS.length)]).join('');
  const inviteUrl = () => location.origin + location.pathname + '?convoy=' + code;

  function list(names) {
    if (names.length < 2) return names.join('');
    return names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
  }

  function view(cls, ...kids) {
    clearInterval(ticker);
    show(cls, ...kids);
  }

  // "Football trip · " when the host dealt a themed trip. An older host sends no label.
  const themed = () => (typeof snap.label === 'string' && snap.label ? snap.label.slice(0, 40) + ' trip · ' : '');
  const me = () => snap.players.find((p) => p.pid === pid) || { pid, name: myName, score: 0, results: [], here: true, locked: false };
  const hostName = () => (snap.players.find((p) => p.pid === snap.host) || { name: 'the host' }).name;
  // Names of the other players who gave the same answer at a stop.
  function sharers(players, stop, p) {
    const r = p.results[stop];
    if (!r || r.a < 0) return [];
    return players.filter((o) => o.pid !== p.pid && o.results[stop] && o.results[stop].a === r.a).map((o) => o.name);
  }
  // Written questions arrive from the host one message each; answers the judge let in during
  // play arrive in every snapshot, so each player's list has the same answers in the same order.
  function learn(raw) {
    try {
      const p = BywayKit.fromRaw(raw);
      if (!BY_ID.has(p.id)) BY_ID.set(p.id, p);
    } catch { /* not a question */ }
  }
  function applyAdds(adds) {
    for (const id of snap.ids || []) {
      const p = BY_ID.get(id);
      if (!p) continue;
      p.answers.length = p.base;
      const list = adds && Array.isArray(adds[id]) ? adds[id] : [];
      for (const [name, tier] of list) BywayKit.admit(p, { name, tier }, true);
    }
  }
  const missing = () => snap.phase !== 'lobby' && (snap.ids || []).some((id) => !BY_ID.has(id));

  const tierOf = (stop, a) => (a >= 0 ? BY_ID.get(snap.ids[stop]).answers[a].tier : null);

  function copy(text, done) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => toast(done), () => toast(text));
    } else {
      toast(text);
    }
  }

  // ---------- the relay ----------
  // Two channels per convoy: "up" carries players' messages to the host, "dn" carries the
  // host's messages to the players.

  const channel = (dir) => PREFIX + code.toLowerCase() + '-' + dir;

  function relaySend(dir, msg) {
    try {
      return fetch(RELAY + channel(dir), { method: 'POST', body: JSON.stringify(msg), keepalive: true }).catch(() => { /* the next snapshot or hello makes up for it */ });
    } catch { return Promise.resolve(); }
  }

  function relayListen(dir, onMessage, onOpen) {
    const es = new EventSource(RELAY + channel(dir) + '/sse');
    es.onmessage = (e) => {
      let msg = null;
      try {
        const wrapped = JSON.parse(e.data);
        if (wrapped.event !== 'message') return;
        msg = JSON.parse(wrapped.message);
      } catch { return; }
      if (msg && typeof msg === 'object') onMessage(msg);
    };
    if (onOpen) es.onopen = onOpen;
    return es;
  }

  // ---------- the site's own relay ----------
  // A web socket room (worker/duo-relay.js). The host holds one socket that every relayed
  // player's messages arrive on, each carrying its sender's id.

  let relayLoading = null;
  function loadRelay() {
    if (window.DetourRelay) return Promise.resolve();
    if (!relayLoading) {
      relayLoading = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = '../relay.js';
        s.onload = () => resolve();
        s.onerror = () => { relayLoading = null; s.remove(); reject(typed('relay')); };
        document.head.append(s);
      });
    }
    return relayLoading;
  }

  // Host: takes the convoy's place at the relay, and takes it again whenever it is lost.
  const socketConns = new Map();   // player id -> the stand-in for their connection
  function hostSocket(tries) {
    const mine = host, room = code;
    const again = (n) => setTimeout(() => { if (host === mine && !mine.socket) hostSocket(n); }, Math.min(60000, 2500 * (n + 1)));
    loadRelay().then(() => DetourRelay.open('host', PREFIX + room, { max: MAX_PLAYERS - 1 })).then((sock) => {
      if (host !== mine) { sock.close(); return; }
      mine.socket = sock;
      const forget = (id) => {
        const conn = socketConns.get(id);
        if (!conn || conn.sock !== sock) return;
        conn.open = false;
        socketConns.delete(id);
        dropped(conn);
      };
      sock.on('data', (msg) => {
        const id = String(msg.pid || '').slice(0, 24);
        if (!id || id === pid) return;
        let conn = socketConns.get(id);
        if (!conn || conn.sock !== sock) {
          conn = { sock, open: true, send(m) { sock.send(m, id); }, close() { /* the socket is everyone's */ } };
          socketConns.set(id, conn);
        }
        fromGuest(conn, msg);
      });
      sock.on('peer', (on, id) => { if (!on) forget(id); });
      sock.on('close', () => {
        if (host !== mine) return;
        mine.socket = null;
        for (const id of [...socketConns.keys()]) forget(id);
        again(0);
      });
    }, (err) => {
      // Another convoy has this code at the relay: direct links and the public relay still work.
      if (host === mine && !(err && err.type === 'unavailable-id')) again(tries + 1);
    });
  }

  // Guest: resolves once the host has sent a first snapshot through the relay.
  function connectSocket() {
    return loadRelay().then(() => DetourRelay.open('guest', PREFIX + code, { id: pid })).then((sock) => new Promise((resolve, reject) => {
      let settled = false;
      const socketLink = {
        open: true,
        send(msg) { sock.send({ ...msg, pid }); },
        close() { this.open = false; sock.close(); },
      };
      const hello = () => sock.send({ t: 'hello', pid, name: myName, bank: BANK });
      const fail = (type) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socketLink.close();
        reject(typed(type));
      };
      const timer = setTimeout(() => fail('timeout'), 8000);
      sock.on('data', (msg) => {
        if (!settled) {
          if (msg.t === 'full' || msg.t === 'old') { fail(msg.t); return; }
          if (msg.t !== 'snap') return;
          settled = true;
          clearTimeout(timer);
          link = socketLink;
          snap = msg;
          if (!missing()) applyAdds(snap.adds);
          resolve();
          return;
        }
        if (link === socketLink) fromHost(msg);
      });
      // The host lost its place and took it again: it has to hear from us to know we are still here.
      sock.on('back', hello);
      sock.on('close', () => {
        socketLink.open = false;
        if (!settled) fail('closed');
        else if (link === socketLink) lostHost();
      });
      hello();
    }));
  }

  // ---------- connecting ----------

  let peerLoading = null;
  function loadPeer() {
    if (window.Peer) return Promise.resolve();
    if (!peerLoading) {
      peerLoading = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = PEER_SRC;
        s.onload = () => resolve();
        s.onerror = () => { peerLoading = null; s.remove(); reject(Object.assign(new Error('offline'), { type: 'offline' })); };
        document.head.append(s);
      });
    }
    return peerLoading;
  }

  function openPeer(id, wait) {
    return new Promise((resolve, reject) => {
      const p = id ? new Peer(id) : new Peer();
      let settled = false;
      const finish = (ok, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ok) resolve(p); else { p.destroy(); reject(value); }
      };
      const timer = setTimeout(() => finish(false, Object.assign(new Error('timeout'), { type: 'timeout' })), wait || 15000);
      p.on('open', () => finish(true));
      p.on('error', (err) => finish(false, err));
    });
  }

  function explain(err) {
    const type = err && err.type;
    if (type === 'offline') return "Couldn't load the multiplayer part. Check your internet connection and try again.";
    if (type === 'peer-unavailable') return 'No convoy is using that code. Check it with your host.';
    if (type === 'full') return `That convoy is full (${MAX_PLAYERS} travellers).`;
    if (type === 'old') return `You and the host have different versions of ${NAME}. Both of you refresh the page, then try again.`;
    if (type === 'browser-incompatible') return "This browser can't make the direct connection a convoy needs.";
    return "Couldn't connect. Check your internet connection and try again.";
  }

  async function startHosting() {
    if (!navigator.onLine) throw Object.assign(new Error('offline'), { type: 'offline' });
    // Direct links are a bonus: if that service can't be reached, the convoy runs on the relay alone.
    let made = null;
    code = '';
    try {
      await loadPeer();
      for (let n = 0; n < 4 && !made; n++) {
        const tryCode = randomCode();
        try { made = await openPeer(PREFIX + tryCode); code = tryCode; }
        catch (err) { if (!err || err.type !== 'unavailable-id') throw err; }
      }
    } catch { made = null; }
    if (!made) code = randomCode();
    peer = made;
    role = 'host';
    host = { players: new Map(), ids: [], i: 0, phase: 'lobby', round: 0, deadline: 0, timer: 0, relay: null, relayTimer: 0 };
    host.players.set(pid, { pid, name: myName, score: 0, results: [], here: true, conn: null, pick: undefined });
    host.relay = relayListen('up', fromRelay);
    hostSocket(0);
    if (made) {
      made.on('connection', accept);
      // Losing the sign-up service doesn't break players already connected, but anyone joining or
      // coming back needs it, so keep asking for the place back until it is given.
      let asking = false;
      const reclaim = (n) => setTimeout(() => {
        if (peer !== made || made.destroyed || !made.disconnected) { asking = false; return; }
        try { made.reconnect(); } catch { /* tried again below */ }
        reclaim(n + 1);
      }, Math.min(15000, 1000 * (n + 1)));
      made.on('disconnected', () => { if (!asking) { asking = true; reclaim(0); } });
      made.on('error', () => { /* a guest failing to reach us is their problem to report */ });
    }
    enter();
    publish();
  }

  async function startJoining(joinCode) {
    if (!navigator.onLine) throw Object.assign(new Error('offline'), { type: 'offline' });
    code = joinCode;
    await reach();
    role = 'guest';
    session.set('convoy', code);
    enter();
    render();
  }

  // Gets to the host whichever way works: a direct link, then the site's relay, then the public one.
  // A refusal from the host (full, or a different version) is final and isn't tried another way.
  async function reach() {
    const final = (err) => err && (err.type === 'full' || err.type === 'old');
    try {
      if (FORCE_RELAY) throw new Error('relay only');
      await loadPeer();
      if (!peer || peer.destroyed || peer.disconnected) {
        if (peer) peer.destroy();
        peer = null;
        peer = await openPeer(undefined, DIRECT_WAIT);
        peer.on('error', (err) => { if (onPeerError) onPeerError(err); });
      }
      await connect(DIRECT_WAIT);
      return;
    } catch (err) {
      if (peer) { peer.destroy(); peer = null; }
      if (final(err)) throw err;
    }
    try {
      await connectSocket();
      return;
    } catch (err) {
      if (final(err)) throw err;
    }
    await connectRelay();
  }

  // Resolves once the host has sent a first snapshot.
  function connect(wait) {
    return new Promise((resolve, reject) => {
      const conn = peer.connect(PREFIX + code, { reliable: true, serialization: 'json' });
      let settled = false;
      const finish = (ok, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        onPeerError = null;
        if (ok) resolve(); else { try { conn.close(); } catch { /* already closed */ } reject(value); }
      };
      const timer = setTimeout(() => finish(false, Object.assign(new Error('timeout'), { type: 'timeout' })), wait || 15000);
      onPeerError = (err) => { if (err && err.type === 'peer-unavailable') finish(false, err); };

      conn.on('open', () => conn.send({ t: 'hello', pid, name: myName, bank: BANK }));
      conn.on('data', (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (!settled) {
          if (msg.t === 'full' || msg.t === 'old') { finish(false, Object.assign(new Error(msg.t), { type: msg.t })); return; }
          if (msg.t !== 'snap') return;
          link = conn;
          snap = msg;
          finish(true);
          return;
        }
        if (link === conn) fromHost(msg);
      });
      conn.on('close', () => {
        if (!settled) finish(false, Object.assign(new Error('closed'), { type: 'closed' }));
        else if (link === conn) lostHost();
      });
      conn.on('error', () => {
        if (!settled) finish(false, Object.assign(new Error('failed'), { type: 'failed' }));
        else if (link === conn) lostHost();
      });
    });
  }

  // The same, through the relay. Used when a direct link can't be made.
  function connectRelay() {
    return new Promise((resolve, reject) => {
      let settled = false, lastHello = 0, es = null;
      const hello = () => {
        if (Date.now() - lastHello < 1500) return;
        lastHello = Date.now();
        relaySend('up', { t: 'hello', pid, name: myName, bank: BANK });
      };
      const relayLink = {
        relay: true, open: true,
        send(msg) { relaySend('up', { ...msg, pid }); },
        close() { this.open = false; es.close(); },
      };
      const fail = (type) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer); clearInterval(again);
        es.close();
        reject(Object.assign(new Error(type), { type }));
      };
      es = relayListen('dn', (msg) => {
        if (msg.to && msg.to !== pid) return;
        if (!settled) {
          if (msg.t === 'full' || msg.t === 'old') { fail(msg.t); return; }
          if (msg.t !== 'snap') return;
          settled = true;
          clearTimeout(timer); clearInterval(again);
          link = relayLink;
          snap = msg;
          if (!missing()) applyAdds(snap.adds);
          resolve();
          return;
        }
        if (link === relayLink) fromHost(msg);
      }, hello);   // also runs when a dropped stream comes back, which resyncs us
      const again = setInterval(hello, 3000);
      const timer = setTimeout(() => fail('peer-unavailable'), 10000);
    });
  }

  // No word from the host long after a stop should have ended: ask again, then give up.
  function nudge(key, tries) {
    if (role !== 'guest' || viewKey !== key) return;
    if (tries >= 3) { over('Lost the connection to the host.'); return; }
    send({ t: 'hello', pid, name: myName, bank: BANK });
    setTimeout(() => nudge(key, tries + 1), 6000);
  }

  function fromHost(msg) {
    if (msg.t === 'snap') { snap = msg; if (!missing()) applyAdds(snap.adds); render(); }
    else if (msg.t === 'q') { learn(msg.raw); if (snap && !missing()) { applyAdds(snap.adds); render(); } }
    else if (msg.t === 'end') over('The host ended the convoy.');
  }

  // The link to the host went. Try every way back, several times over, before calling it lost:
  // a host whose phone slept for a moment, or whose own connection blinked, is soon there again.
  function lostHost() {
    if (role !== 'guest') return;
    link = null;
    clearTimeout(retryTimer);
    if (retries >= RETRY_WAITS.length) { over('Lost the connection to the host.'); return; }
    if (retries === 0) toast('Connection lost. Reconnecting…');
    const wait = RETRY_WAITS[retries++];
    retryTimer = setTimeout(async () => {
      if (role !== 'guest') return;
      try {
        await reach();
      } catch {
        if (role === 'guest' && !link) lostHost();
        return;
      }
      // The convoy was left while this was in the air: let go of what it found.
      if (role !== 'guest') { if (link && link.close) { try { link.close(); } catch { /* already closed */ } } link = null; return; }
      retries = 0;
      toast('Back in the convoy');
      render();
    }, wait);
  }

  function send(msg) {
    if (role === 'host') { if (msg.t === 'lock') lock(pid, msg); }
    else if (link && link.open) link.send(msg);
  }

  // ---------- the host's side ----------

  function accept(conn) {
    conn.on('data', (msg) => fromGuest(conn, msg));
    conn.on('close', () => dropped(conn));
    conn.on('error', () => dropped(conn));
  }

  // Relay players have no connection of their own: this stands in for one.
  const relayConns = new Map();
  function fromRelay(msg) {
    if (!host) return;
    const id = String(msg.pid || '').slice(0, 24);
    if (!id || id === pid) return;
    let conn = relayConns.get(id);
    if (!conn) {
      conn = { relay: true, open: true, send(m) { relaySend('dn', { ...m, to: id }); }, close() { /* nothing to close */ } };
      relayConns.set(id, conn);
    }
    fromGuest(conn, msg);
  }

  function uniqueName(raw) {
    const base = cleanName(raw) || 'Traveller';
    const taken = new Set([...host.players.values()].map((p) => p.name.toLowerCase()));
    let name = base;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = base.slice(0, 12) + ' ' + n;
    return name;
  }

  function fromGuest(conn, msg) {
    if (!host || !msg || typeof msg !== 'object') return;
    if (msg.t === 'hello') {
      if (msg.bank !== BANK) { conn.send({ t: 'old' }); return; }
      const id = String(msg.pid || '').slice(0, 24);
      if (!id || id === pid) return;
      let p = host.players.get(id);
      if (!p) {
        if (host.players.size >= MAX_PLAYERS) { conn.send({ t: 'full' }); return; }
        p = { pid: id, name: uniqueName(msg.name), score: 0, results: [], here: true, conn, pick: undefined };
        // Joining part-way: the stops already driven count as no answer.
        const driven = host.phase === 'lobby' ? 0 : host.phase === 'ask' ? host.i : host.i + 1;
        for (let n = 0; n < driven; n++) p.results.push({ a: -1, pts: 0 });
        host.players.set(id, p);
      } else {
        const old = p.conn;
        p.conn = conn;
        p.here = true;
        if (old && old !== conn) { who.delete(old); try { old.close(); } catch { /* already closed */ } }
      }
      who.set(conn, id);
      sendQuestions(conn);
      publish();
    } else if (msg.t === 'lock') {
      const id = who.get(conn);
      if (id) lock(id, msg);
    } else if (msg.t === 'bye') {
      dropped(conn);
    }
  }

  function dropped(conn) {
    if (!host) return;
    const id = who.get(conn);
    who.delete(conn);
    const p = id && host.players.get(id);
    if (!p || p.conn !== conn) return;
    p.conn = null;
    p.here = false;
    if (host.phase === 'lobby') host.players.delete(id);
    publish();
    // Everyone still here has answered: give the one who dropped a moment to get back
    // (a reload, a lost signal) before the stop is settled without them.
    if (host.phase === 'ask' && everyoneIn()) {
      const stop = host.i, round = host.round;
      clearTimeout(host.returnTimer);
      host.returnTimer = setTimeout(() => {
        if (host && host.phase === 'ask' && host.i === stop && host.round === round && everyoneIn()) settle();
      }, RETURN);
    }
  }

  const everyoneIn = () => [...host.players.values()].every((p) => !p.here || p.pick !== undefined);

  function lock(id, msg) {
    if (!host || host.phase !== 'ask' || msg.i !== host.i || msg.round !== host.round) return;
    const p = host.players.get(id);
    if (!p || p.pick !== undefined) return;
    const prompt = BY_ID.get(host.ids[host.i]);
    p.pick = Number.isInteger(msg.a) && msg.a >= 0 && msg.a < prompt.answers.length ? msg.a : -1;
    // An answer the judge let in: it joins the list (once) for everybody.
    const x = msg.x;
    if (p.pick < 0 && BywayKit.live && x && typeof x.name === 'string' && x.name.trim() && Number.isInteger(x.tier)) {
      const before = prompt.answers.length;
      const answer = BywayKit.admit(prompt, { name: x.name.trim().slice(0, 60), tier: x.tier, typed: typeof x.typed === 'string' ? x.typed.slice(0, 60) : '' });
      if (prompt.answers.length > before) (host.adds[prompt.id] = host.adds[prompt.id] || []).push([answer.name, answer.tier]);
      p.pick = prompt.answers.indexOf(answer);
    }
    if (everyoneIn()) settle(); else publish();
  }

  // Passes the written questions to one player, or to everyone.
  function sendQuestions(conn) {
    if (!host || !host.raws || !host.raws.length) return;
    const msgs = host.raws.map((raw) => ({ t: 'q', raw }));
    const viaRelay = conn ? conn.relay : [...host.players.values()].some((p) => p.conn && p.conn.relay);
    for (const p of host.players.values()) {
      if (!p.conn || p.conn.relay || !p.conn.open || (conn && p.conn !== conn)) continue;
      for (const m of msgs) { try { p.conn.send(m); } catch { /* they ask again if a question is missing */ } }
    }
    if (viaRelay && Date.now() - (host.relayQs || 0) > 4000) {
      host.relayQs = Date.now();
      for (const m of msgs) relaySend('dn', m);
    }
  }

  async function hostStart() {
    if (!host || host.players.size < 2 || host.writing) return;
    const mine = host;
    host.writing = true;
    publish();
    const got = await BywayKit.takeTrip(STOPS);
    if (host !== mine) return;   // the convoy ended while the questions were being written
    host.writing = false;
    // The trip is on the host's theme. If it couldn't be written as asked, the host is told why.
    if (got.notice) toast(got.notice);
    host.label = got.label || '';
    for (const p of got.prompts) {
      if (!BY_ID.has(p.id)) BY_ID.set(p.id, p);
      const q = BY_ID.get(p.id);
      q.answers.length = q.base;   // answers let in during an earlier game don't carry over
    }
    host.raws = got.prompts.filter((p) => p.raw).map((p) => p.raw);
    host.adds = {};
    host.relayQs = 0;
    sendQuestions();
    host.round++;
    host.ids = got.prompts.map((p) => p.id);
    host.i = 0;
    for (const p of [...host.players.values()]) {
      if (!p.here) { host.players.delete(p.pid); continue; }
      p.score = 0;
      p.results = [];
    }
    beginAsk();
  }

  function beginAsk() {
    host.phase = 'ask';
    for (const p of host.players.values()) p.pick = undefined;
    host.deadline = Date.now() + SECONDS * 1000;
    clearTimeout(host.timer);
    host.timer = setTimeout(() => { if (host && host.phase === 'ask') settle(); }, SECONDS * 1000 + GRACE);
    publish();
  }

  function settle() {
    clearTimeout(host.timer);
    clearTimeout(host.returnTimer);
    const prompt = BY_ID.get(host.ids[host.i]);
    const crowd = new Map();
    for (const p of host.players.values()) {
      if (p.pick === undefined) p.pick = -1;
      if (p.pick >= 0) crowd.set(p.pick, (crowd.get(p.pick) || []).concat(p));
    }
    for (const p of host.players.values()) {
      let pts = 0, shared = [];
      if (p.pick >= 0) {
        const full = TIERS[prompt.answers[p.pick].tier].points;
        shared = crowd.get(p.pick).filter((o) => o !== p).map((o) => o.name);
        pts = shared.length ? split(full) : full;
      }
      p.score += pts;
      p.results[host.i] = { a: p.pick, pts };
    }
    host.phase = 'reveal';
    publish();
  }

  function hostNext() {
    if (!host || host.phase !== 'reveal') return;
    if (host.i < STOPS - 1) { host.i++; beginAsk(); }
    else { host.phase = 'final'; publish(); }
  }

  function hostAgain() {
    if (!host || host.phase !== 'final') return;
    host.phase = 'lobby';
    for (const p of [...host.players.values()]) if (!p.here) host.players.delete(p.pid);
    publish();
  }

  function snapshot() {
    return {
      t: 'snap', code, host: pid, phase: host.phase, round: host.round, i: host.i, ids: host.ids, seconds: SECONDS,
      writing: !!host.writing, adds: host.adds || {}, label: host.label || '',
      left: host.phase === 'ask' ? Math.max(0, host.deadline - Date.now()) : 0,
      players: [...host.players.values()].map((p) => ({
        pid: p.pid, name: p.name, score: p.score, here: p.here,
        locked: host.phase === 'ask' && p.pick !== undefined,
        results: p.results,
      })),
    };
  }

  function publish() {
    snap = snapshot();
    let viaRelay = false;
    for (const p of host.players.values()) {
      if (!p.conn) continue;
      if (p.conn.relay) viaRelay = true;
      else if (p.conn.open) { try { p.conn.send(snap); } catch { /* they will resync on the next change */ } }
    }
    // One message reaches every relay player. Changes in quick succession travel together.
    if (viaRelay) {
      clearTimeout(host.relayTimer);
      host.relayTimer = setTimeout(() => { if (host) relaySend('dn', snapshot()); }, 200);
    }
    render();
  }

  // ---------- entering and leaving ----------

  function enter() {
    retries = 0;
    viewKey = '';
    document.body.classList.add('in-convoy');
    BywayKit.setGuard(() => {
      if (!confirm(role === 'host' ? 'End the convoy for everyone?' : 'Leave the convoy?')) return false;
      teardown();
      return true;
    });
  }

  function teardown(keepSession) {
    clearInterval(ticker);
    clearTimeout(retryTimer);
    if (host) {
      clearTimeout(host.timer);
      clearTimeout(host.returnTimer);
      clearTimeout(host.relayTimer);
      let viaRelay = false;
      for (const p of host.players.values()) {
        if (!p.conn) continue;
        if (p.conn.relay) viaRelay = true;
        else if (p.conn.open) { try { p.conn.send({ t: 'end' }); } catch { /* gone already */ } }
      }
      if (viaRelay) relaySend('dn', { t: 'end' });
      if (host.relay) host.relay.close();
      relayConns.clear();
      const sock = host.socket;
      if (sock) setTimeout(() => sock.close(), 400);   // after the goodbye has gone
      host.socket = null;
      socketConns.clear();
    } else if (link && link.open) {
      try { link.send({ t: 'bye' }); } catch { /* gone already */ }
      const old = link;
      if (old.relay) old.close();
      else if (!old.peer) setTimeout(() => old.close(), 400);   // a relay socket: after the goodbye has gone
    }
    const old = peer;
    if (old) setTimeout(() => old.destroy(), 400);   // give the goodbye a moment to leave
    role = null; peer = null; host = null; link = null; snap = null; mine = null;
    who.clear();
    viewKey = '';
    onPeerError = null;
    if (!keepSession) session.set('convoy', null);
    document.body.classList.remove('in-convoy');
    BywayKit.setGuard(null);
  }

  function leave() {
    if (!confirm(role === 'host' ? 'End the convoy for everyone?' : 'Leave the convoy?')) return;
    teardown();
    BywayKit.home();
  }

  function over(message) {
    const last = snap;
    teardown();
    view('home',
      el('div', { class: 'eyebrow', text: 'Convoy over' }),
      el('h2', { class: 'small', text: message }),
      last && last.phase !== 'lobby' ? standings(last.players, last) : null,
      el('div', { class: 'cta' },
        el('button', { type: 'button', class: 'primary', id: 'backBtn', text: 'Back to ' + NAME, onclick: BywayKit.home })),
    );
    document.getElementById('backBtn').focus({ preventScroll: true });
  }

  // ---------- views ----------

  function open(prefill) {
    if (role) return;
    const joinCode = cleanCode(prefill);
    const invited = joinCode.length === 4;
    const nameIn = el('input', {
      type: 'text', id: 'crewName', maxlength: '14', placeholder: 'Your name', autocomplete: 'nickname',
      value: store.get('name', ''), 'aria-label': 'Your name', enterkeyhint: 'done',
    });
    const codeIn = el('input', {
      type: 'text', id: 'crewCode', maxlength: '4', placeholder: 'ABCD', autocomplete: 'off',
      autocapitalize: 'characters', spellcheck: 'false', value: joinCode, 'aria-label': 'Convoy code', enterkeyhint: 'go',
    });
    const say = el('p', { class: 'say', role: 'status' });
    const hostBtn = el('button', { type: 'button', class: invited ? 'ghost big' : 'primary', text: 'Start a convoy' });
    const joinBtn = el('button', { type: 'submit', class: invited ? 'primary' : 'ghost big', text: 'Join' });
    const joinForm = el('form', { class: 'join' }, codeIn, joinBtn);

    codeIn.addEventListener('input', () => { codeIn.value = cleanCode(codeIn.value); });

    async function go(job, waiting) {
      const name = cleanName(nameIn.value);
      if (!name) { say.textContent = 'Add your name first.'; nameIn.focus(); return; }
      myName = name;
      store.set('name', name);
      hostBtn.disabled = joinBtn.disabled = true;
      say.textContent = waiting;
      try {
        await job();
      } catch (err) {
        if (role) return;
        if (!document.body.contains(say)) return;
        hostBtn.disabled = joinBtn.disabled = false;
        say.textContent = explain(err);
      }
    }

    hostBtn.addEventListener('click', () => go(startHosting, 'Setting up your convoy…'));
    joinForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const c = cleanCode(codeIn.value);
      if (c.length !== 4) { say.textContent = 'The code is four letters.'; codeIn.focus(); return; }
      go(() => startJoining(c), `Looking for convoy ${c}…`);
    });

    const startWay = el('div', { class: 'way' },
      el('h3', { text: 'Start one' }),
      el('p', { text: 'You get a code to send to your friends.' }),
      hostBtn);
    const joinWay = el('div', { class: 'way' },
      el('h3', { text: 'Join one' }),
      el('p', { text: 'Enter the four-letter code from your host.' }),
      joinForm);

    view('home convoy-entry',
      el('div', { class: 'eyebrow', text: 'Play with friends' }),
      el('h2', { text: invited ? `Join convoy ${joinCode}` : 'Travel in convoy.' }),
      el('p', { class: 'lede', text: 'Everyone answers the same question at once, each on their own phone or computer. Rarer answers still score more, but pick the same answer as a friend and you split its points.' }),
      el('label', { class: 'field' }, el('span', { text: 'Your name' }), nameIn),
      el('div', { class: 'ways' }, invited ? [joinWay, startWay] : [startWay, joinWay]),
      say,
      el('div', { class: 'under' },
        el('button', { type: 'button', class: 'linkish', text: 'Back', onclick: BywayKit.home })),
    );
    (nameIn.value ? (invited ? joinBtn : hostBtn) : nameIn).focus({ preventScroll: true });
  }

  function render() {
    if (!role || !snap) return;
    if (missing()) {
      // The questions are still on their way: ask the host for them until they land.
      if (viewKey !== 'wait') {
        viewKey = 'wait';
        view('home loading', el('div', { class: 'eyebrow', text: 'Convoy ' + code }), el('h2', { text: 'Fetching the questions…' }));
        nudge('wait', 0);
      }
      return;
    }
    const key = snap.phase + ':' + snap.round + ':' + snap.i;
    if (snap.phase === 'lobby') { viewKey = key; lobby(); return; }
    if (key === viewKey) {
      if (snap.phase === 'ask') refreshCrew();
      return;
    }
    viewKey = key;
    if (snap.phase === 'ask') ask();
    else if (snap.phase === 'reveal') reveal();
    else final();
  }

  function crewItems() {
    const asking = snap.phase === 'ask';
    return snap.players.map((p) => el('li', { class: (asking && p.locked ? 'in' : '') + (p.here ? '' : ' away') },
      el('span', { class: 'nm', text: p.name }),
      p.pid === pid ? el('span', { class: 'tag', text: 'you' }) : null,
      p.pid === snap.host && !asking ? el('span', { class: 'tag', text: 'host' }) : null,
      !p.here ? el('span', { class: 'tag', text: 'away' }) : null,
      asking && p.here ? el('span', { class: 'state', text: p.locked ? '✓' : '…', 'aria-label': p.locked ? 'locked in' : 'still thinking' }) : null));
  }

  function refreshCrew() {
    const crew = document.getElementById('crew');
    if (crew) crew.replaceChildren(...crewItems());
    // A lock sent while the connection was down never arrived: send it again.
    if (mine && mine.key === viewKey && Number.isInteger(mine.pick) && !me().locked) {
      send({ t: 'lock', i: snap.i, round: snap.round, a: mine.pick });
    }
  }

  function strip(p) {
    const road = el('div', { class: 'road', 'aria-hidden': 'true' });
    for (let n = 0; n < STOPS; n++) {
      if (n) road.append(el('span', { class: 'seg' }));
      const r = p.results[n];
      road.append(el('span', { class: 'dot' + (r ? ' done ' + tierClass(tierOf(n, r.a)) : n === snap.i && snap.phase === 'ask' ? ' now' : '') }));
    }
    return el('div', { class: 'strip' }, road,
      el('div', { class: 'score' }, String(p.score), el('small', { text: 'pts' })));
  }

  function lobby() {
    const isHost = role === 'host';
    const enough = snap.players.length >= 2;
    const canShare = typeof navigator.share === 'function';
    const startBtn = isHost ? el('button', { type: 'button', class: 'primary', id: 'goBtn', text: snap.writing ? 'Writing questions…' : 'Start the trip', disabled: !enough || snap.writing, onclick: hostStart }) : null;

    view('home lobby',
      el('div', { class: 'eyebrow', text: 'Convoy code' }),
      el('div', { class: 'code', 'aria-label': 'Convoy code ' + code.split('').join(' ') }, code.split('').map((ch) => el('span', { text: ch }))),
      el('p', { class: 'lede', text: isHost
        ? 'Send your friends this code or the invite link. They choose “Play with friends” in ' + NAME + ' and join.'
        : `You're in. ${hostName()} starts the trip when everyone has arrived.` }),
      el('div', { class: 'invite' },
        el('button', { type: 'button', class: 'ghost', text: 'Copy invite link', onclick: () => copy(inviteUrl(), 'Invite link copied') }),
        canShare ? el('button', {
          type: 'button', class: 'ghost', text: 'Share…',
          onclick: () => navigator.share({ title: NAME + ' convoy', text: `Join my ${NAME} convoy with the code ${code}`, url: inviteUrl() }).catch(() => { /* cancelled */ }),
        }) : null),
      el('h3', { class: 'sub', text: `In the convoy · ${snap.players.length} of ${MAX_PLAYERS}` }),
      el('ul', { class: 'crew', id: 'crew' }, crewItems()),
      el('div', { class: 'cta' },
        startBtn,
        el('span', { class: 'meta', text: isHost
          ? (enough ? `${STOPS} stops · ${snap.seconds} seconds each` : 'Waiting for at least one friend to join…')
          : snap.writing ? 'Fresh questions are being written…' : `Waiting for ${hostName()} to start…` })),
      el('div', { class: 'under' },
        el('button', { type: 'button', class: 'linkish', text: isHost ? 'End convoy' : 'Leave convoy', onclick: leave })),
    );
    if (startBtn && enough) startBtn.focus({ preventScroll: true });
  }

  function ask() {
    const stop = snap.i, round = snap.round, key = viewKey;
    const p = BY_ID.get(snap.ids[stop]);
    const self = me();
    mine = { key, pick: self.locked ? 'sent' : undefined };

    const input = el('input', {
      type: 'text', id: 'answer', placeholder: 'Type an answer…', autocomplete: 'off',
      autocapitalize: 'off', spellcheck: 'false', 'aria-label': p.q, enterkeyhint: 'go',
    });
    const say = el('p', { class: 'say', role: 'status' });
    const form = el('form', { class: 'answer' }, input, el('button', { type: 'submit', class: 'primary', text: 'Lock in' }));
    const slot = el('div', { class: 'slot' }, form);
    const fill = el('div', { class: 'fill' });
    const secs = el('span', { class: 'secs', text: String(Math.ceil(snap.left / 1000)) });
    const clock = el('div', { class: 'clock' }, el('div', { class: 'track' }, fill), secs);
    const passBtn = el('button', { type: 'button', class: 'linkish', text: 'Pass on this stop', onclick: () => lockIn(-1) });

    function showLocked(pick, why) {
      slot.replaceChildren(el('div', { class: 'locked' },
        el('b', { text: Number.isInteger(pick) && pick >= 0 ? p.answers[pick].name : pick === 'sent' ? 'Locked in' : why || 'No answer this stop' }),
        el('span', { text: 'Waiting for the rest of the convoy…' })));
      say.textContent = '';
      passBtn.hidden = true;
    }

    function lockIn(pick, why, extra) {
      if (mine.key !== key || mine.pick !== undefined) return;
      mine.pick = extra ? 'sent' : pick;
      showLocked(extra ? null : pick, why);
      send({ t: 'lock', i: stop, round, a: pick, x: extra });
    }

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      const answer = BywayEngine.match(p, text);
      if (answer) { lockIn(p.answers.indexOf(answer)); return; }
      if (checking) return;
      let refused = false;
      if (BywayKit.live) {
        checking = true;
        input.disabled = true;
        form.classList.add('checking');
        say.replaceChildren('Checking ', el('b', { text: `“${text}”` }), ' with the judge…');
        BywayKit.judge(p, text).then((verdict) => {
          if (mine.key !== key || mine.pick !== undefined) return;
          checking = false;
          if (verdict) {
            // Someone may have had the same answer let in while we waited.
            const now = BywayEngine.match(p, verdict.name);
            if (now) lockIn(p.answers.indexOf(now)); else lockIn(-1, verdict.name, verdict);
            return;
          }
          if (expired) { lockIn(-1, 'Out of time'); return; }
          input.disabled = false;
          form.classList.remove('checking');
          turnDown(text, verdict === null);
          input.focus({ preventScroll: true });
        });
        return;
      }
      turnDown(text, refused);
    });

    let checking = false, expired = false;
    function turnDown(text, refused) {
      say.replaceChildren(el('b', { text: `“${text}”` }), refused ? " didn't get past the judge. Try another." : " isn't on the list. Try another.");
      input.value = '';
      form.classList.remove('shake');
      void form.offsetWidth;
      form.classList.add('shake');
    }

    view('ask',
      strip(self),
      el('div', { class: 'eyebrow', text: `Stop ${stop + 1} of ${STOPS} · ${themed()}Convoy ${code}` }),
      el('h2', { text: p.q }),
      clock,
      slot,
      say,
      el('ul', { class: 'crew', id: 'crew' }, crewItems()),
      el('div', { class: 'under' },
        el('button', { type: 'button', class: 'linkish', text: role === 'host' ? 'End convoy' : 'Leave convoy', onclick: leave }),
        passBtn),
    );
    if (mine.pick === 'sent') showLocked('sent');
    else input.focus({ preventScroll: true });

    const limit = snap.seconds * 1000;
    const end = performance.now() + snap.left;
    const tick = () => {
      const left = end - performance.now();
      if (left <= 0) {
        clearInterval(ticker);
        fill.style.transform = 'scaleX(0)';
        secs.textContent = '0';
        // An answer with the judge at the bell is still sent if it passes in time.
        if (checking) expired = true; else lockIn(-1, 'Out of time');
        if (role === 'guest') setTimeout(() => nudge(key, 0), GRACE + 6000);
        return;
      }
      fill.style.transform = `scaleX(${Math.min(1, left / limit)})`;
      secs.textContent = String(Math.ceil(left / 1000));
      clock.classList.toggle('low', left < 5000);
    };
    tick();
    ticker = setInterval(tick, 100);
  }

  function reveal() {
    const stop = snap.i;
    const p = BY_ID.get(snap.ids[stop]);
    const self = me();
    const r = self.results[stop] || { a: -1, pts: 0 };
    const shared = sharers(snap.players, stop, self);
    const last = stop === STOPS - 1;
    const isHost = role === 'host';

    let verdict;
    if (r.a >= 0) {
      const answer = p.answers[r.a];
      verdict = el('div', { class: 'verdict ' + tierClass(answer.tier) },
        el('div', { class: 'big', text: '+' + r.pts }),
        el('div', { class: 'what' },
          el('div', { class: 'road-name', text: TIERS[answer.tier].name + (shared.length ? ' · split' : '') }),
          el('div', { class: 'yours', text: answer.name }),
          el('div', { class: 'why', text: shared.length
            ? `${list(shared)} took the same road, so its ${TIERS[answer.tier].points} points are halved.`
            : 'Nobody else took this road: full points.' })));
    } else {
      verdict = el('div', { class: 'verdict tx' },
        el('div', { class: 'big', text: '0' }),
        el('div', { class: 'what' },
          el('div', { class: 'road-name', text: 'No answer' }),
          el('div', { class: 'yours', text: 'Nothing locked in' }),
          el('div', { class: 'why', text: 'Here is what the convoy found.' })));
    }

    const order = snap.players.slice().sort((a, b) => (b.results[stop] ? b.results[stop].pts : 0) - (a.results[stop] ? a.results[stop].pts : 0) || a.name.localeCompare(b.name));
    const picks = el('ul', { class: 'picks' }, order.map((pl) => {
      const pr = pl.results[stop] || { a: -1, pts: 0 };
      const answer = pr.a >= 0 ? p.answers[pr.a] : null;
      return el('li', { class: tierClass(answer ? answer.tier : null) + (pl.pid === pid ? ' me' : '') },
        el('span', { class: 'who', text: pl.name + (pl.pid === pid ? ' (you)' : '') }),
        el('span', { class: 'ans' }, answer ? `${answer.name} · ${TIERS[answer.tier].name}` : 'No answer',
          sharers(snap.players, stop, pl).length ? el('span', { class: 'jam', text: 'split' }) : null),
        el('span', { class: 'pp' }, '+' + pr.pts, el('small', { text: pl.score + ' total' })));
    }));

    const taken = new Set(snap.players.map((pl) => (pl.results[stop] ? pl.results[stop].a : -1)));
    const board = BywayKit.board(p, r.a, taken);

    const nextBtn = isHost ? el('button', { type: 'button', class: 'primary', id: 'nextBtn', text: last ? 'Final standings' : 'Next stop', onclick: hostNext }) : null;

    view('reveal',
      strip(self),
      el('div', { class: 'eyebrow', text: `Stop ${stop + 1} of ${STOPS} · ${themed()}Convoy ${code}` }),
      el('p', { class: 'q', text: p.q }),
      verdict,
      picks,
      board,
      p.note ? el('p', { class: 'note', text: p.note }) : null,
      el('div', { class: 'next' },
        isHost ? nextBtn : el('span', { class: 'meta', text: `Waiting for ${hostName()} to drive on…` })),
    );
    if (nextBtn) nextBtn.focus({ preventScroll: true });
  }

  // Shared places for tied scores: 1, 2, 2, 4.
  function ranked(players) {
    const sorted = players.slice().sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    return sorted.map((p) => ({ p, place: 1 + sorted.filter((o) => o.score > p.score).length }));
  }

  function standings(players, from) {
    return el('ol', { class: 'standings' }, ranked(players).map(({ p, place }) => el('li', { class: (p.pid === pid ? 'me' : '') + (place === 1 ? ' first' : '') },
      el('span', { class: 'place', text: String(place) }),
      el('span', { class: 'who', text: p.name + (p.pid === pid ? ' (you)' : '') + (p.here ? '' : ' · left') }),
      el('span', { class: 'marks', 'aria-hidden': 'true' }, from.ids.map((id, n) => {
        const r = p.results[n];
        const tier = r && r.a >= 0 ? BY_ID.get(id).answers[r.a].tier : null;
        return el('i', { class: tierClass(tier) + (sharers(players, n, p).length ? ' halved' : '') });
      })),
      el('span', { class: 'sum', text: String(p.score) }))));
  }

  function final() {
    const isHost = role === 'host';
    const table = ranked(snap.players);
    const winners = table.filter((x) => x.place === 1).map((x) => x.p);
    const myPlace = (table.find((x) => x.p.pid === pid) || { place: table.length }).place;
    const headline = winners.length > 1
      ? (winners.length === snap.players.length ? 'A dead heat.' : `${list(winners.map((w) => (w.pid === pid ? 'You' : w.name)))} share the lead.`)
      : winners[0].pid === pid ? 'You led the convoy home.' : `${winners[0].name} led the convoy home.`;
    const finished = snap;

    view('summary convoy-final',
      el('div', { class: 'eyebrow', text: `Convoy ${code} · trip complete` }),
      el('h2', { class: 'headline', text: headline }),
      standings(snap.players, snap),
      el('p', { class: 'note', text: 'Each dot is a stop, coloured by the road taken. A ring means the points were split.' }),
      el('div', { class: 'cta' },
        isHost ? el('button', { type: 'button', class: 'primary', id: 'againBtn', text: 'Another trip', onclick: hostAgain }) : null,
        el('button', { type: 'button', class: 'ghost big', text: 'Copy result', onclick: () => shareResult(finished, myPlace) }),
        el('button', { type: 'button', class: 'ghost big', text: isHost ? 'End convoy' : 'Leave convoy', onclick: leave })),
      isHost ? null : el('p', { class: 'meta', text: `${hostName()} can start another trip with the same convoy.` }),
    );
    const again = document.getElementById('againBtn');
    if (again) again.focus({ preventScroll: true });
  }

  function shareResult(from, place) {
    const marks = ['▁', '▂', '▄', '▆', '█'];
    const self = from.players.find((p) => p.pid === pid);
    if (!self) return;
    const ord = place === 1 ? '1st' : place === 2 ? '2nd' : place === 3 ? '3rd' : place + 'th';
    const row = from.ids.map((id, n) => {
      const r = self.results[n];
      return r && r.a >= 0 ? marks[BY_ID.get(id).answers[r.a].tier] : '·';
    }).join(' ');
    copy(`${NAME} convoy · ${ord} of ${from.players.length} · ${self.score} pts\n${row}`, 'Result copied');
  }

  // ---------- page lifecycle ----------

  // Closing or leaving the page: tell the others straight away rather than letting them wait.
  window.addEventListener('pagehide', () => { if (role) teardown(role === 'guest'); });
  window.addEventListener('pageshow', (e) => { if (e.persisted && !role) BywayKit.home(); });

  // Arriving from an invite link, or back after a reload part-way through a convoy.
  const invited = cleanCode(new URLSearchParams(location.search).get('convoy'));
  if (invited.length === 4) {
    try { history.replaceState(null, '', location.pathname); } catch { /* keeps the address as it is */ }
    open(invited);
  } else {
    const resume = cleanCode(session.get('convoy'));
    if (resume.length === 4) open(resume);
  }

  return { open };
})();
