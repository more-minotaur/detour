// Detour offline support.
// Own files: fresh from the network when there is one, otherwise the saved copy.
// Libraries, map data and fonts from other sites never change, so the saved copy is used first.

const CACHE = 'detour-v25';

const OWN = [
  './',
  'index.html',
  'hub.css',
  'hub.js',
  'relay.js',
  'icon.svg',
  'manifest.webmanifest',
  'icons/icon-180.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'overland/index.html',
  'overland/style.css',
  'overland/game.js',
  'byway/index.html',
  'byway/style.css',
  'byway/prompts.js',
  'byway/prompts-nature.js',
  'byway/prompts-culture.js',
  'byway/engine.js',
  'byway/config.js',
  'byway/game.js',
  'byway/convoy.js',
  'tumbler/index.html',
  'phrasebook/index.html',
  'phrasebook/style.css',
  'phrasebook/data.js',
  'phrasebook/game.js',
  'byway/prompts-football.js',
  'topbinz/index.html',
  'yawyb/index.html',
  'yawyb/style.css',
  'yawyb/game.js',
  'duo/online.js',
  'duo/blackjack.html',
  'duo/blackjack.js',
  'duo/footy3.html',
  'duo/footy3.js',
  'duo/footy3-tm.js',
  'duo/shell.css',
  'duo/shell.js',
  'duo/airhockey.html',
  'duo/airhockey.js',
  'duo/archers.html',
  'duo/archers.js',
  'duo/bluff.html',
  'duo/bluff.js',
  'duo/checkers.html',
  'duo/checkers.js',
  'duo/chess.html',
  'duo/chess.js',
  'duo/dots.html',
  'duo/dots.js',
  'duo/football.html',
  'duo/football.js',
  'duo/matchday.html',
  'duo/matchday.js',
  'duo/matchday-sim.js',
  'duo/matchday-teams.js',
  'duo/cricket.html',
  'duo/cricket.js',
  'duo/cricket-core.js',
  'duo/cricket-ui.js',
  'duo/cricket.css',
  'duo/superover.html',
  'duo/superover.js',
  'duo/handcricket.html',
  'duo/handcricket.js',
  'duo/fourinarow.html',
  'duo/fourinarow.js',
  'duo/gomoku.html',
  'duo/gomoku.js',
  'duo/frontiers.html',
  'duo/frontiers.js',
  'duo/frontiers-map.js',
  'duo/gatekeepers.html',
  'duo/gatekeepers.js',
  'duo/gatekeepers-sim.js',
  'duo/gatekeepers-data.js',
  'duo/farkle.html',
  'duo/farkle.js',
  'duo/highroller.html',
  'duo/highroller.js',
  'duo/lastcard.html',
  'duo/lastcard.js',
  'duo/mancala.html',
  'duo/mancala.js',
  'duo/pairs.html',
  'duo/pairs.js',
  'duo/pinpoint.html',
  'duo/pinpoint.js',
  'duo/poker.html',
  'duo/poker.js',
  'duo/pokertable.html',
  'duo/pokertable.js',
  'duo/pokertable-engine.js',
  'duo/party.js',
  'duo/party.css',
  'duo/blackjacktable.html',
  'duo/blackjacktable.js',
  'duo/blufftable.html',
  'duo/blufftable.js',
  'duo/lastcardtable.html',
  'duo/lastcardtable.js',
  'status.html',
  'duo/pool.html',
  'duo/pool.js',
  'duo/racing.html',
  'duo/racing.js',
  'duo/rally.html',
  'duo/rally.js',
  'duo/reflex.html',
  'duo/reflex.js',
  'duo/reversi.html',
  'duo/reversi.js',
  'duo/seabattle.html',
  'duo/seabattle.js',
  'duo/shootout.html',
  'duo/shootout.js',
  'duo/sumo.html',
  'duo/sumo.js',
  'duo/tanks.html',
  'duo/tanks.js',
  'duo/tictactoe.html',
  'duo/tictactoe.js',
  'duo/trails.html',
  'duo/trails.js',
  'duo/tugofwar.html',
  'duo/tugofwar.js',
];

// What Overland loads from other sites, plus the library Byway's convoys connect with.
const SCRIPTS = [
  'https://cdnjs.cloudflare.com/ajax/libs/peerjs/1.5.4/peerjs.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/d3/7.9.0/d3.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/topojson/3.0.2/topojson.min.js',
];
const DATA = ['https://cdn.jsdelivr.net/npm/world-atlas@2.0.2/countries-50m.json'];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(OWN);
    // Best effort: the app still installs if a library can't be fetched right now.
    await Promise.allSettled([
      ...SCRIPTS.map(async (url) => {
        const request = new Request(url, { mode: 'no-cors' });
        await cache.put(request, await fetch(request));
      }),
      ...DATA.map((url) => cache.add(url)),
    ]);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((n) => n.startsWith('detour-') && n !== CACHE).map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request);
    if (response.ok) cache.put(request, response.clone());
    return response;
  } catch (err) {
    const saved = await cache.match(request, { ignoreSearch: true });
    if (saved) return saved;
    if (request.mode === 'navigate') {
      const home = await cache.match('index.html');
      if (home) return home;
    }
    throw err;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const saved = await cache.match(request);
  if (saved) return saved;
  const response = await fetch(request);
  if (response.ok || response.type === 'opaque') cache.put(request, response.clone());
  return response;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  // Open Lap keeps its own offline copy (openlap/sw.js); don't store its large files twice.
  if (url.origin === self.location.origin && url.pathname.includes('/openlap/')) return;
  event.respondWith(url.origin === self.location.origin ? networkFirst(request) : cacheFirst(request));
});
