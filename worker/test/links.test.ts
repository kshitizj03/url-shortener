import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { pruneLimits, recheckLinks } from '../src/index';
import { parseUserAgent, randomSlug, rateLimitKey } from '../src/lib';

const ORIGIN = 'https://sho.rt';
const HOUR_MS = 3_600_000;
const SLUG_7 = /^[0-9a-zA-Z]{7}$/;
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36';
const EDGE = `${CHROME} Edg/141.0`;
const IPHONE_SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

let ipCounter = 0;
const freshIp = () => `10.0.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

type CallOpts = { ip?: string; env?: Partial<Env> };

/** Calls the Worker and waits for waitUntil work (click inserts, cache puts) to finish. */
async function call(path: string, init: RequestInit = {}, opts: CallOpts = {}) {
  const headers = new Headers(init.headers);
  headers.set('CF-Connecting-IP', opts.ip ?? freshIp());
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(ORIGIN + path, { ...init, headers, redirect: 'manual' }), { ...env, ...opts.env }, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const post = (body: unknown) => ({ method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
const create = (body: unknown, opts?: CallOpts) => call('/api/links', post(body), opts);

async function createOk(body: object = { url: 'https://example.com/a/long/path?x=1' }) {
  const res = await create(body);
  expect(res.status).toBe(201);
  return res.json<{ slug: string; shortUrl: string; url: string; manageToken: string; expiresAt: string | null }>();
}

const auth = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } });
const errorOf = async (res: Response) => (await res.json<{ error: string }>()).error;

afterEach(() => vi.restoreAllMocks());

describe('slugs', () => {
  it('are 7 chars of base62, with a token and short URL', async () => {
    const link = await createOk();
    expect(link.slug).toMatch(SLUG_7);
    expect(link.shortUrl).toBe(`${ORIGIN}/${link.slug}`);
    expect(link.manageToken.length).toBeGreaterThanOrEqual(43);
  });

  it('are not sequential', async () => {
    const a = await createOk();
    const b = await createOk();
    expect(a.slug.slice(0, 6)).not.toBe(b.slug.slice(0, 6));
  });

  it('are case-sensitive: a wrong-case visit is a 404', async () => {
    const link = await createOk({ url: 'https://example.com', slug: 'aBc123x' });
    expect((await call(`/${link.slug}`)).status).toBe(302);
    expect((await call('/ABC123X')).status).toBe(404);
  });

  it('cannot be registered as a case variant of an existing slug', async () => {
    expect((await createOk({ url: 'https://example.com', slug: 'my-launch' })).slug).toBe('my-launch');
    const res = await create({ url: 'https://evil.example', slug: 'MY-LAUNCH' });
    expect(res.status).toBe(409);
    expect((await call('/MY-LAUNCH')).status).toBe(404); // never someone else's link

    const random = await createOk();
    const swapped = [...random.slug].map((ch) => (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase())).join('');
    expect((await create({ url: 'https://evil.example', slug: swapped })).status).toBe(409);
  });

  it('grow one character when the 7-char attempts collide', async () => {
    // Force every 7-char draw to the same slug: the first link takes it, the next link
    // collides three times and must fall back to 8 chars. (A 7-char slug draws 14 bytes.)
    const values = vi.spyOn(crypto, 'getRandomValues');
    values.mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
      const bytes = array as unknown as Uint8Array;
      if (bytes.length === 14) bytes.fill(0);
      else for (let i = 0; i < bytes.length; i++) bytes[i] = i; // tokens and 8-char slugs
      return array;
    });
    const first = await createOk();
    expect(first.slug).toBe('0000000');
    const second = await createOk();
    expect(second.slug).toHaveLength(8);
  });
});

describe('create validation', () => {
  it.each([
    [{ url: 'javascript:alert(1)' }, 'http'],
    [{ url: 'ftp://example.com/file' }, 'http'],
    [{ url: 'not a url' }, 'http'],
    [{ url: `https://example.com/${'a'.repeat(2100)}` }, 'too long'],
    [{ url: `${ORIGIN}/abc1234` }, 'this shortener'],
    [{ url: 'https://paypal.com@evil.example/login' }, 'credentials'],
    [{ url: 'http://192.168.1.1/admin' }, 'raw IP'],
    [{ url: 'http://[::1]:8080/' }, 'raw IP'],
    [{ url: 'http://localhost:3000/' }, 'public domain'],
    [{ url: 'http://intranet/wiki' }, 'public domain'],
    [{ url: 'http://localhost./' }, 'public domain'],
    [{ url: 'http://router.local./admin' }, 'public domain'],
    [{ url: `${ORIGIN}./abc1234` }, 'this shortener'],
    [{ url: `${ORIGIN}:8443/abc1234` }, 'this shortener'],
    [{ url: 'http://router.home.arpa/' }, 'public domain'],
    [{ url: 'http://nas.localdomain/' }, 'public domain'],
    [{ url: `${ORIGIN}../abc1234` }, 'this shortener'],
    [{ url: 'https://example.com', slug: 'API' }, 'reserved'],
    [{ url: 'https://example.com', slug: 'a b' }, 'slug'],
    [{ url: 'https://example.com', expiresAt: '2001-01-01T00:00:00Z' }, 'future'],
  ])('rejects %j', async (body, message) => {
    const res = await create(body);
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toContain(message);
  });

  it('stores the normalized URL: Unicode hosts become punycode', async () => {
    expect((await createOk({ url: 'https://bücher.example/Straße' })).url).toBe('https://xn--bcher-kva.example/Stra%C3%9Fe');
  });

  it('rejects oversized bodies with 413', async () => {
    const res = await create({ url: 'https://example.com', pad: 'x'.repeat(10_000) });
    expect(res.status).toBe(413);
  });

  it('answers broken JSON with 400: it is the client\'s mistake, not a server error', async () => {
    const res = await create('{"url": "https://example.com"');
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toContain('JSON');
  });

  it('refuses to run without IP_SALT instead of hashing IPs with a guessable salt', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await create({ url: 'https://example.com' }, { env: { IP_SALT: '' } })).status).toBe(500);
  });
});

