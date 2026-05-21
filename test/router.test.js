import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('fastly:fanout', () => ({
  createFanoutHandoff: vi.fn((req, backend) => {
    return new Response('Mock Fanout Handoff to ' + backend, { status: 200 });
  }),
}));

vi.mock('fastly:secret-store', () => ({
  SecretStore: class {
    constructor(name) { this.name = name; }
    async get(key) {
      if (key === 'fastly_api_key') return { plaintext: () => 'mock-api-key' };
      return null;
    }
  },
}));

const teamsData = {
  T1: { id: 'T1', name: 'Fastly FC', location: 'San Francisco' },
  T2: { id: 'T2', name: 'Edge United', location: 'London' },
};

vi.mock('fastly:config-store', () => ({
  ConfigStore: class {
    constructor(name) { this.name = name; }
    get(key) {
      if (this.name === 'teams' && key === 'all_teams') return JSON.stringify(teamsData);
      return null;
    }
  },
}));

const kvStore = new Map();
vi.mock('fastly:kv-store', () => ({
  KVStore: class {
    constructor(name) { this.name = name; }
    async get(key) {
      const data = kvStore.get(`${this.name}:${key}`);
      if (data === undefined) return null;
      return { text: async () => data };
    }
    async put(key, value) {
      kvStore.set(`${this.name}:${key}`, value);
    }
  },
}));

vi.mock('fastly:env', () => ({
  env: vi.fn((name) => (name === 'FASTLY_HOSTNAME' ? 'localhost' : '')),
}));

vi.mock('fastly:experimental', () => ({
  includeBytes: vi.fn(() => new Uint8Array([104, 116, 109, 108])),
}));

global.fetch = vi.fn(async () => ({ ok: true, status: 200 }));

const { handleRequest } = await import('../src/router.js');

const post = (path, body, extraHeaders = {}) =>
  handleRequest({
    request: new Request(`http://localhost${path}`, {
      method: 'POST',
      body: body ? JSON.stringify(body) : undefined,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...extraHeaders,
      },
    }),
  });

const get = (path, extraHeaders = {}) =>
  handleRequest({
    request: new Request(`http://localhost${path}`, { headers: extraHeaders }),
  });

