import { createFanoutHandoff } from 'fastly:fanout';
import { SecretStore } from 'fastly:secret-store';
import { ConfigStore } from 'fastly:config-store';
import { KVStore } from 'fastly:kv-store';
import { env } from 'fastly:env';
import { includeBytes } from 'fastly:experimental';

const htmlContent = includeBytes('./src/index.html');
const faviconBytes = includeBytes('./assets/favicon.ico');

const KV = {
  games: { store: 'games', key: 'all_games', empty: {} },
  odds: { store: 'odds', key: 'all_odds', empty: {} },
  user_bets: { store: 'user_bets', key: 'all_user_bets', empty: [] },
};

async function readKV(name) {
  const { store, key, empty } = KV[name];
  const entry = await new KVStore(store).get(key);
  if (!entry) return empty;
  return JSON.parse(await entry.text());
}

async function writeKV(name, value) {
  const { store, key } = KV[name];
  await new KVStore(store).put(key, JSON.stringify(value));
}

function readTeams() {
  const raw = new ConfigStore('teams').get('all_teams');
  return raw ? JSON.parse(raw) : {};
}

async function getFullState() {
  const [games, odds, user_bets] = await Promise.all([
    readKV('games'),
    readKV('odds'),
    readKV('user_bets'),
  ]);
  return { teams: readTeams(), games, odds, user_bets };
}

// Embed the channel name in the wire payload so the client can show which
// Fanout channel each push arrived on (SSE itself doesn't carry that).
async function publishFanout(channel, data) {
  const local = isLocal();

  let apiKey = 'local-dummy-key';
  const secret = await new SecretStore('fanout_secrets').get('fastly_api_key');
  if (secret) apiKey = secret.plaintext();

  const publishUrl = local
    ? 'http://127.0.0.1:5561/publish/'
    : `https://api.fastly.com/service/${env('FASTLY_SERVICE_ID')}/publish/`;
  const backend = local ? 'pushpin_publish' : 'fastly_api';

  const payload = { _channel: channel, ...data };
  const body = JSON.stringify({
    items: [{
      channel,
      formats: { 'http-stream': { content: `data: ${JSON.stringify(payload)}\n\n` } },
    }],
  });

  const t0 = Date.now();
  const res = await fetch(publishUrl, {
    method: 'POST',
    headers: { 'Fastly-Key': apiKey, 'Content-Type': 'application/json' },
    body,
    backend,
  });
  return { ok: res.ok, ms: Date.now() - t0 };
}

// Activity events stay on `global` so the Behind-the-Scenes view captures
// every handler invocation regardless of which game/user channel the data
// event itself targeted.
async function publishActivity(info) {
  await publishFanout('global', { type: 'activity', ts: Date.now(), ...info });
}

// Error-path shortcut: publish the activity trace for an error response
// (publishMs is always 0 because nothing was broadcast) and return the
// HTTP response in one shot. Cuts the repeated 6-line block at every
// validation/not-found site.
async function fail(endpoint, status, detail, body, t0) {
  await publishActivity({
    endpoint, method: 'POST', status,
    totalMs: Date.now() - t0, publishMs: 0,
    detail,
  });
  return new Response(body, { status });
}

function getUserId(request) {
  const fromHeader = request.headers.get('X-User-Id');
  return (fromHeader && /^[a-zA-Z0-9_-]{1,64}$/.test(fromHeader)) ? fromHeader : 'anonymous';
}

// Channel-name guard. SSE consumers can subscribe to anything they ask for,
// so reject anything that's not a known safe shape before handing to Pushpin.
const CHANNEL_RE = /^(global|game-[A-Za-z0-9_-]{1,32}|user-[A-Za-z0-9_-]{1,64})$/;

// Lock the API to our own page so this service can't be used as a
// general-purpose KV/Fanout backend by other websites. Browsers send Origin on
// cross-origin requests and Referer on same-origin; curl/scripts can spoof
// either, so this is defense-in-depth alongside the channel allow-list and
// input validation below — not bulletproof on its own. Production should layer
// edge rate limiting and admin auth on top.
const ALLOWED_ORIGINS = new Set([
  'http://127.0.0.1:7676',
  'http://localhost:7676',
  'https://fastly-fanout-sports-betting.edgecompute.app',
]);

function isAllowedOrigin(request) {
  // Local dev with neither header set is the README's curl smoke-test path —
  // allow it so the documented examples keep working.
  const origin = request.headers.get('Origin');
  const referer = request.headers.get('Referer');
  if (isLocal() && !origin && !referer) return true;
  if (origin && ALLOWED_ORIGINS.has(origin)) return true;
  if (referer) {
    try {
      const u = new URL(referer);
      if (ALLOWED_ORIGINS.has(`${u.protocol}//${u.host}`)) return true;
    } catch {}
  }
  return false;
}

// Tight regexes for the shapes the app actually uses, so a caller can't
// inject weird IDs or arbitrarily long strings into KV.
const ID_RE   = /^[A-Za-z0-9_-]{1,32}$/;
const LINE_RE = /^[+-]?\d{1,6}(?:\.\d{1,2})?$/;
const MAX_WAGER = 1_000_000;
const MAX_USER_BETS = 10;