describe('rate limit', () => {
  it('limits per IP with Retry-After, without affecting other IPs', async () => {
    const ip = freshIp();
    for (let i = 0; i < 3; i++) expect((await create({ url: 'https://example.com' }, { ip })).status).toBe(201);
    const blocked = await create({ url: 'https://example.com' }, { ip });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect((await create({ url: 'https://example.com' })).status).toBe(201);
  });

  it('holds for requests sent at the same moment', async () => {
    const ip = freshIp();
    const statuses = await Promise.all(Array.from({ length: 20 }, async () => (await create({ url: 'https://example.com' }, { ip })).status));
    expect(statuses.filter((s) => s === 201)).toHaveLength(3);
    expect(statuses.filter((s) => s === 429)).toHaveLength(17);
  });

  it('counts a whole IPv6 /64 as one client', async () => {
    for (const ip of ['2001:db8:1:2::1', '2001:db8:1:2::2', '2001:db8:1:2:aaaa::3']) {
      expect((await create({ url: 'https://example.com' }, { ip })).status).toBe(201);
    }
    expect((await create({ url: 'https://example.com' }, { ip: '2001:db8:1:2:ffff:ffff:ffff:ffff' })).status).toBe(429);
    expect((await create({ url: 'https://example.com' }, { ip: '2001:db8:1:3::1' })).status).toBe(201);
  });

  it('counts attempts, so deleting links does not free budget', async () => {
    const ip = freshIp();
    for (let i = 0; i < 3; i++) {
      const res = await create({ url: 'https://example.com' }, { ip });
      expect(res.status).toBe(201);
      const { slug, manageToken } = await res.json<any>();
      expect((await call(`/api/links/${slug}`, { method: 'DELETE', ...auth(manageToken) }, { ip })).status).toBe(204);
    }
    expect((await create({ url: 'https://example.com' }, { ip })).status).toBe(429);
  });

  it('counts rejected attempts too: a taken slug still uses budget', async () => {
    const ip = freshIp();
    await createOk({ url: 'https://example.com', slug: 'budget-test' });
    for (let i = 0; i < 3; i++) expect((await create({ url: 'https://example.com', slug: 'budget-test' }, { ip })).status).toBe(409);
    expect((await create({ url: 'https://example.com' }, { ip })).status).toBe(429);
  });

  it('does not write attempts for blocked requests', async () => {
    const ip = freshIp();
    for (let i = 0; i < 3; i++) await create({ url: 'https://example.com' }, { ip });
    const before = await env.DB.prepare('SELECT COUNT(*) AS n FROM create_attempts').first('n');
    for (let i = 0; i < 5; i++) expect((await create({ url: 'https://example.com' }, { ip })).status).toBe(429);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM create_attempts').first('n')).toBe(before);
  });

  it('falls back to 20 per hour when CREATE_LIMIT_PER_HOUR is missing, instead of no limit', async () => {
    const ip = freshIp();
    const noVar = { env: { CREATE_LIMIT_PER_HOUR: undefined as unknown as Env["CREATE_LIMIT_PER_HOUR"] }, ip };
    for (let i = 0; i < 20; i++) expect((await create({ url: 'https://example.com' }, noVar)).status).toBe(201);
    expect((await create({ url: 'https://example.com' }, noVar)).status).toBe(429);
  });

  it('prunes attempts older than an hour', async () => {
    await createOk();
    const count = () => env.DB.prepare('SELECT COUNT(*) AS n FROM create_attempts').first<number>('n');
    await pruneLimits(env.DB);
    expect(await count()).toBeGreaterThan(0); // still inside the hour
    await pruneLimits(env.DB, Date.now() + HOUR_MS + 1);
    expect(await count()).toBe(0);
  });
});