describe('Router', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    kvStore.clear();
  });

  it('GET / serves HTML', async () => {
    const res = await handleRequest({ request: new Request('http://localhost/') });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
  });

  it('GET /favicon.ico serves bytes with image/x-icon content type', async () => {
    const res = await handleRequest({ request: new Request('http://localhost/favicon.ico') });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/x-icon');
    expect(res.headers.get('cache-control')).toContain('max-age=86400');
  });

  it('GET /stream without Grip-Sig returns Fanout handoff', async () => {
    const res = await handleRequest({ request: new Request('http://localhost/stream') });
    expect(await res.text()).toBe('Mock Fanout Handoff to self');
  });

  it('GET /stream with Grip-Sig returns GRIP stream headers', async () => {
    const res = await handleRequest({
      request: new Request('http://localhost/stream?channel=game-G1', {
        headers: { 'Grip-Sig': 'mock-sig' },
      }),
    });
    expect(res.headers.get('Content-Type')).toBe('text/event-stream');
    expect(res.headers.get('Grip-Hold')).toBe('stream');
    expect(res.headers.get('Grip-Channel')).toBe('game-G1');
  });

  it('GET /stream supports multi-channel subscription via ?channels=', async () => {
    const res = await handleRequest({
      request: new Request('http://localhost/stream?channels=global,game-G1,user-u-abc', {
        headers: { 'Grip-Sig': 'mock-sig' },
      }),
    });
    expect(res.headers.get('Grip-Channel')).toBe('global, game-G1, user-u-abc');
  });

  it('GET /stream filters out channel names that do not match the allow-list', async () => {
    const res = await handleRequest({
      request: new Request('http://localhost/stream?channels=global,evil/*,game-G1', {
        headers: { 'Grip-Sig': 'mock-sig' },
      }),
    });
    expect(res.headers.get('Grip-Channel')).toBe('global, game-G1');
  });

  it('GET /api/data reads teams from Config Store and auto-seeds dynamic state locally', async () => {
    const res = await handleRequest({ request: new Request('http://localhost/api/data') });
    const body = await res.json();
    expect(body.teams).toEqual(teamsData);
    expect(Object.keys(body.games).sort()).toEqual(['G1', 'G2', 'G3']);
    expect(body.games.G1.status).toBe('Live');
    expect(body.games.G2.status).toBe('Upcoming');
    expect(body.games.G3.status).toBe('Final');
    expect(body.odds.G1).toHaveLength(3);
    expect(body.user_bets).toEqual([]);
  });

  it('GET /api/data is a no-op auto-seed when games already exist', async () => {
    await post('/api/seed');
    const before = JSON.parse(kvStore.get('games:all_games'));
    await handleRequest({ request: new Request('http://localhost/api/data') });
    const after = JSON.parse(kvStore.get('games:all_games'));
    expect(after).toEqual(before);
  });

  it('POST /api/seed writes games + odds + user_bets to KV and publishes', async () => {
    const res = await post('/api/seed');
    expect(res.status).toBe(200);

    const games = JSON.parse(kvStore.get('games:all_games'));
    const odds = JSON.parse(kvStore.get('odds:all_odds'));
    const bets = JSON.parse(kvStore.get('user_bets:all_user_bets'));
    expect(Object.keys(games).sort()).toEqual(['G1', 'G2', 'G3']);
    expect(odds.G1).toHaveLength(3);
    expect(bets).toEqual([]);

    // 2 publishes per successful write: the data event + the activity trace
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(global.fetch.mock.calls[0][0]).toBe('http://127.0.0.1:5561/publish/');
    const activityBody = JSON.parse(global.fetch.mock.calls[1][1].body);
    expect(activityBody.items[0].formats['http-stream'].content).toContain('"type":"activity"');
    expect(activityBody.items[0].formats['http-stream'].content).toContain('/api/seed');
  });

  it('POST /api/odds reads from KV, updates the line, and writes back', async () => {
    await post('/api/seed');
    global.fetch.mockClear();

    const res = await post('/api/odds', { gameId: 'G1', oddId: 'O1', newLine: '+500' });
    expect(res.status).toBe(200);

    const odds = JSON.parse(kvStore.get('odds:all_odds'));
    expect(odds.G1.find(o => o.id === 'O1').line).toBe('+500');

    const publishBody = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(publishBody.items[0].formats['http-stream'].content).toContain('+500');
  });

  it('POST /api/odds returns 404 when the odd does not exist', async () => {
    await post('/api/seed');
    const res = await post('/api/odds', { gameId: 'G1', oddId: 'NOPE', newLine: '+100' });
    expect(res.status).toBe(404);
  });

  it('POST /api/bet appends to the user_bets KV entry and publishes', async () => {
    await post('/api/seed');
    global.fetch.mockClear();

    const res = await post('/api/bet', { gameId: 'G1', oddId: 'O1', amount: 100 });
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.bet.amount).toBe(100);
    // Snapshot fields locked at placement time
    expect(body.bet.type).toBe('Win');
    expect(body.bet.team).toBe('T1');
    expect(body.bet.line).toBe('-150');

    const bets = JSON.parse(kvStore.get('user_bets:all_user_bets'));
    expect(bets).toHaveLength(1);
    expect(bets[0].line).toBe('-150');
  });

  it('POST /api/bet locks the line — later odds changes do not repricing existing bets', async () => {
    await post('/api/seed');
    await post('/api/bet', { gameId: 'G1', oddId: 'O1', amount: 100 });
    await post('/api/odds', { gameId: 'G1', oddId: 'O1', newLine: '+999' });

    const bets = JSON.parse(kvStore.get('user_bets:all_user_bets'));
    expect(bets[0].line).toBe('-150');

    const odds = JSON.parse(kvStore.get('odds:all_odds'));
    expect(odds.G1.find(o => o.id === 'O1').line).toBe('+999');
  });

  it('POST /api/bet returns 404 for an unknown odd', async () => {
    await post('/api/seed');
    const res = await post('/api/bet', { gameId: 'G1', oddId: 'NOPE', amount: 100 });
    expect(res.status).toBe(404);
  });

  it('POST /api/score updates a live game score and publishes', async () => {
    await post('/api/seed');
    global.fetch.mockClear();

    const res = await post('/api/score', { gameId: 'G1', home: 3, away: 1 });
    expect(res.status).toBe(200);

    const games = JSON.parse(kvStore.get('games:all_games'));
    expect(games.G1.score).toBe('3 - 1');

    const publishBody = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(publishBody.items[0].formats['http-stream'].content).toContain('score_update');
    expect(publishBody.items[0].formats['http-stream'].content).toContain('3 - 1');
  });

  it('POST /api/score returns 404 for an unknown game', async () => {
    await post('/api/seed');
    const res = await post('/api/score', { gameId: 'NOPE', home: 9, away: 9 });
    expect(res.status).toBe(404);
  });

  it('POST /api/score returns 400 for an Upcoming game', async () => {
    await post('/api/seed');
    const res = await post('/api/score', { gameId: 'G2', home: 1, away: 0 });
    expect(res.status).toBe(400);
    // KV unchanged
    const games = JSON.parse(kvStore.get('games:all_games'));
    expect(games.G2.score).toBe('0 - 0');
  });

  it('POST /api/score returns 400 for a Final game', async () => {
    await post('/api/seed');
    const res = await post('/api/score', { gameId: 'G3', home: 5, away: 5 });
    expect(res.status).toBe(400);
  });

  it('POST /api/score returns 400 for non-integer or negative scores', async () => {
    await post('/api/seed');
    for (const body of [
      { gameId: 'G1', home: 1.5, away: 0 },
      { gameId: 'G1', home: -1, away: 0 },
      { gameId: 'G1', home: '1', away: 0 },
    ]) {
      const res = await post('/api/score', body);
      expect(res.status).toBe(400);
    }
  });

  it('POST /api/clear empties dynamic KV entries', async () => {
    await post('/api/seed');
    const res = await post('/api/clear');
    expect(res.status).toBe(200);
    expect(JSON.parse(kvStore.get('games:all_games'))).toEqual({});
    expect(JSON.parse(kvStore.get('odds:all_odds'))).toEqual({});
    expect(JSON.parse(kvStore.get('user_bets:all_user_bets'))).toEqual([]);
  });

  it('POST /api/odds publishes to the per-game Fanout channel', async () => {
    await post('/api/seed');
    global.fetch.mockClear();
    await post('/api/odds', { gameId: 'G1', oddId: 'O1', newLine: '+500' });
    const publishBody = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(publishBody.items[0].channel).toBe('game-G1');
  });

  it('POST /api/score publishes to the per-game Fanout channel', async () => {
    await post('/api/seed');
    global.fetch.mockClear();
    await post('/api/score', { gameId: 'G1', home: 4, away: 2 });
    const publishBody = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(publishBody.items[0].channel).toBe('game-G1');
  });

  it('POST /api/bet publishes to the per-user Fanout channel', async () => {
    await post('/api/seed');
    global.fetch.mockClear();
    await post('/api/bet', { gameId: 'G1', oddId: 'O1', amount: 100 }, { 'X-User-Id': 'u-abc' });
    const publishBody = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(publishBody.items[0].channel).toBe('user-u-abc');
  });

  it('GET /api/data only returns the requesting user\'s bets', async () => {
    await post('/api/seed');
    await post('/api/bet', { gameId: 'G1', oddId: 'O1', amount: 50 }, { 'X-User-Id': 'u-alice' });
    await post('/api/bet', { gameId: 'G1', oddId: 'O2', amount: 75 }, { 'X-User-Id': 'u-bob' });

    const aliceRes = await get('/api/data', { 'X-User-Id': 'u-alice' });
    const aliceBody = await aliceRes.json();
    expect(aliceBody.user_bets).toHaveLength(1);
    expect(aliceBody.user_bets[0].userId).toBe('u-alice');
    expect(aliceBody.user_bets[0].amount).toBe(50);

    const bobRes = await get('/api/data', { 'X-User-Id': 'u-bob' });
    const bobBody = await bobRes.json();
    expect(bobBody.user_bets).toHaveLength(1);
    expect(bobBody.user_bets[0].userId).toBe('u-bob');
  });

  it('POST /api/bet enforces per-user cap (oldest entries for that user are dropped)', async () => {
    await post('/api/seed');
    // The ledger convention is newest-first (unshift), so seed B9 at the
    // front and B0 at the tail — B0 is the oldest and should be evicted.
    const seedBets = [];
    for (let i = 9; i >= 0; i--) {
      seedBets.push({ id: `B${i}`, userId: 'u-spammer', gameId: 'G1', oddId: 'O1', amount: 1, timestamp: i });
    }
    kvStore.set('user_bets:all_user_bets', JSON.stringify(seedBets));

    await post('/api/bet', { gameId: 'G1', oddId: 'O1', amount: 999 }, { 'X-User-Id': 'u-spammer' });
    const after = JSON.parse(kvStore.get('user_bets:all_user_bets'));
    const spammerBets = after.filter(b => b.userId === 'u-spammer');
    expect(spammerBets).toHaveLength(10);
    // Newest bet is at index 0
    expect(after[0].amount).toBe(999);
    // Oldest seeded bet (B0) is gone
    expect(spammerBets.find(b => b.id === 'B0')).toBeUndefined();
  });

  it('POST /api/odds returns 400 for malformed inputs', async () => {
    await post('/api/seed');
    for (const body of [
      { gameId: 'has spaces', oddId: 'O1', newLine: '+100' },
      { gameId: 'G1', oddId: 'O1', newLine: 'not-a-line' },
      { gameId: 'G1', oddId: '../../etc/passwd', newLine: '+100' },
    ]) {
      const res = await post('/api/odds', body);
      expect(res.status).toBe(400);
    }
  });

  it('POST /api/bet returns 400 for malformed inputs', async () => {
    await post('/api/seed');
    for (const body of [
      { gameId: 'G1', oddId: 'O1', amount: -1 },
      { gameId: 'G1', oddId: 'O1', amount: 0 },
      { gameId: 'G1', oddId: 'O1', amount: 9_999_999 },
      { gameId: 'G1', oddId: 'O1', amount: '100' },
      { gameId: 'G1', oddId: 'O1', amount: NaN },
      { gameId: 'invalid/id', oddId: 'O1', amount: 50 },
    ]) {
      const res = await post('/api/bet', body);
      expect(res.status).toBe(400);
    }
  });

  it('POST /api/score returns 400 for a malformed gameId', async () => {
    await post('/api/seed');
    const res = await post('/api/score', { gameId: '../oops', home: 1, away: 0 });
    expect(res.status).toBe(400);
  });

  it('rejects /api/* requests from a disallowed Origin with 403', async () => {
    await post('/api/seed');
    const res = await post('/api/bet',
      { gameId: 'G1', oddId: 'O1', amount: 100 },
      { 'Origin': 'https://attacker.example' });
    expect(res.status).toBe(403);
  });

  it('allows /api/* requests from the production edgecompute Origin', async () => {
    await post('/api/seed');
    const res = await post('/api/bet',
      { gameId: 'G1', oddId: 'O1', amount: 100 },
      { 'Origin': 'https://fastly-fanout-sports-betting.edgecompute.app' });
    expect(res.status).toBe(200);
  });

  it('rejects /stream browser hits from a disallowed Origin with 403', async () => {
    const res = await get('/stream', { 'Origin': 'https://attacker.example' });
    expect(res.status).toBe(403);
  });

  it('allows /stream Pushpin callback (Grip-Sig) without an Origin header', async () => {
    const res = await get('/stream?channel=global', { 'Grip-Sig': 'mock-sig' });
    expect(res.status).toBe(200);
    expect(res.headers.get('Grip-Channel')).toBe('global');
  });
});
