# Detour

Small puzzle games and head-to-head games in one installable web app.

- **Overland** — link two countries by naming the neighbours in between.
- **Byway** — trivia where the less obvious answer scores more.
- **Tumbler** — find the hidden word, or set your own and send a friend the code.
- **Phrasebook** — work out the language from a page of everyday words.
- **Topbinz** — Byway, football only.
- **Yawyb** — Byway backwards: see the answers, work out the question.

Head-to-head games (`duo/`), each for two players on one device, online with a room code (`duo/online.js`),
or against the computer: Poker, Poker Table, Blackjack Table, Bluff Table and Last Card Table (2 to 8 players, each on their own device), Blackjack, Football Tic-Tac-Toe, Pool, Football, Matchday (eleven-a-side football with a cup and a league), Cricket, Super Over, Hand Cricket, Farkle, Frontiers (territory conquest), Gatekeepers (tower defence, one player or a two-player race), Grand Prix, Bluff, Last Card, Pinpoint, Chess, Checkers, Four in a Row, Reversi,
Five in a Row, Noughts & Crosses, Dots & Boxes, Mancala, Sea Battle, Pairs, Air Hockey, Rally, Tank Duel,
Light Trails, Sumo Push, Archery Duel, Penalty Shootout, Tug of War, Quick Draw and High Roller (play chips only).
They share one page shell, `duo/shell.js` and `duo/shell.css`.

Online play (the head-to-head games, the table games and Byway's convoys) links devices directly where it can.
Where a network blocks that, as many school and office networks do, the devices meet at a relay instead:
`worker/duo-relay.js`, a Cloudflare Worker that passes their messages over a secure web socket, reached through
`relay.js`. In the head-to-head games canvases then travel as a few pictures a second rather than video, so
turn-based games play normally and action games are choppy. Deploy the relay with
`npx wrangler deploy -c duo-relay.toml` from `worker/`; its address is in `relay.js` and `duo/online.js`. To try it
locally, run `npx wrangler dev -c duo-relay.toml --port 8787` and open a game with `?relay` added, which skips the
direct link. Convoys fall back to the public ntfy.sh service if the relay can't be reached, but it allows each network
only a few messages, so a convoy on it does not last long.

Plain HTML, CSS and JavaScript; no build step. Open `index.html` through any web server.

## Open Lap

`openlap/` is a built copy of Open Lap, an unofficial, renamed fork of the open-source
[LibreCorsa](https://github.com/librecorsa/librecorsa) racing simulator (AGPL-3.0-or-later), shipping the freely licensed
test circuit and test car plus Open Lap's own content, generated from code: eight cars (three single-seaters, two GTs,
a road grand tourer and two prototypes) and eight circuits, all CC0 and none modelled on a real car or circuit. The changes, licence, credits and rebuild steps are in
[`openlap-source/`](openlap-source/README.md). The Pontiac test car is CC BY-NC-SA 4.0, so this part of the site is
non-commercial only.