describe('url screening', () => {
  const screening = { env: { URL_SCREENING: '', SAFE_BROWSING_KEY: 'test-key' } };
  // A fresh Response per call: a body can only be read once.
  const mockGoogle = (make: () => Response) => vi.spyOn(globalThis, 'fetch').mockImplementation(async () => make());

  it('blocks URLs Google flags', async () => {
    const fetchSpy = mockGoogle(() => Response.json({ matches: [{ threatType: 'SOCIAL_ENGINEERING', threat: { url: 'https://phish.example/login' } }] }));
    const res = await create({ url: 'https://phish.example/login' }, screening);
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toContain('unsafe');
    const [request, init] = fetchSpy.mock.calls[0]!;
    expect(String(request)).toBe('https://safebrowsing.googleapis.com/v4/threatMatches:find?key=test-key');
    expect(JSON.parse(String(init!.body)).threatInfo.threatEntries).toEqual([{ url: 'https://phish.example/login' }]);
  });

  it('counts flagged URLs toward the rate limit, so Google is not called without bound', async () => {
    const google = mockGoogle(() => Response.json({ matches: [{ threatType: 'MALWARE', threat: { url: 'https://bad.example/' } }] }));
    const ip = freshIp();
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await create({ url: `https://bad${i}.example/` }, { ...screening, ip })).status);
    expect(statuses).toEqual([400, 400, 400, 429, 429, 429]);
    expect(google).toHaveBeenCalledTimes(3);
  });

  it('refuses a link whose expiry passes while Google is answering', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return Response.json({});
    });
    const res = await create({ url: 'https://example.com', expiresAt: new Date(Date.now() + 200).toISOString() }, screening);
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toContain('future');
  });

  it('allows URLs Google has no match for', async () => {
    mockGoogle(() => Response.json({}));
    expect((await create({ url: 'https://example.com' }, screening)).status).toBe(201);
  });

  it('fails closed when Google errors or the key is missing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockGoogle(() => new Response('quota exceeded', { status: 429 }));
    expect((await create({ url: 'https://example.com' }, screening)).status).toBe(503);
    expect((await create({ url: 'https://example.com' }, { env: { URL_SCREENING: '', SAFE_BROWSING_KEY: '' } })).status).toBe(503);
  });
});