function seedGames() {
  const now = Date.now();
  return {
    G1: { id: 'G1', home: 'T1', away: 'T2', startTime: now - 3600000, score: '2 - 1', status: 'Live' },
    G2: { id: 'G2', home: 'T3', away: 'T4', startTime: now + 7200000, score: '0 - 0', status: 'Upcoming' },
    G3: { id: 'G3', home: 'T1', away: 'T3', startTime: now - 86400000, score: '3 - 2', status: 'Final' },
  };
}

function seedOdds() {
  return {
    G1: [
      { id: 'O1', type: 'Win', team: 'T1', line: '-150' },
      { id: 'O2', type: 'Win', team: 'T2', line: '+200' },
      { id: 'O3', type: 'Draw', team: null, line: '+110' },
    ],
    G2: [
      { id: 'O4', type: 'Win', team: 'T3', line: '-110' },
      { id: 'O5', type: 'Win', team: 'T4', line: '-110' },
      { id: 'O6', type: 'Draw', team: null, line: '+250' },
    ],
  };
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });

// FASTLY_HOSTNAME is the canonical local-vs-prod signal under Viceroy
// (always "localhost" locally; the POP hostname in production).
function isLocal() {
  return env('FASTLY_HOSTNAME') === 'localhost';
}

// Local dev convenience: when the CLI's in-memory KV is empty (every restart),
// auto-populate so the demo is usable without clicking "Seed Data" first.
// Disabled in cloud — production data lifecycle stays explicit.
async function maybeAutoSeed() {
  if (!isLocal()) return;
  const games = await readKV('games');
  if (Object.keys(games).length > 0) return;
  await Promise.all([
    writeKV('games', seedGames()),
    writeKV('odds', seedOdds()),
    writeKV('user_bets', []),
  ]);
}

export async function handleRequest(event) {
  try {
    return await routeRequest(event);
  } catch (err) {
    const detail = (err && (err.stack || err.message)) || String(err);
    console.error('handleRequest failed:', detail);
    return new Response(
      JSON.stringify({ error: 'handler_threw', detail }),
      { status: 500, headers: { 'content-type': 'application/json' } },
    );
  }
}

