(() => {
  'use strict';

  // An edition is this same game under another name, with its own saved stats and perhaps a
  // fixed theme (see topbinz/index.html). The page sets it before this script loads.
  const EDITION = (() => {
    const e = window.BYWAY_EDITION && typeof window.BYWAY_EDITION === 'object' ? window.BYWAY_EDITION : {};
    return {
      id: /^[a-z][a-z0-9]{1,15}$/.test(e.id || '') ? e.id : 'byway',
      title: String(e.title || 'Byway').slice(0, 24),
      theme: String(e.theme || ''),
      lockTheme: e.lockTheme === true,
      copy: e.copy && typeof e.copy === 'object' ? e.copy : {},
    };
  })();

  const E = BywayEngine;
  const TIERS = E.TIERS;
  const PROMPTS = BYWAY_PROMPTS.map(E.compile);
  // The football questions (prompts-football.js) are a bank of their own: they are only drawn
  // for a football trip, so they don't crowd an ordinary one.
  const FOOTBALL = (Array.isArray(window.BYWAY_FOOTBALL) ? window.BYWAY_FOOTBALL : []).map(E.compile)
    .filter((p, i, all) => !PROMPTS.some((o) => o.id === p.id) && all.findIndex((o) => o.id === p.id) === i);
  for (const p of PROMPTS.concat(FOOTBALL)) p.base = p.answers.length;
  const STOPS = 6;
  const SECONDS = 20;
  const STORE = EDITION.id + '.v1.';

  // ---------- helpers ----------

  const $ = (s) => document.querySelector(s);

  function el(tag, attrs, ...kids) {
    const node = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) node.append(kid);
    return node;
  }

  const store = {
    get(key, fallback) {
      try {
        const v = localStorage.getItem(STORE + key);
        return v == null ? fallback : JSON.parse(v);
      } catch { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem(STORE + key, JSON.stringify(value)); } catch { /* storage unavailable */ }
    },
  };

  let toastTimer = 0;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), Math.max(2600, msg.length * 55));   // long notices stay up longer
  }

  function shuffle(list) {
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [list[i], list[j]] = [list[j], list[i]];
    }
    return list;
  }

  const tierClass = (tier) => (tier == null ? 'tx' : 't' + tier);

  // ---------- live questions and judging ----------
  // A small relay (worker/byway-ai.js) writes fresh questions for each trip and judges answers
  // that aren't on a list. Without it, Byway plays from the built-in bank alone.

  const LOCAL = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
  const AI_URL = String((LOCAL && store.get('aiUrl', '')) || window.BYWAY_AI_URL || '').replace(/\/+$/, '');

  async function post(path, body, ms) {
    const r = await fetch(AI_URL + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(ms),
    });
    if (!r.ok) throw new Error('relay ' + r.status);
    return r.json();
  }

  // A written question in the bank's own format, so it can also be passed to other players.
  function fromRaw(raw) {
    const p = E.compile(raw);
    p.raw = { q: raw.q, a: raw.a, note: raw.note || '', names: !!raw.names };
    p.ai = true;
    p.open = true;
    p.base = p.answers.length;
    return p;
  }

  // ---------- themes ----------
  // A trip can be on one subject, or shared between a few. The question writer does the work, so
  // themes need the relay; football alone also has built-in questions to fall back on.

  const THEMES = [
    ['', 'Anything'], ['football', 'Football'], ['film and television', 'Film & TV'], ['music', 'Music'], ['video games', 'Video games'],
    ['science', 'Science'], ['history', 'History'], ['geography', 'Geography'], ['food and drink', 'Food'],
  ];
  // With six stops, three themes still get two questions each.
  const MAX_THEMES = 3;
  // The convoy screen cuts a trip's label off at this length, so a label is made to fit inside it.
  const LABEL_MAX = 40;
  const themeKey = (t) => E.tokens(t).join(' ');
  // Letters, digits, spaces and a little punctuation, 40 characters at most (the relay cleans it again).
  // A theme that is really one of the presets becomes that preset.
  function cleanTheme(v) {
    const t = String(v == null ? '' : v).replace(/[^\p{L}\p{N} &'.,:!?+\/-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 40).trim();
    const preset = THEMES.find(([value, label]) => [value, label].some((x) => themeKey(x) === themeKey(t)));
    return preset ? preset[0] : t;
  }
  const themeLabel = (t) => (THEMES.find((x) => x[0] === t) || [t, t.charAt(0).toUpperCase() + t.slice(1)])[1];
  const isFootball = (t) => FOOTBALL.length >= STOPS && ['football', 'soccer', 'football soccer', 'association football', 'footy'].includes(themeKey(t));

  // --- pure: selections ---
  // These few functions touch nothing outside their arguments (and `shuffle`), so they can be tested alone.

  // A selection from a list of themes: each one cleaned, blanks and repeats dropped, `max` at most.
  // `same` gives two spellings of one theme the same key.
  function pickThemes(list, clean, same, max) {
    const out = [], keys = [];
    for (const v of Array.isArray(list) ? list : []) {
      const t = clean(v);
      const key = t && (same(t) || t.toLowerCase());
      if (!t || keys.includes(key) || out.length >= max) continue;
      keys.push(key);
      out.push(t);
    }
    return out;
  }

  // ?theme=… in the address: one theme as it always was, or several with commas between them.
  const askedThemes = (param) => (param == null ? null : String(param).split(','));

  // The saved selection. Before trips could have several themes, one was saved on its own under another name.
  function savedThemes(list, old) {
    if (Array.isArray(list)) return list;
    return typeof old === 'string' && old ? [old] : [];
  }

  // n stops shared between k themes as evenly as they will go: 6 between 3 is 2, 2, 2 and 7 would be 3, 2, 2.
  function splitStops(n, k) {
    const out = [];
    for (let i = 0; i < k; i++) out.push(Math.floor(n / k) + (i < n % k ? 1 : 0));
    return out;
  }

  // What to ask the writer for: one request for each theme. `n` is the theme's share of the stops and
  // `ask` how many questions to request. A theme sharing a trip asks for two to spare (the writer takes
  // 8 at most): the writer often sends back fewer than asked, which would leave a gap in a small share.
  // A trip with one theme or none is a single request for exactly n, as it always was.
  function tripPlan(sel, n) {
    if (sel.length < 2) return [{ theme: sel[0] || '', n, ask: n }];
    return splitStops(n, sel.length).map((share, i) => ({ theme: sel[i], n: share, ask: Math.min(8, share + 2) }))
      .filter((p) => p.n > 0);
  }

  // Each theme's questions dealt out a round at a time, so a trip moves between its themes instead
  // of finishing one before starting the next. No theme comes up twice running where that can be helped.
  function interleave(groups) {
    const left = groups.map((g) => g.slice()), out = [];
    let last = -1;
    while (left.some((g) => g.length)) {
      const round = shuffle(left.map((g, i) => i).filter((i) => left[i].length));
      if (round.length > 1 && round[0] === last) [round[0], round[1]] = [round[1], round[0]];
      for (const i of round) out.push(left[i].shift());
      last = round[round.length - 1];
    }
    return out;
  }

  // "Football", "Football and Music", "Football, Film & TV and Music".
  function listNames(names, word) {
    if (names.length < 2) return names[0] || '';
    return names.slice(0, -1).join(', ') + ' ' + (word || 'and') + ' ' + names[names.length - 1];
  }

  // A trip's label from its themes' names, no longer than `max`: the whole list if it fits, then
  // "Football, Music + 1 more", then "Football + 2 more", and last the first name cut at a word.
  function tripLabel(names, max) {
    if (names.length < 2) return names[0] || '';
    const full = listNames(names);
    if (full.length <= max) return full;
    const more = (keep) => ' + ' + (names.length - keep) + ' more';
    for (let keep = names.length - 1; keep >= 1; keep--) {
      const s = names.slice(0, keep).join(', ') + more(keep);
      if (s.length <= max) return s;
    }
    const room = max - more(1).length - 1;
    const first = names[0];
    let cut = first.slice(0, room);
    if (first[room] !== ' ' && cut.lastIndexOf(' ') > 0) cut = cut.slice(0, cut.lastIndexOf(' '));
    return cut.trim() + '…' + more(1);
  }

  // --- end pure ---

  const selection = (list) => pickThemes(list, cleanTheme, themeKey, MAX_THEMES);

  // The themes in force: fixed by the edition, or the player's last choice, or ?theme=… in the address.
  const asked = askedThemes(new URLSearchParams(location.search).get('theme'));
  let themes = EDITION.lockTheme ? selection([EDITION.theme])
    : AI_URL ? selection(asked || savedThemes(store.get('themes', null), store.get('theme', ''))) : [];
  // Saved when the address chose, and once to carry an older single theme over to the new list.
  if (AI_URL && !EDITION.lockTheme && (asked || !Array.isArray(store.get('themes', null)))) store.set('themes', themes);

  let themeTimer = 0;
  function setThemes(list) {
    const next = selection(list);
    if (next.join('|') === themes.join('|')) return;
    themes = next;
    store.set('themes', next);
    // The right trip starts being written once the choice has settled, not on every tap along the row.
    // Someone gathering several themes is given a little longer between taps.
    clearTimeout(themeTimer);
    themeTimer = setTimeout(prepareTrip, next.length > 1 ? 1400 : 900);
  }

  // Recently written questions, kept apart for each theme so the writer is told the right ones to avoid.
  function recent(t) {
    const by = store.get('aiSeenBy', {});
    const list = t ? (by && typeof by === 'object' ? by[themeKey(t)] : null) : store.get('aiSeen', []);
    return Array.isArray(list) ? list : [];
  }
  function remember(t, questions) {
    if (!t) { store.set('aiSeen', questions.concat(recent('')).slice(0, 40)); return; }
    const by = store.get('aiSeenBy', {});
    const key = themeKey(t);
    const next = { [key]: questions.concat(recent(t)).slice(0, 40) };
    // Only the last few themes are kept, most recent first.
    for (const k of by && typeof by === 'object' ? Object.keys(by) : []) if (!(k in next) && Object.keys(next).length < 8) next[k] = by[k];
    store.set('aiSeenBy', next);
  }

  // Gives { list, themed }: n written questions, and whether they are on the theme asked for.
  async function writeTrip(t, n) {
    const out = await post('/trip', t ? { n, avoid: recent(t), theme: t } : { n, avoid: recent('') }, 45000);
    const list = [];
    for (const x of Array.isArray(out.questions) ? out.questions : []) {
      try {
        const p = fromRaw({ q: x.q, a: x.tiers.map((tier) => tier.join(',')).join(';'), note: x.note, names: x.people });
        if (p.answers.length >= 12 && !list.some((o) => o.id === p.id)) list.push(p);
      } catch { /* a malformed question is simply left out */ }
    }
    // A themed reply has to say the theme was used; one that doesn't (an older relay, say) is a general trip.
    return { list, themed: !!t && out.themed === true };
  }

  // A trip is written ahead on the home and result screens, so starting usually doesn't wait.
  // It is kept in pieces, one for each theme and the number asked of it: questions written for
  // "anything" are never handed to a football trip, and a trip of several themes is one request each,
  // sent together. A piece outlives a change of mind, so taking one theme off and putting it back,
  // or swapping one of three, only writes what is new.
  const ahead = new Map();
  const pieceKey = (p) => p.theme + '|' + p.ask;
  function prepareTrip(n) {
    if (!AI_URL) return;
    const plan = tripPlan(themes, n > 0 ? n : STOPS);
    // Pieces of other selections: only the last few are kept, in case the player goes back.
    const wanted = plan.map(pieceKey);
    const others = [...ahead.keys()].filter((k) => !wanted.includes(k));
    while (others.length > MAX_THEMES) ahead.delete(others.shift());   // oldest first
    for (const p of plan) {
      const key = pieceKey(p);
      if (ahead.has(key)) continue;
      const job = writeTrip(p.theme, p.ask).catch(() => null);
      ahead.set(key, job);
      // A piece that failed isn't kept: the next visit to the home screen tries again.
      job.then((got) => { if (!got && ahead.get(key) === job) ahead.delete(key); });
    }
  }

  // The written pieces of a plan, in the plan's order: { list, themed } each, or null for one that failed.
  // `alive` says whether the caller still wants them once they arrive; if not, this gives null.
  async function collect(plan, n, alive) {
    if (!AI_URL) return plan.map(() => null);
    prepareTrip(n);
    const jobs = plan.map((p) => ahead.get(pieceKey(p)));
    const parts = await Promise.all(jobs);
    if (alive && !alive()) return null;
    plan.forEach((p, i) => { if (ahead.get(pieceKey(p)) === jobs[i]) ahead.delete(pieceKey(p)); });
    return parts;
  }

  // Built-in questions for the themes in force: football has its own, everything else shares the general bank.
  function builtIn(n) {
    if (themes.length > 1) {
      const plan = tripPlan(themes, n);
      const b = shared(plan, plan.map(() => null));
      return { prompts: b.prompts, label: b.label };
    }
    const theme = themes[0] || '';
    return isFootball(theme) ? { prompts: draw(FOOTBALL, 'seenFootball', n), label: themeLabel(theme) } : { prompts: drawPrompts(n), label: '' };
  }

  // n prompts for a trip: freshly written where possible, topped up from the bank.
  // `alive` says whether the caller still wants them once they arrive.
  // Gives { prompts, fresh, label, notice }: `label` names the theme the trip really is on, and
  // `notice` is what to tell the player when it isn't quite what was asked for.
  async function takeTrip(n, alive) {
    const plan = tripPlan(themes, n);
    const parts = await collect(plan, n, alive);
    if (!parts) return null;
    if (plan.length > 1) return shared(plan, parts);
    const want = plan[0].theme, name = themeLabel(want), got = parts[0];
    const onTheme = !want || !!(got && got.themed);
    const football = isFootball(want);
    // General questions written in place of a football trip aren't used: football has a bank of its own.
    const fresh = got && (onTheme || !football) ? got.list.slice(0, n) : [];
    if (fresh.length) remember(onTheme ? want : '', fresh.map((p) => p.q));
    const short = n - fresh.length;
    const prompts = fresh.concat(!short ? [] : football ? draw(FOOTBALL, 'seenFootball', short, fresh) : drawPrompts(short));
    const bank = football ? 'built-in football questions' : want ? 'built-in general questions' : 'built-in questions';
    let label = want && (football || (onTheme && fresh.length)) ? name : '';
    let notice = null;
    if (!AI_URL) { /* no writer to speak of: the bank is the game */ }
    else if (!got) notice = want && !football ? `The question writer is busy, so no ${name} trip could be written. Playing the ${bank}.` : `The question writer is busy. Playing the ${bank}.`;
    else if (!onTheme) notice = football ? `The question writer couldn't write a ${name} trip. Playing the ${bank}.` : `A ${name} trip couldn't be written. Playing general questions instead.`;
    else if (!fresh.length) notice = `The question writer came back empty-handed. Playing the ${bank}.`;
    else if (short && want) notice = `Only ${fresh.length} ${name} ${fresh.length === 1 ? 'question' : 'questions'} could be written. The rest are from the ${bank}.`;
    return { prompts, fresh: fresh.length, label, notice };
  }

  // A trip shared between several themes, put together from each theme's written piece.
  // A theme whose questions couldn't be written, or not enough of them, has its share made up from
  // the bank (football's own for football, the general one otherwise) and the notice names it.
  function shared(plan, parts) {
    const used = [];   // every question in the trip so far: none is dealt twice
    const groups = [], on = [], none = [], few = [];
    let fresh = 0;
    plan.forEach((p, i) => {
      const got = parts[i], football = isFootball(p.theme);
      const unused = (list) => list.filter((q) => !used.some((o) => o.id === q.id)).slice(0, p.n);
      const themed = got && got.themed ? unused(got.list) : [];
      // General questions the writer sent in place of a theme still fill its stops, except for
      // football, which has a bank of its own.
      const general = got && !got.themed && !football ? unused(got.list) : [];
      if (themed.length) remember(p.theme, themed.map((q) => q.q));
      if (general.length) remember('', general.map((q) => q.q));
      const mine = themed.concat(general);
      used.push(...mine);
      const short = p.n - mine.length;
      if (short) mine.push(...(football ? draw(FOOTBALL, 'seenFootball', short, used) : draw(PROMPTS, 'seen', short, used)));
      used.push(...mine.slice(p.n - short));
      groups.push(mine);
      fresh += p.n - short;
      if (themed.length || football) on.push(themeLabel(p.theme));
      if (themed.length < p.n) (themed.length ? few : none).push(p.theme);
    });
    const fell = plan.map((p) => p.theme).filter((t) => none.includes(t) || few.includes(t));
    let notice = null;
    if (AI_URL && fell.length) {
      const lost = fell.map(themeLabel);
      const foot = fell.filter(isFootball).length;
      const bank = foot === fell.length ? 'built-in football questions' : foot ? 'built-in football and general questions' : 'general questions';
      if (parts.every((got) => !got)) notice = `The question writer is busy, so no ${listNames(lost, 'or')} questions could be written. Playing ${bank}.`;
      else if (few.length) notice = `Not enough ${listNames(lost)} questions could be written, so the gaps are filled with ${bank}.`;
      else notice = `No ${listNames(lost, 'or')} questions could be written, so those stops are ${bank}.`;
    }
    // A theme with nothing of its own in the trip is left out of the label, and "general" says what took its place.
    const names = on.length && none.some((t) => !isFootball(t)) ? on.concat('general') : on;
    return { prompts: interleave(groups), fresh, label: tripLabel(names, LABEL_MAX), notice };
  }

  // Asks the judge about an answer that isn't listed. Gives { name, tier, typed } when it counts,
  // null when it doesn't, and undefined when the judge can't be reached.
  async function judge(p, text) {
    if (!AI_URL) return undefined;
    const key = E.tokens(text, p.drop).join('');
    if (!key) return null;
    if (!p.judged) p.judged = new Map();
    if (p.judged.has(key)) return p.judged.get(key);
    let verdict = null;
    try {
      const examples = TIERS.map((_, i) => p.answers.filter((a) => a.tier === i).slice(0, 10).map((a) => a.name));
      const out = await post('/judge', { q: p.q, note: p.note, answer: text, examples }, 8000);
      if (out.valid) verdict = { name: String(out.name || text), tier: Math.min(4, Math.max(0, Math.round(out.tier) - 1)), typed: text };
      if (verdict && out.listed && E.match(p, out.listed)) verdict.name = E.match(p, out.listed).name;
    } catch { return undefined; }
    p.judged.set(key, verdict);
    return verdict;
  }

  // Puts a judged answer on the question's list, or finds it there under another name.
  function admit(p, v, always) {
    const hit = always ? null : E.match(p, v.name);
    if (hit) return hit;
    const forms = [v.name, v.typed].filter(Boolean);
    const formTokens = forms.map((f) => E.tokens(f, p.drop));
    const keys = [...new Set(formTokens.map((t) => t.join('')))].filter((k) => k && !p.answers.some((a) => a.keys.includes(k)));
    const answer = { name: String(v.name).slice(0, 60), tier: Math.min(4, Math.max(0, v.tier | 0)), keys, formTokens, judged: true };
    p.answers.push(answer);
    return answer;
  }

  // ---------- state ----------

  const stage = $('#stage');
  let timed = store.get('timed', true);
  let trip = null;       // { prompts, results: [{ answer, points, how }], i, label }
  let ticker = 0;
  let guard = null;      // set while a convoy is running: asks before leaving it

  const blankStats = () => ({ trips: 0, best: 0, total: 0, roads: [0, 0, 0, 0, 0], missed: 0 });
  const getStats = () => ({ ...blankStats(), ...store.get('stats', {}) });

  // Questions don't repeat until the whole bank has been seen. `key` is where a bank's seen
  // list is kept; `taken` are questions already in the trip, which are never drawn again.
  function draw(bank, key, n, taken) {
    const free = bank.filter((p) => !(taken || []).some((o) => o.id === p.id));
    let seen = new Set(store.get(key, []));
    let pool = free.filter((p) => !seen.has(p.id));
    if (pool.length < n) { seen = new Set(); pool = free.slice(); }
    const picked = shuffle(pool).slice(0, n);
    for (const p of picked) seen.add(p.id);
    store.set(key, [...seen]);
    return picked;
  }
  const drawPrompts = (n) => draw(PROMPTS, 'seen', n);

  const tripScore = () => trip.results.reduce((sum, r) => sum + r.points, 0);

  // "Football trip", for a trip on a theme the player chose. An edition with a fixed theme doesn't need telling.
  const tripName = (t) => (t.label && !EDITION.lockTheme ? t.label + ' trip' : '');

  // The most a trip could score: some questions have no answer rare enough for the top roads.
  const possible = (t) => t.prompts.reduce((sum, p) => sum + TIERS[Math.max(...p.answers.map((a) => a.tier))].points, 0);

  // ---------- shared pieces ----------

  function ladder() {
    return TIERS.map((t, i) => el('li', { class: 't' + i },
      el('span', { class: 'pts', text: String(t.points) }),
      el('span', { class: 'nm', text: t.name }),
      el('span', { class: 'bl', text: t.blurb })));
  }

  function strip() {
    const road = el('div', { class: 'road', 'aria-hidden': 'true' });
    for (let i = 0; i < STOPS; i++) {
      if (i) road.append(el('span', { class: 'seg' }));
      const r = trip.results[i];
      road.append(el('span', { class: 'dot' + (r ? ' done ' + tierClass(r.answer ? r.answer.tier : null) : i === trip.i ? ' now' : '') }));
    }
    return el('div', { class: 'strip' }, road,
      el('div', { class: 'score' }, String(tripScore()), el('small', { text: 'pts' })));
  }

  // The full answer list for a stop. Lists run to hundreds, so each road shows its first
  // few answers (plus any that were picked) and unfolds on request.
  const SHOWN = 14;
  function board(p, mineIdx, pickedIdx) {
    const picked = pickedIdx || new Set();
    return el('div', { class: 'board' },
      el('p', { class: 'board-head', text: AI_URL
        ? `${p.answers.length} listed answers. Other correct answers are checked by the judge.`
        : `${p.answers.length} accepted answers` + (p.open ? ' (a long list, but this category has no fixed end)' : '') }),
      TIERS.map((t, i) => {
        const rows = p.answers.map((a, n) => ({ a, n })).filter((x) => x.a.tier === i);
        const chip = (x) => el('span', { class: 'chip' + (x.n === mineIdx ? ' mine' : picked.has(x.n) ? ' picked' : ''), text: x.a.name });
        const chips = el('div', { class: 'chips' });
        if (!rows.length) chips.append(el('span', { class: 'chip none', text: 'none' }));
        else if (rows.length <= SHOWN + 3) chips.append(...rows.map(chip));
        else {
          const chosen = rows.filter((x) => x.n === mineIdx || picked.has(x.n));
          const first = rows.filter((x) => !chosen.includes(x)).slice(0, Math.max(0, SHOWN - chosen.length));
          const rest = rows.filter((x) => !chosen.includes(x) && !first.includes(x));
          const more = el('button', { type: 'button', class: 'chip more', text: `+${rest.length} more` });
          more.addEventListener('click', () => { more.replaceWith(...rest.map(chip)); });
          chips.append(...chosen.map(chip), ...first.map(chip), more);
        }
        return el('div', { class: 'row t' + i },
          el('div', { class: 'lab' }, t.name, el('span', { text: `${t.points} pts · ${rows.length}` })),
          chips);
      }));
  }

  function show(cls, ...kids) {
    clearInterval(ticker);
    stage.className = 'stage ' + cls;
    stage.replaceChildren(...kids.flat().filter(Boolean));
    window.scrollTo({ top: 0 });
  }

  // ---------- views ----------

  function home() {
    trip = null;
    starting++;
    prepareTrip();
    const s = getStats();
    const bank = themes.length === 1 && isFootball(themes[0]) ? FOOTBALL : PROMPTS;
    show('home',
      el('div', { class: 'eyebrow', text: EDITION.copy.eyebrow || 'Unlimited trivia trips' }),
      el('h2', { text: EDITION.copy.headline || 'Take the answer less travelled.' }),
      el('p', { class: 'lede', text: (EDITION.copy.lede || 'Every stop is a broad question with dozens or hundreds of right answers. Anyone can say the obvious one. The rarer yours is, the more it scores.') + ' ' + (AI_URL
        ? 'Fresh questions are written for every trip, and a live judge checks any answer that is not on the list.'
        : `${bank.length} questions, ${bank.reduce((n, p) => n + p.answers.length, 0).toLocaleString()} answers.`) }),
      el('ul', { class: 'ladder' }, ladder()),
      themePicker(),
      el('div', { class: 'cta' },
        el('button', { type: 'button', class: 'primary', id: 'startBtn', text: 'Start a trip', onclick: startTrip }),
        el('button', { type: 'button', class: 'ghost big', id: 'convoyBtn', text: 'Play with friends', onclick: () => { if (window.BywayConvoy) BywayConvoy.open(); } })),
      el('p', { class: 'meta', text: `${STOPS} stops · ${timed ? SECONDS + ' seconds each' : 'no clock'}` + (s.trips ? ` · best ${s.best}` : '') }),
    );
    $('#startBtn').focus({ preventScroll: true });
  }

  // The theme control on the home screen: a row of ready-made themes to switch on and off, and a field
  // for the player's own, which joins the row as one more chip. A few can be chosen for one trip.
  // Themed trips are written by the relay, so without it (or in an edition with a fixed theme) there is no control.
  function themePicker() {
    if (!AI_URL || EDITION.lockTheme) return null;
    const own = el('input', {
      type: 'text', id: 'ownTheme', maxlength: '40', placeholder: 'Your own…', autocomplete: 'off',
      spellcheck: 'false', enterkeyhint: 'done', 'aria-label': 'Add your own theme',
    });
    const row = el('div', { class: 'tchips' });
    const say = el('p', { class: 'themes-say', role: 'status' });
    const full = () => { toast(`A trip takes up to ${MAX_THEMES} themes. Take one off to add another.`); };
    const toggle = (value) => {
      if (!value) setThemes([]);
      else if (themes.includes(value)) setThemes(themes.filter((t) => t !== value));
      else if (themes.length >= MAX_THEMES) full();
      else setThemes(themes.concat(value));
      paint(value);
    };
    // The row is redrawn after each change. `focus` is the chip to hand the keyboard back to.
    const paint = (focus) => {
      const mine = themes.filter((t) => !THEMES.some((x) => x[0] === t));
      const chips = THEMES.map(([value, label]) => [value, label, value ? themes.includes(value) : !themes.length, ''])
        .concat(mine.map((t) => [t, themeLabel(t), true, ' own']))
        .map(([value, label, pressed, cls]) => {
          const b = el('button', { type: 'button', class: 'tchip' + cls, text: label, 'aria-pressed': String(pressed), onclick: () => toggle(value) });
          b.value = value;
          return b;
        });
      row.replaceChildren(...chips, own);
      // A theme of the player's own that was just taken off has no chip left, so "Anything" stands in.
      if (focus != null) (chips.find((b) => b.value === focus) || chips[0]).focus({ preventScroll: true });
      const names = themes.map(themeLabel), left = MAX_THEMES - themes.length;
      const each = tripPlan(themes, STOPS).map((p) => p.n);
      say.textContent = !names.length ? `Questions on anything. Choose up to ${MAX_THEMES} themes for a trip of your own.`
        : `${listNames(names)} trip` + (names.length < 2 ? '' : each.every((n) => n === each[0]) ? `, ${each[0]} questions each` : `, ${each.join(', ').replace(/, (\d+)$/, ' and $1')} questions`)
          + (left ? `. ${left === 1 ? 'One more theme' : `Up to ${left} more themes`} can be added.` : '.');
    };
    // "change" comes on Enter and on leaving the field, so tapping Start straight after typing still counts.
    const add = () => {
      const t = cleanTheme(own.value);
      if (!t) { own.value = ''; return; }
      if (!selection(themes.concat(t)).includes(t) && themes.length >= MAX_THEMES) { full(); return; }   // the typing is kept, to add once there is room
      own.value = '';
      setThemes(themes.concat(t));
      paint();
    };
    own.addEventListener('change', add);
    own.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
    paint();
    return el('div', { class: 'themes', role: 'group', 'aria-label': 'Themes' },
      el('span', { class: 'themes-lab', text: 'Themes' }),
      row, say);
  }

  let starting = 0;   // goes up whenever a pending start should be dropped

  function begin(prompts, label) {
    starting++;
    trip = { prompts, results: [], i: 0, label: label || '' };
    ask();
  }

  async function startTrip() {
    const stock = () => { const b = builtIn(STOPS); begin(b.prompts, b.label); };
    if (!AI_URL) { stock(); return; }
    const turn = ++starting;
    trip = null;
    show('home loading',
      el('div', { class: 'eyebrow', text: 'Getting ready' }),
      el('h2', { text: themes.length ? `Writing ${listNames(themes.map(themeLabel))} questions…` : 'Writing fresh questions…' }),
      el('p', { class: 'lede', text: 'A new set is written for every trip. This can take a few seconds.' }),
      el('div', { class: 'under' },
        el('button', { type: 'button', class: 'linkish', text: 'Play the built-in questions instead', onclick: stock })));
    const got = await takeTrip(STOPS, () => turn === starting);
    if (!got) return;
    if (got.notice) toast(got.notice);
    begin(got.prompts, got.label);
  }

  function ask() {
    const p = trip.prompts[trip.i];
    const tried = [];
    const input = el('input', {
      type: 'text', id: 'answer', placeholder: 'Type an answer…', autocomplete: 'off',
      autocapitalize: 'off', spellcheck: 'false', 'aria-label': p.q, enterkeyhint: 'go',
    });
    const say = el('p', { class: 'say', role: 'status' });
    const form = el('form', { class: 'answer' }, input, el('button', { type: 'submit', class: 'primary', text: 'Lock in' }));
    const fill = el('div', { class: 'fill' });
    const secs = el('span', { class: 'secs', text: String(SECONDS) });
    const clock = timed ? el('div', { class: 'clock' }, el('div', { class: 'track' }, fill), secs) : null;

    let checking = false, expired = false;
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (checking) return;
      const text = input.value.trim();
      if (!text) return;
      let answer = E.match(p, text);
      let refused = false;
      if (!answer && AI_URL) {
        const t = trip, i = trip.i;
        checking = true;
        input.disabled = true;
        form.classList.add('checking');
        say.replaceChildren('Checking ', el('b', { text: `“${text}”` }), ' with the judge…');
        const verdict = await judge(p, text);
        if (trip !== t || t.i !== i || t.results[i]) return;   // the stop ended while we waited
        checking = false;
        input.disabled = false;
        form.classList.remove('checking');
        if (verdict) answer = admit(p, verdict);
        refused = verdict === null;
        if (!answer && expired) { settle({ answer: null, points: 0, how: 'timeout' }); return; }
        input.focus({ preventScroll: true });
      }
      if (answer) { settle({ answer, points: TIERS[answer.tier].points, how: 'answered' }); return; }
      tried.push(text);
      say.replaceChildren(el('b', { text: `“${text}”` }), refused ? " didn't get past the judge. Try another." : " isn't on the list. Try another.");
      input.value = '';
      form.classList.remove('shake');
      void form.offsetWidth;
      form.classList.add('shake');
    });

    show('ask',
      strip(),
      el('div', { class: 'eyebrow', text: `Stop ${trip.i + 1} of ${STOPS}` + (tripName(trip) ? ' · ' + tripName(trip) : '') }),
      el('h2', { text: p.q }),
      clock,
      form,
      say,
      el('div', { class: 'under' },
        el('button', { type: 'button', class: 'linkish', text: 'Quit trip', onclick: home }),
        el('button', { type: 'button', class: 'linkish', text: 'Skip this stop', onclick: () => settle({ answer: null, points: 0, how: 'skipped' }) })),
    );
    input.focus({ preventScroll: true });

    if (timed) {
      const limit = SECONDS * 1000;
      const end = performance.now() + limit;
      ticker = setInterval(() => {
        const left = end - performance.now();
        if (left <= 0) {
          // An answer with the judge when the clock runs out still gets its verdict.
          if (checking) { expired = true; fill.style.transform = 'scaleX(0)'; secs.textContent = '0'; return; }
          settle({ answer: null, points: 0, how: 'timeout' });
          return;
        }
        fill.style.transform = `scaleX(${left / limit})`;
        secs.textContent = String(Math.ceil(left / 1000));
        clock.classList.toggle('low', left < 5000);
      }, 100);
    }
  }

  function settle(result) {
    clearInterval(ticker);
    trip.results[trip.i] = result;
    reveal();
  }

  function reveal() {
    const p = trip.prompts[trip.i];
    const r = trip.results[trip.i];
    const last = trip.i === STOPS - 1;
    let verdict;
    if (r.answer) {
      const tier = TIERS[r.answer.tier];
      const commoner = E.commonerCount(p, r.answer);
      const others = p.answers.length - 1;
      verdict = el('div', { class: 'verdict ' + tierClass(r.answer.tier) },
        el('div', { class: 'big', text: '+' + r.points }),
        el('div', { class: 'what' },
          el('div', { class: 'road-name', text: tier.name }),
          el('div', { class: 'yours', text: r.answer.name }),
          el('div', { class: 'why', text: !commoner ? tier.blurb + '.' : commoner === others ? 'Rarer than every other accepted answer.' : `Rarer than ${commoner} of the ${others} other accepted answers.` })));
    } else {
      verdict = el('div', { class: 'verdict tx' },
        el('div', { class: 'big', text: '0' }),
        el('div', { class: 'what' },
          el('div', { class: 'road-name', text: 'No answer' }),
          el('div', { class: 'yours', text: r.how === 'timeout' ? 'Out of time' : 'Skipped' }),
          el('div', { class: 'why', text: 'Here is what would have counted.' })));
    }


    const nextBtn = el('button', {
      type: 'button', class: 'primary', id: 'nextBtn', text: last ? 'See the trip' : 'Next stop',
      onclick: () => { if (last) summary(); else { trip.i++; ask(); } },
    });

    show('reveal',
      strip(),
      el('div', { class: 'eyebrow', text: `Stop ${trip.i + 1} of ${STOPS}` + (tripName(trip) ? ' · ' + tripName(trip) : '') }),
      el('p', { class: 'q', text: p.q }),
      verdict,
      board(p, r.answer ? p.answers.indexOf(r.answer) : -1),
      p.note ? el('p', { class: 'note', text: p.note }) : null,
      el('div', { class: 'next' }, nextBtn),
    );
    nextBtn.focus({ preventScroll: true });
  }

  function rank(score, outOf) {
    const share = score / outOf;
    if (share >= 0.9) return 'Off the map';
    if (share >= 0.7) return 'Pathfinder';
    if (share >= 0.5) return 'Scenic router';
    if (share >= 0.25) return 'Day tripper';
    return 'Sunday driver';
  }

  function summary() {
    const score = tripScore();
    const outOf = possible(trip);
    const s = getStats();
    const isBest = score > s.best && score > 0;
    s.trips++;
    s.total += score;
    s.best = Math.max(s.best, score);
    for (const r of trip.results) { if (r.answer) s.roads[r.answer.tier]++; else s.missed++; }
    store.set('stats', s);

    prepareTrip();   // the next trip is written while this one's result is read
    const finished = trip;
    trip = { ...trip, i: STOPS };
    show('summary',
      strip(),
      el('div', { class: 'eyebrow', text: tripName(finished) ? tripName(finished) + ' complete' : 'Trip complete' }),
      el('div', { class: 'total' }, el('b', { text: String(score) }), el('span', { text: `of a possible ${outOf}` })),
      el('div', { class: 'title' }, rank(score, outOf), isBest && s.trips > 1 ? el('span', { class: 'badge', text: 'New best' }) : null),
      el('ol', { class: 'legs' }, finished.prompts.map((p, i) => {
        const r = finished.results[i];
        return el('li', { class: tierClass(r.answer ? r.answer.tier : null) },
          el('span', { class: 'lq', text: p.q }),
          el('span', { class: 'la', text: r.answer ? `${r.answer.name} · ${TIERS[r.answer.tier].name}` : r.how === 'timeout' ? 'Out of time' : 'Skipped' }),
          el('span', { class: 'lp', text: String(r.points) }));
      })),
      el('div', { class: 'cta' },
        el('button', { type: 'button', class: 'primary', id: 'againBtn', text: 'New trip', onclick: startTrip }),
        el('button', { type: 'button', class: 'ghost', text: 'Copy result', onclick: () => share(finished, score, outOf) })),
    );
    trip = null;
    $('#againBtn').focus({ preventScroll: true });
  }

  function share(t, score, outOf) {
    const marks = ['▁', '▂', '▄', '▆', '█'];
    const text = `${EDITION.title}${tripName(t) ? ' · ' + tripName(t) : ''} · ${score}/${outOf} · ${rank(score, outOf)}\n` + t.results.map((r) => (r.answer ? marks[r.answer.tier] : '·')).join(' ');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => toast('Result copied'), () => toast(text));
    } else {
      toast(text);
    }
  }

  // ---------- header controls ----------

  function paintClock() {
    const b = $('#clockBtn');
    b.textContent = timed ? `Clock: ${SECONDS}s` : 'Clock: off';
    b.setAttribute('aria-pressed', String(timed));
    b.title = timed ? 'Switch to a relaxed game with no clock' : `Switch to ${SECONDS} seconds per stop`;
  }

  $('#clockBtn').addEventListener('click', () => {
    timed = !timed;
    store.set('timed', timed);
    paintClock();
    if (guard) return;
    if (!trip) home();
    else toast(timed ? 'Clock on from the next stop' : 'Clock off from the next stop');
  });

  $('#homeBtn').addEventListener('click', () => { if (guard && !guard()) return; home(); });
  $('#helpBtn').addEventListener('click', () => $('#helpDlg').showModal());

  function showStats() {
    const s = getStats();
    $('#statGrid').replaceChildren(
      ...[[s.trips, 'Trips'], [s.best, 'Best trip'], [s.trips ? Math.round(s.total / s.trips) : '—', 'Average'], [s.roads[4], 'Uncharted finds']]
        .map(([v, k]) => el('div', null, el('b', { text: String(v) }), el('span', { text: k }))));
    const rows = [...TIERS.map((t, i) => [t.name, s.roads[i], 't' + i]), ['No answer', s.missed, 'tx']];
    const max = Math.max(1, ...rows.map((r) => r[1]));
    $('#statDist').replaceChildren(...rows.map(([label, n, cls]) => {
      const bar = el('i', { text: String(n) });
      bar.style.width = Math.max(8, 100 * n / max) + '%';
      return el('div', { class: 'bar ' + cls }, el('span', { text: label }), el('div', null, bar));
    }));
    $('#statsDlg').showModal();
  }

  $('#statsBtn').addEventListener('click', showStats);
  $('#resetBtn').addEventListener('click', () => {
    if (!confirm(`Clear your ${EDITION.title} stats and seen-question history?`)) return;
    store.set('stats', blankStats());
    store.set('seen', []);
    store.set('seenFootball', []);
    $('#statsDlg').close();
    if (!trip && !guard) home();
    toast('Stats cleared');
  });

  document.querySelectorAll('dialog').forEach((dlg) => dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); }));

  // What the convoy (multiplayer) script needs from this one.
  // A convoy can be dealt football questions too, so the bank it knows is both lists together.
  window.BywayKit = {
    el, show, toast, store, PROMPTS: PROMPTS.concat(FOOTBALL), TIERS, STOPS, tierClass, drawPrompts, home, board,
    live: !!AI_URL, takeTrip, fromRaw, judge, admit, title: EDITION.title,
    setGuard(fn) { guard = fn; },
  };

  // ---------- boot ----------

  $('#helpLadder').replaceChildren(...ladder());
  paintClock();
  home();
  if (!store.get('seenHelp', false)) {
    store.set('seenHelp', true);
    $('#helpDlg').showModal();
  }
})();