describe('daily recheck', () => {
  const bad = 'https://turned-bad.example/';
  const google = (...urls: string[]) => vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    Response.json(urls.length ? { matches: urls.map((url) => ({ threatType: 'MALWARE', threat: { url } })) } : {}));
  // Tests visit a link only after rechecking it, because the redirect cache may hold it for 5 minutes.
  const recheck = (days = 0) => recheckLinks({ ...env, URL_SCREENING: '', SAFE_BROWSING_KEY: 'test-key' }, Date.now() + days * 25 * HOUR_MS);

  it('still runs when clearing old rate-limit rows fails', async () => {
    const link = await createOk({ url: bad });
    await env.DB.prepare('UPDATE links SET checked_at = 0 WHERE slug = ?').bind(link.slug).run();
    google(bad);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const DB = new Proxy(env.DB, { get: (db: any, key) => key !== 'prepare' ? db[key].bind(db)
      : (sql: string) => { if (sql.startsWith('DELETE FROM create_attempts')) throw new Error('quota'); return db.prepare(sql); } }) as D1Database;
    await worker.scheduled({} as any, { ...env, DB, URL_SCREENING: '', SAFE_BROWSING_KEY: 'test-key' } as any);
    expect((await call(`/${link.slug}`)).status).toBe(403);
  });

  it('stops redirecting links that became unsafe, and tells their owner', async () => {
    const [unsafe, safe] = [await createOk({ url: bad }), await createOk()];
    google(bad);
    await recheck(1);
    const res = await call(`/${unsafe.slug}`);
    expect(res.status).toBe(403);
    expect(res.headers.get('Location')).toBeNull();
    expect((await call(`/${safe.slug}`)).status).toBe(302);
    const stats = await (await call(`/api/links/${unsafe.slug}`, auth(unsafe.manageToken))).json<any>();
    expect(stats.blocked).toBe(true);
  });

  it('restores a link once Google clears it', async () => {
    const link = await createOk({ url: bad });
    google(bad);
    await recheck(1);
    google();
    await recheck(2);
    expect((await call(`/${link.slug}`)).status).toBe(302);
  });

  it('does not ask Google again about links checked within a day', async () => {
    await createOk();
    const fetchSpy = google();
    await recheck(3);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await recheck(3);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('checks again at the same hour the next day, not an hour late', async () => {
    await createOk();
    const now = Date.now() + 200 * HOUR_MS;
    const at = (time: number) => recheckLinks({ ...env, URL_SCREENING: '', SAFE_BROWSING_KEY: 'test-key' }, time);
    const fetchSpy = google();
    await at(now);
    await at(now + 24 * HOUR_MS);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('skips expired and deleted links, and reads each of them only once', async () => {
    const expired = await createOk();
    const deleted = await createOk({ url: 'https://deleted.example' });
    await env.DB.prepare('UPDATE links SET expires_at = ? WHERE slug = ?').bind(Date.now(), expired.slug).run();
    await call(`/api/links/${deleted.slug}`, { method: 'DELETE', ...auth(deleted.manageToken) });
    const fetchSpy = google();
    await recheck(300);
    for (const [, init] of fetchSpy.mock.calls) expect(String(init!.body)).not.toMatch(/"url":""|deleted\.example/);
    // Nothing dead is left where the next runs look, or they would read past it every hour, forever.
    const due = 'SELECT COUNT(*) AS n FROM links WHERE checked_at < ?';
    expect(await env.DB.prepare(due).bind(Date.now() + 299 * 25 * HOUR_MS).first<number>('n')).toBe(0);
  });

  it('updates more links than D1 allows bound values', async () => {
    await env.DB.prepare(`INSERT INTO links (slug, url, token_hash, created_at)
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 150) SELECT 'many-' || i, 'https://many.example/', 'x', 1 FROM n`).run();
    google('https://many.example/');
    await recheck(400);
    expect(await env.DB.prepare("SELECT SUM(blocked) AS n FROM links WHERE slug LIKE 'many-%'").first<number>('n')).toBe(150);
  });

  it('fails instead of marking links safe when a flagged URL matches none of them', async () => {
    const link = await createOk({ url: bad });
    google('https://turned-bad.example'); // same page, written differently
    await expect(recheck(500)).rejects.toThrow('unknown URL');
    const row = await env.DB.prepare('SELECT checked_at FROM links WHERE slug = ?').bind(link.slug).first<number>('checked_at');
    expect(row).toBeLessThan(Date.now() + HOUR_MS); // still due
  });

  it('keeps links due for the next run when Google is down', async () => {
    await createOk();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('', { status: 500 }));
    await expect(recheck(4)).rejects.toThrow('500');
    const fetchSpy = google();
    await recheck(4);
    expect(fetchSpy).toHaveBeenCalled();
  });
});

describe('redirect', () => {
  it('302s to the target and records the click', async () => {
    const link = await createOk();
    const res = await call(`/${link.slug}`, { headers: { 'User-Agent': CHROME, Referer: 'https://news.ycombinator.com/item?id=1' } });
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('https://example.com/a/long/path?x=1');

    const row = await env.DB.prepare(
      'SELECT browser, device, referrer, is_bot FROM clicks JOIN links ON links.id = link_id WHERE slug = ?',
    ).bind(link.slug).first();
    expect(row).toEqual({ browser: 'Chrome', device: 'desktop', referrer: 'news.ycombinator.com', is_bot: 0 });
  });

  it('does not count HEAD requests', async () => {
    const link = await createOk();
    expect((await call(`/${link.slug}`, { method: 'HEAD', headers: { 'User-Agent': CHROME } })).status).toBe(302);
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM clicks JOIN links ON links.id = link_id WHERE slug = ?').bind(link.slug).first('n');
    expect(n).toBe(0);
  });

  it('declines prefetches, so only a real visit is redirected and counted', async () => {
    const link = await createOk();
    const res = await call(`/${link.slug}`, { headers: { 'User-Agent': CHROME, 'Sec-Purpose': 'prefetch;prerender' } });
    expect(res.status).toBe(503);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM clicks JOIN links ON links.id = link_id WHERE slug = ?').bind(link.slug).first('n');
    expect(n).toBe(0);
  });

  it('serves a second hit from cache without touching the links table', async () => {
    const link = await createOk();
    await call(`/${link.slug}`);
    await env.DB.prepare('UPDATE links SET url = ? WHERE slug = ?').bind('https://changed.example', link.slug).run();
    expect((await call(`/${link.slug}`)).headers.get('Location')).toBe('https://example.com/a/long/path?x=1');
  });

  it('looks links up on a read replica, not the primary database', async () => {
    const link = await createOk();
    const primary = { prepare(sql: string) {
      if (sql.startsWith('SELECT')) throw new Error('read went to the primary');
      return env.DB.prepare(sql); // click inserts still belong there
    } };
    const db = { ...primary, withSession: () => env.DB } as unknown as D1Database;
    expect((await call(`/${link.slug}`, {}, { env: { DB: db } })).status).toBe(302);
  });

  it('checks the primary when a replica has not received a new link yet', async () => {
    const link = await createOk();
    const laggingReplica = { prepare: () => ({ bind: () => ({ first: async () => null }) }) };
    const db = { prepare: (sql: string) => env.DB.prepare(sql), withSession: () => laggingReplica } as unknown as D1Database;
    expect((await call(`/${link.slug}`, {}, { env: { DB: db } })).status).toBe(302);
  });

  it('uses the primary when the replica read fails', async () => {
    const link = await createOk();
    const brokenReplica = { prepare: () => ({ bind: () => ({ first: async () => { throw new Error('no such column: blocked'); } }) }) };
    const db = { prepare: (sql: string) => env.DB.prepare(sql), withSession: () => brokenReplica } as unknown as D1Database;
    expect((await call(`/${link.slug}`, {}, { env: { DB: db } })).status).toBe(302);
  });

  it('404s with an HTML page for unknown slugs', async () => {
    const res = await call('/nope1234');
    expect(res.status).toBe(404);
    expect(res.headers.get('Content-Type')).toContain('text/html');
  });

  it('shows browsers an HTML error page on internal errors, while the API keeps JSON', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const brokenDb = { prepare() { throw new Error('D1 is down'); } } as unknown as D1Database;
    const page = await call('/zzzzzzz', {}, { env: { DB: brokenDb } });
    expect(page.status).toBe(500);
    expect(page.headers.get('Content-Type')).toContain('text/html');
    const api = await call('/api/health', {}, { env: { DB: brokenDb } });
    expect(api.status).toBe(500);
    expect(api.headers.get('Content-Type')).toContain('application/json');
  });

  it('410s once expired', async () => {
    const link = await createOk({ url: 'https://example.com', expiresAt: new Date(Date.now() + HOUR_MS).toISOString() });
    expect(link.expiresAt).not.toBeNull();
    await env.DB.prepare('UPDATE links SET expires_at = ? WHERE slug = ?').bind(Date.now() - 1, link.slug).run();
    expect((await call(`/${link.slug}`)).status).toBe(410);
  });
});

describe('click recording', () => {
  const clicksOf = async (slug: string) => (await env.DB.prepare(
    'SELECT referrer, is_bot FROM clicks JOIN links ON links.id = link_id WHERE slug = ?').bind(slug).all<{ referrer: string | null; is_bot: number }>()).results;

  it('does not store a referrer longer than any real host name', async () => {
    const link = await createOk();
    for (const Referer of [`x://${'a'.repeat(8000)}`, `https://${'a.'.repeat(3000)}example/`]) {
      expect((await call(`/${link.slug}`, { headers: { Referer, 'User-Agent': CHROME } })).status).toBe(302);
    }
    expect((await clicksOf(link.slug)).map((c) => c.referrer)).toEqual([null, null]);
  });

  it('never stops the redirect, even if saving the click fails', async () => {
    const link = await createOk();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const DB = {
      withSession: () => env.DB,
      prepare: (sql: string) => { if (sql.startsWith('INSERT')) return { bind: () => ({ run: async () => { throw new Error('quota') } }) }; return env.DB.prepare(sql); },
    } as unknown as D1Database;
    expect((await call(`/${link.slug}`, { headers: { 'User-Agent': CHROME } }, { env: { DB } })).status).toBe(302);
    expect(await clicksOf(link.slug)).toEqual([]);
  });

  it('spots bots that call themselves Mozilla', async () => {
    const link = await createOk();
    await call(`/${link.slug}`, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)' } });
    expect((await clicksOf(link.slug)).map((c) => c.is_bot)).toEqual([1]);
  });
});

describe('limits per person', () => {
  const visits = (slug: string) => env.DB.prepare('SELECT COUNT(*) AS n FROM clicks JOIN links ON links.id = link_id WHERE slug = ?').bind(slug).first<number>('n');
  const addClicks = (slug: string, n: number) => env.DB.prepare(`INSERT INTO clicks (link_id, ts)
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
    SELECT (SELECT id FROM links WHERE slug = ?), ? FROM n`).bind(n, slug, Date.now()).run();

  it('stops counting a person after about 1,000 visits in an hour, but always redirects', async () => {
    const link = await createOk();
    const ip = freshIp();
    vi.spyOn(Math, 'random').mockReturnValue(0); // every visit is the 1 in 10 that adds 10
    const visit = async (from = ip) => (await call(`/${link.slug}`, {}, { ip: from })).status;
    const statuses = await Promise.all(Array.from({ length: 130 }, () => visit()));
    expect(new Set(statuses)).toEqual(new Set([302]));
    expect(await visits(link.slug)).toBe(100);
    await visit(freshIp()); // someone else
    expect(await visits(link.slug)).toBe(101);
    vi.setSystemTime(Date.now() + HOUR_MS);
    await visit();
    vi.useRealTimers();
    expect(await visits(link.slug)).toBe(102);
  });

  it('stores nothing about most visitors, and never their IP address', async () => {
    const link = await createOk();
    const people = async () => (await env.DB.prepare('SELECT person FROM visit_use').all<{ person: string }>()).results.map((r) => r.person);
    const before = (await people()).length;
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    await call(`/${link.slug}`);
    expect(await people()).toHaveLength(before);
    random.mockReturnValue(0);
    await call(`/${link.slug}`);
    const after = await people();
    expect(after).toHaveLength(before + 1);
    for (const person of after) expect(person).toMatch(/^[0-9a-f]{64}$/);
    await pruneLimits(env.DB, Date.now() + 2 * HOUR_MS);
    expect(await people()).toEqual([]);
  });

  it('stops one person from reading huge stats over and over, even at the same moment', async () => {
    const link = await createOk();
    await addClicks(link.slug, 170_000);
    const ip = freshIp();
    const open = (from = ip) => call(`/api/links/${link.slug}`, auth(link.manageToken), { ip: from });
    const [a, b] = await Promise.all([open(), open()]);
    expect([a!.status, b!.status].sort()).toEqual([200, 429]);
    const refused = await open();
    expect(refused.status).toBe(429);
    const wait = Number(refused.headers.get('Retry-After'));
    expect(wait).toBeGreaterThan(300); // about 11,000 rows over, at 100,000 rows an hour
    expect(wait).toBeLessThan(500);
    expect(await errorOf(refused)).toContain('Try again in');
    expect((await open(freshIp())).status).toBe(200);

    // Refusing must be cheap, or refused requests could use up the daily rows instead.
    let rowsRead = 0;
    const counting = (statement: any): any => new Proxy(statement, { get: (target, key) => {
      if (key === 'bind') return (...args: unknown[]) => counting(target.bind(...args));
      if (key === 'first') return async (column?: string) => { const r = await target.all(); rowsRead += r.meta.rows_read; const row = r.results[0] ?? null; return column ? row?.[column] ?? null : row; };
      if (key === 'run' || key === 'all') return async () => { const r = await target.all(); rowsRead += r.meta.rows_read; return r; };
      return typeof target[key] === 'function' ? target[key].bind(target) : target[key];
    } });
    const DB = { prepare: (sql: string) => counting(env.DB.prepare(sql)) } as unknown as D1Database;
    expect((await call(`/api/links/${link.slug}`, auth(link.manageToken), { ip, env: { DB } })).status).toBe(429);
    expect(rowsRead).toBeGreaterThan(0);
    expect(rowsRead).toBeLessThanOrEqual(5);
  });

  it('lets normal use through', async () => {
    const link = await createOk();
    const ip = freshIp();
    for (let i = 0; i < 40; i++) expect((await call(`/api/links/${link.slug}`, auth(link.manageToken), { ip })).status).toBe(200);
  });

  it('forgets who read stats within a day', async () => {
    const link = await createOk();
    await call(`/api/links/${link.slug}`, auth(link.manageToken));
    const rows = () => env.DB.prepare('SELECT COUNT(*) AS n FROM stats_use').first<number>('n');
    expect(await rows()).toBeGreaterThan(0);
    await pruneLimits(env.DB, Date.now() + 24 * HOUR_MS + 1);
    expect(await rows()).toBe(0);
  });
});

describe('security headers', () => {
  it('leave redirects embeddable cross-origin (no CORP) but keep CORP same-origin on the API', async () => {
    const link = await createOk();
    const redirect = await call(`/${link.slug}`);
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get('Cross-Origin-Resource-Policy')).toBeNull();
    expect(redirect.headers.get('X-Content-Type-Options')).toBe('nosniff'); // the rest still applies
    expect((await call('/api/health')).headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
  });

  it('are set on API responses and HTML pages', async () => {
    for (const res of [await call('/api/health'), await call('/nope1234')]) {
      expect(res.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
      expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
      expect(res.headers.get('X-Frame-Options')).toBe('DENY');
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(res.headers.get('Strict-Transport-Security')).toBeTruthy();
    }
  });
});

describe('stats', () => {
  it('only counts the last 30 days, in totals and breakdowns alike', async () => {
    const link = await createOk();
    await call(`/${link.slug}`, { headers: { 'User-Agent': CHROME } });
    const id = await env.DB.prepare('SELECT id FROM links WHERE slug = ?').bind(link.slug).first('id');
    // An old click: outside the window, so it must not show up anywhere.
    await env.DB.prepare("INSERT INTO clicks (link_id, ts, country, device, browser, is_bot) VALUES (?, ?, 'FR', 'desktop', 'Firefox', 0)")
      .bind(id, Date.now() - 40 * 86_400_000).run();
    const stats = await (await call(`/api/links/${link.slug}`, auth(link.manageToken))).json<any>();
    expect(stats.days).toBe(30);
    expect(stats.clicks).toBe(1);
    expect(stats.browsers).toEqual([{ value: 'Chrome', clicks: 1 }]);
    expect(stats.countries.some((r: any) => r.value === 'FR')).toBe(false);
  });

  it('reads each recent click only a few times, because D1 bills rows read', async () => {
    const link = await createOk();
    await env.DB.prepare(`INSERT INTO clicks (link_id, ts, country, device, browser)
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
      SELECT (SELECT id FROM links WHERE slug = ?), ? - i, 'C' || (i % 12), 'desktop', 'Chrome' FROM n`).bind(link.slug, Date.now()).run();
    let rowsRead = 0;
    const counting = (statement: any): any => new Proxy(statement, { get: (target, key) => {
      if (key === 'bind') return (...args: unknown[]) => counting(target.bind(...args));
      if (key === 'all') return async () => { const r = await target.all(); rowsRead += r.meta.rows_read; return r; };
      return typeof target[key] === 'function' ? target[key].bind(target) : target[key];
    } });
    const db = {
      prepare: (sql: string) => counting(env.DB.prepare(sql)),
      batch: async (list: any[]) => { const r = await env.DB.batch<any>(list); for (const x of r) rowsRead += x.meta.rows_read; return r; },
    } as unknown as D1Database;
    const stats = await (await call(`/api/links/${link.slug}`, auth(link.manageToken), { env: { DB: db } })).json<any>();
    expect(stats.clicks).toBe(500);
    expect(stats.countries).toHaveLength(10); // top 10 of 12
    expect(stats.countries[0].clicks).toBe(42);
    expect(rowsRead).toBeGreaterThan(0);
    expect(rowsRead).toBeLessThanOrEqual(500 * 3 + 10);
  });

  it('requires the manage token', async () => {
    const link = await createOk();
    expect((await call(`/api/links/${link.slug}`)).status).toBe(401);
    expect((await call(`/api/links/${link.slug}`, auth('wrong'))).status).toBe(401);
    expect((await call('/api/links/missing1', auth(link.manageToken))).status).toBe(404);
  });

  it('aggregates human clicks and counts bots separately', async () => {
    const link = await createOk();
    await call(`/${link.slug}`, { headers: { 'User-Agent': EDGE } });
    await call(`/${link.slug}`, { headers: { 'User-Agent': IPHONE_SAFARI } });
    await call(`/${link.slug}`, { headers: { 'User-Agent': 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)' } });

    const res = await call(`/api/links/${link.slug}`, auth(link.manageToken));
    expect(res.status).toBe(200);
    const stats = await res.json<any>();
    expect(stats.clicks).toBe(2);
    expect(stats.botClicks).toBe(1);
    expect(stats.daily).toHaveLength(30);
    expect(stats.daily.at(-1).clicks).toBe(2);
    expect(stats.browsers).toEqual(expect.arrayContaining([{ value: 'Edge', clicks: 1 }, { value: 'Safari', clicks: 1 }]));
    expect(stats.devices).toEqual(expect.arrayContaining([{ value: 'mobile', clicks: 1 }, { value: 'desktop', clicks: 1 }]));
  });
});

describe('delete', () => {
  it('removes the link, its clicks and the cached redirect', async () => {
    const link = await createOk();
    await call(`/${link.slug}`, { headers: { 'User-Agent': CHROME } });
    const id = await env.DB.prepare('SELECT id FROM links WHERE slug = ?').bind(link.slug).first('id');
    const clicks = () => env.DB.prepare('SELECT COUNT(*) AS n FROM clicks WHERE link_id = ?').bind(id).first('n');
    expect(await clicks()).toBe(1);
    expect((await call(`/api/links/${link.slug}`, { method: 'DELETE' })).status).toBe(401);
    expect((await call(`/api/links/${link.slug}`, { method: 'DELETE', ...auth(link.manageToken) })).status).toBe(204);

    expect((await call(`/${link.slug}`)).status).toBe(404);
    expect(await clicks()).toBe(0);
  });
});

describe('a takedown whose click clean-up fails', () => {
  it('still turns the link off', async () => {
    const link = await createOk();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const DB = new Proxy(env.DB, { get: (db: any, key) => key !== 'prepare' && key !== 'batch' ? db[key].bind(db)
      : key === 'batch' ? async () => { throw new Error('too many rows'); }
      : (sql: string) => { if (sql.startsWith('DELETE FROM clicks')) throw new Error('too many rows'); return db.prepare(sql); } }) as D1Database;
    expect((await call(`/api/links/${link.slug}`, { method: 'DELETE', ...auth(link.manageToken) }, { env: { DB } })).status).toBe(500);
    expect((await call(`/${link.slug}`)).status).toBe(404);
  });
});

describe('a link that changes after it was cached', () => {
  it('says whether the lookup came from the cache', async () => {
    const link = await createOk();
    expect((await call(`/${link.slug}`)).headers.get('X-Cache')).toBe('MISS');
    expect((await call(`/${link.slug}`)).headers.get('X-Cache')).toBe('HIT');
  });

  it('stops on time when it expires', async () => {
    const link = await createOk({ url: 'https://example.com', expiresAt: new Date(Date.now() + HOUR_MS).toISOString() });
    expect((await call(`/${link.slug}`)).status).toBe(302);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + HOUR_MS + 1);
    expect((await call(`/${link.slug}`)).status).toBe(410);
  });

  it('is gone at once where it was deleted, even if the read replica still has it', async () => {
    const link = await createOk();
    const row = await env.DB.prepare('SELECT id, url, expires_at, blocked FROM links WHERE slug = ?').bind(link.slug).first();
    await call(`/${link.slug}`);
    await call(`/api/links/${link.slug}`, { method: 'DELETE', ...auth(link.manageToken) });
    const DB = {
      prepare: (sql: string) => env.DB.prepare(sql),
      withSession: () => ({ prepare: () => ({ bind: () => ({ first: async () => row }) }) }), // has not seen the delete
    } as unknown as D1Database;
    expect((await call(`/${link.slug}`, {}, { env: { DB } })).status).toBe(404);
  });
});

describe('a deleted link still cached in another data center', () => {
  // The cache is per data center: visiting first, then deleting in the database only, is what a
  // visitor's data center sees when the delete was handled by another one.
  const deleteElsewhere = async (link: { slug: string; manageToken: string }) => {
    const spy = vi.spyOn(caches.default, 'put').mockResolvedValue();
    expect((await call(`/api/links/${link.slug}`, { method: 'DELETE', ...auth(link.manageToken) })).status).toBe(204);
    spy.mockRestore();
  };
  const totalClicks = () => env.DB.prepare('SELECT COUNT(*) AS n FROM clicks').first<number>('n');

  it('never adds its visits to a newer link', async () => {
    const old = await createOk();
    await call(`/${old.slug}`, { headers: { 'User-Agent': CHROME } });
    await deleteElsewhere(old);
    const newer = await createOk();
    const before = await totalClicks();
    expect((await call(`/${old.slug}`, { headers: { 'User-Agent': CHROME } })).status).toBe(302); // the known 5 minute limit
    expect((await (await call(`/api/links/${newer.slug}`, auth(newer.manageToken))).json<any>()).clicks).toBe(0);
    expect(await totalClicks()).toBe(before); // nothing is stored for a deleted link either
  });

  it('keeps its slug retired, so a new link can never answer with the old target', async () => {
    const old = await createOk({ url: 'https://old.example', slug: 'retired-slug' });
    await call('/retired-slug');
    await deleteElsewhere(old);
    expect((await create({ url: 'https://new.example', slug: 'retired-slug' })).status).toBe(409);
    expect((await create({ url: 'https://new.example', slug: 'Retired-Slug' })).status).toBe(409);
  });

  it('keeps no target or token, and nothing opens it any more', async () => {
    const old = await createOk({ url: 'https://old.example', slug: 'wiped-slug' });
    await deleteElsewhere(old);
    expect(await env.DB.prepare('SELECT url, token_hash FROM links WHERE slug = ?').bind('wiped-slug').first()).toEqual({ url: '', token_hash: '' });
    expect((await call('/wiped-slug')).status).toBe(404);
    expect((await call('/api/links/wiped-slug', auth(old.manageToken))).status).toBe(404);
    expect((await call('/api/links/wiped-slug', auth(env.ADMIN_TOKEN))).status).toBe(404);
  });
});

describe('admin token', () => {
  it('can read stats for and take down any link', async () => {
    const link = await createOk();
    const admin = auth(env.ADMIN_TOKEN);
    expect((await call(`/api/links/${link.slug}`, admin)).status).toBe(200);
    expect((await call(`/api/links/${link.slug}`, { method: 'DELETE', ...admin })).status).toBe(204);
    expect((await call(`/${link.slug}`)).status).toBe(404);
  });

  it('is ignored when shorter than 32 characters', async () => {
    const link = await createOk();
    expect((await call(`/api/links/${link.slug}`, auth('short'), { env: { ADMIN_TOKEN: 'short' } })).status).toBe(401);
  });
});

describe('lib', () => {
  it('randomSlug uses all 62 base62 characters', () => {
    const all = Array.from({ length: 2000 }, () => randomSlug()).join('');
    expect(all).toMatch(/^[0-9a-zA-Z]+$/);
    expect(new Set(all).size).toBe(62);
  });

  it('rateLimitKey buckets IPv6 by /64 and leaves IPv4 alone', () => {
    expect(rateLimitKey('203.0.113.7')).toBe('203.0.113.7');
    expect(rateLimitKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(rateLimitKey('2001:db8::1')).toBe('2001:0db8:0000:0000::/64');
    expect(rateLimitKey('2001:DB8:0:0:1:2:3:4')).toBe('2001:0db8:0000:0000::/64');
    expect(rateLimitKey('2001:db8:aa:bb:cc::')).toBe('2001:0db8:00aa:00bb::/64');
  });

  it('parseUserAgent tells Edge and Chrome apart and flags missing UAs as bots', () => {
    expect(parseUserAgent(EDGE).browser).toBe('Edge');
    expect(parseUserAgent(CHROME).browser).toBe('Chrome');
    expect(parseUserAgent(IPHONE_SAFARI)).toEqual({ isBot: false, device: 'mobile', browser: 'Safari' });
    expect(parseUserAgent(undefined).isBot).toBe(true);
  });

  it.each(['axios/1.7.2', 'node', 'okhttp/4.12.0', 'Java/21.0.1', 'Iframely/1.3.1', 'curl/8.9.1', 'python-requests/2.32', 'Go-http-client/2.0'])(
    'parseUserAgent treats the non-browser client %s as a bot', (ua) => {
      expect(parseUserAgent(ua).isBot).toBe(true);
    },
  );

  it('parseUserAgent counts Opera Mini, the one browser whose UA does not start with Mozilla', () => {
    expect(parseUserAgent('Opera/9.80 (Android; Opera Mini/36.2/191.249; U; en) Presto/2.12.423 Version/12.16')).toMatchObject({ isBot: false, browser: 'Opera' });
  });
});