async function routeRequest(event) {
  const url = new URL(event.request.url);
  const { request } = event;

  if (url.pathname === '/') {
    return new Response(htmlContent, {
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  }

  if (url.pathname === '/favicon.ico') {
    return new Response(faviconBytes, {
      headers: {
        'content-type': 'image/x-icon',
        'cache-control': 'public, max-age=86400',
      },
    });
  }

  // Lock anything that touches KV / Config / Fanout to requests from our own
  // page. Pushpin's internal callback to /stream carries Grip-Sig and is exempt
  // (it never has an Origin/Referer header).
  const isStreamCallback = url.pathname === '/stream' && request.headers.get('Grip-Sig') !== null;
  const guarded = !isStreamCallback && (url.pathname.startsWith('/api/') || url.pathname === '/stream');
  if (guarded && !isAllowedOrigin(request)) {
    return new Response('Forbidden', { status: 403 });
  }

  if (url.pathname === '/stream') {
    if (request.headers.get('Grip-Sig') === null) {
      return createFanoutHandoff(request, 'self');
    }
    // Accept either ?channels=a,b,c (multi) or ?channel=a (single, legacy).
    const raw = url.searchParams.get('channels') || url.searchParams.get('channel') || 'global';
    const channels = raw
      .split(',')
      .map(c => c.trim())
      .filter(c => CHANNEL_RE.test(c));
    if (channels.length === 0) channels.push('global');
    return new Response(null, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
        'Grip-Hold': 'stream',
        'Grip-Channel': channels.join(', '),
      },
    });
  }

  if (url.pathname === '/api/data') {
    await maybeAutoSeed();
    const userId = getUserId(request);
    const full = await getFullState();
    // Per-user ledger: only the requesting user sees their own bets.
    full.user_bets = (full.user_bets || []).filter(b => b.userId === userId);
    return json(full);
  }

  if (url.pathname === '/api/seed' && request.method === 'POST') {
    const t0 = Date.now();
    await Promise.all([
      writeKV('games', seedGames()),
      writeKV('odds', seedOdds()),
      writeKV('user_bets', []),
    ]);
    const pub = await publishFanout('global', { type: 'seed', data: await getFullState() });
    await publishActivity({
      endpoint: '/api/seed', method: 'POST', status: 200,
      totalMs: Date.now() - t0, publishMs: pub.ms,
      detail: 'Wrote 3 KV entries; broadcast full state',
    });
    return json({ success: true });
  }

  if (url.pathname === '/api/clear' && request.method === 'POST') {
    const t0 = Date.now();
    await Promise.all([
      writeKV('games', {}),
      writeKV('odds', {}),
      writeKV('user_bets', []),
    ]);
    const pub = await publishFanout('global', { type: 'clear' });
    await publishActivity({
      endpoint: '/api/clear', method: 'POST', status: 200,
      totalMs: Date.now() - t0, publishMs: pub.ms,
      detail: 'Emptied games/odds/user_bets',
    });
    return json({ success: true });
  }

  if (url.pathname === '/api/odds' && request.method === 'POST') {
    const t0 = Date.now();
    const { gameId, oddId, newLine } = await request.json();
    if (!ID_RE.test(gameId || '') || !ID_RE.test(oddId || '') || typeof newLine !== 'string' || !LINE_RE.test(newLine)) {
      return fail('/api/odds', 400, 'invalid gameId/oddId/newLine', 'Bad Request', t0);
    }
    const odds = await readKV('odds');
    const odd = odds[gameId]?.find(o => o.id === oddId);
    if (!odd) {
      return fail('/api/odds', 404, `${gameId}/${oddId} not found`, 'Not Found', t0);
    }
    odd.line = newLine;
    await writeKV('odds', odds);
    // Odds movements only matter to bettors watching this game.
    const pub = await publishFanout(`game-${gameId}`, { type: 'odd_update', gameId, oddId, newLine });
    await publishActivity({
      endpoint: '/api/odds', method: 'POST', status: 200,
      totalMs: Date.now() - t0, publishMs: pub.ms,
      detail: `${gameId}/${oddId} → ${newLine} (channel game-${gameId})`,
    });
    return json({ success: true });
  }

  if (url.pathname === '/api/score' && request.method === 'POST') {
    const t0 = Date.now();
    const { gameId, home, away } = await request.json();
    if (!ID_RE.test(gameId || '')) {
      return fail('/api/score', 400, 'invalid gameId', 'Bad Request', t0);
    }
    const games = await readKV('games');
    const game = games[gameId];
    if (!game) {
      return fail('/api/score', 404, `${gameId} not found`, 'Not Found', t0);
    }
    if (game.status !== 'Live') {
      return fail('/api/score', 400, `${gameId} is ${game.status}, not Live`, 'Only live games can be updated', t0);
    }
    if (!Number.isInteger(home) || !Number.isInteger(away) || home < 0 || away < 0) {
      return fail('/api/score', 400, 'invalid score payload', 'Scores must be non-negative integers', t0);
    }
    const score = `${home} - ${away}`;
    game.score = score;
    await writeKV('games', games);
    // Score changes only matter to bettors watching this game.
    const pub = await publishFanout(`game-${gameId}`, { type: 'score_update', gameId, score });
    await publishActivity({
      endpoint: '/api/score', method: 'POST', status: 200,
      totalMs: Date.now() - t0, publishMs: pub.ms,
      detail: `${gameId} → ${score} (channel game-${gameId})`,
    });
    return json({ success: true });
  }

  if (url.pathname === '/api/bet' && request.method === 'POST') {
    const t0 = Date.now();
    const userId = getUserId(request);
    const { gameId, oddId, amount } = await request.json();
    if (
      !ID_RE.test(gameId || '') ||
      !ID_RE.test(oddId || '') ||
      typeof amount !== 'number' ||
      !Number.isFinite(amount) ||
      amount <= 0 ||
      amount > MAX_WAGER
    ) {
      return fail('/api/bet', 400, 'invalid gameId/oddId/amount', 'Bad Request', t0);
    }
    const odds = await readKV('odds');
    const odd = odds[gameId]?.find(o => o.id === oddId);
    if (!odd) {
      return fail('/api/bet', 404, `${gameId}/${oddId} not found`, 'Not Found', t0);
    }

    // Snapshot the odd at placement time — later odds changes must not
    // retroactively reprice this bet. The bet is tagged with userId so
    // /api/data can filter the ledger per-user.
    const bet = {
      id: 'B' + Math.random().toString(36).slice(2, 11),
      userId,
      gameId,
      oddId,
      amount,
      timestamp: Date.now(),
      type: odd.type,
      team: odd.team,
      line: odd.line,
    };

    const bets = await readKV('user_bets');
    bets.unshift(bet);
    // Per-user cap so a single (anonymous) user can't unbounded-fill KV.
    // Other users' bets stay intact; only this user's oldest entries are
    // trimmed from the tail.
    let userCount = 0;
    for (let i = 0; i < bets.length; i++) if (bets[i].userId === userId) userCount++;
    if (userCount > MAX_USER_BETS) {
      let toDrop = userCount - MAX_USER_BETS;
      for (let i = bets.length - 1; i >= 0 && toDrop > 0; i--) {
        if (bets[i].userId === userId) {
          bets.splice(i, 1);
          toDrop--;
        }
      }
    }
    await writeKV('user_bets', bets);
    // Bet confirmations are private — only the placing user's tab sees them.
    const pub = await publishFanout(`user-${userId}`, { type: 'new_bet', bet });
    await publishActivity({
      endpoint: '/api/bet', method: 'POST', status: 200,
      totalMs: Date.now() - t0, publishMs: pub.ms,
      detail: `$${amount} on ${gameId}/${oddId} @ ${odd.line} (channel user-${userId})`,
    });
    return json({ success: true, bet });
  }

  return new Response('Not Found', { status: 404 });
}
