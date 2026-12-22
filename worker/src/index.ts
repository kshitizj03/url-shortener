import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { secureHeaders } from 'hono/secure-headers';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import {
  RESERVED, htmlPage, lastDays, parseUserAgent, randomSlug, randomToken, rateLimitKey,
  referrerHost, secureEqual, sha256, targetProblem, unsafeUrls,
} from './lib';

type Link = { id: number; slug: string; url: string; token_hash: string; created_at: number; expires_at: number | null; blocked: number };
type Cached = Pick<Link, 'id' | 'url' | 'expires_at' | 'blocked'>;
type Ctx = Context<{ Bindings: Env }>;

const HOUR = 3_600_000;
const DEFAULT_CREATE_LIMIT = 20;
const STATS_DAYS = 30;
// Visits one person can have counted in an hour (about). Past it, links still redirect. A whole day of it is
// 24,000 visits, or about half of the 100,000 rows the free plan can write a day. People behind one IP
// address (an office, a campus) share it.
// ponytail: many IP addresses at once can still use up the day; that needs Cloudflare's firewall rules.
const VISITS_PER_HOUR = 1000;
// Database rows one person can read through stats: 500,000 at once, then 100,000 an hour. That is about
// 3 million in a day, of the 5 million the free plan allows for everything. See statsWait.
const STATS_MS_PER_ROW = HOUR / 100_000;
const STATS_BURST = 5 * HOUR;
const SLUG = '[A-Za-z0-9_-]{3,32}';
// A deleted link keeps its row with an empty url (see the DELETE route), so every lookup skips those.
// ponytail: Cache API is per data center, so after a delete other data centers can serve the old
// target for up to this long. Lower it, or move to KV, if that matters.
const CACHE_SECONDS = 300;

const app = new Hono<{ Bindings: Env }>();

// Headers for everything the Worker answers. The React app's headers live in frontend/public/_headers.
const headerPolicy: NonNullable<Parameters<typeof secureHeaders>[0]> = {
  contentSecurityPolicy: {
    defaultSrc: ["'none'"],
    styleSrc: ["'unsafe-inline'"], // the error pages' one <style> block
    baseUri: ["'none'"],
    formAction: ["'none'"],
    frameAncestors: ["'none'"],
  },
  xFrameOptions: 'DENY',
};
const apiHeaders = secureHeaders(headerPolicy); // CORP same-origin: API JSON is never embedded elsewhere
// Redirects must be usable from any site, e.g. a short link as an <img> src; CORP same-origin on
// the 302 makes browsers block that (ERR_BLOCKED_BY_RESPONSE.NotSameOrigin).
const linkHeaders = secureHeaders({ ...headerPolicy, crossOriginResourcePolicy: false });
app.use((c, next) => (c.req.path.startsWith('/api/') ? apiHeaders : linkHeaders)(c, next));

app.use('/api/*', bodyLimit({ maxSize: 8 * 1024, onError: (c) => c.json({ error: 'Request body too large' }, 413) }));

const createBody = z.object({
  url: z.url({ protocol: /^https?$/, error: 'URL must be a valid http:// or https:// address' }).max(2048, 'URL is too long'),
  slug: z.string().regex(new RegExp(`^${SLUG}$`), 'Custom slug must be 3-32 letters, digits, - or _').optional(),
  expiresAt: z.iso.datetime({ offset: true, error: 'expiresAt must be an ISO date' }).optional(),
});

const cacheKey = (c: Ctx, slug: string) => new Request(new URL(`/__link/${slug}`, c.req.url));

/**
 * Looks up a link by slug and checks the bearer token: the link's own manage token, or the
 * operator's ADMIN_TOKEN (for takedowns). Returns the link or an error response.
 */
async function authorize(c: Ctx, slug: string): Promise<Link | Response> {
  const link = await c.env.DB.prepare("SELECT * FROM links WHERE slug = ? AND url <> ''").bind(slug).first<Link>();
  if (!link) return c.json({ error: 'Short link not found' }, 404);
  const token = c.req.header('Authorization')?.replace(/^Bearer\s+/i, '') ?? '';
  const admin = c.env.ADMIN_TOKEN ?? '';
  const ok =
    (token !== '' && (await secureEqual(await sha256(token), link.token_hash))) ||
    (admin.length >= 32 && (await secureEqual(token, admin))); // a short or unset admin token is ignored
  return ok ? link : c.json({ error: 'Invalid or missing manage token' }, 401);
}

/** Who is asking, for rate limits: a salted hash, so no IP address is stored. */
function personHash(c: Ctx): Promise<string> {
  if (!c.env.IP_SALT) throw new Error('IP_SALT secret is not set'); // never hash IPs with a guessable salt
  return sha256(`${c.env.IP_SALT}:${rateLimitKey(c.req.header('CF-Connecting-IP') ?? 'unknown')}`);
}

/**
 * Charges this person for one stats view. Returns 0 if they may have it, else the seconds to wait.
 * The cost is the rows the view reads: about 3 per recent click with this count (measured), and at
 * least 1,000 so that empty links are not free. It is one statement, so views requested at the same
 * moment can't share a budget, and SQLite only counts the clicks if the WHERE lets the person in.
 */
async function statsWait(c: Ctx, linkId: number, since: number): Promise<number> {
  const person = await personHash(c);
  const now = Date.now();
  const charged = await c.env.DB
    .prepare(`INSERT INTO stats_use (person, busy_until)
              SELECT ?1, MIN(?2 + ?3, MAX(?2, COALESCE(busy_until, 0)) + CAST(?4 * (1000 + 3 * (SELECT COUNT(*) FROM clicks WHERE link_id = ?5 AND ts >= ?6)) AS INTEGER))
              FROM (SELECT (SELECT busy_until FROM stats_use WHERE person = ?1) AS busy_until)
              WHERE COALESCE(busy_until, 0) < ?2 + ?7
              ON CONFLICT (person) DO UPDATE SET busy_until = excluded.busy_until`)
    .bind(person, now, 24 * HOUR, STATS_MS_PER_ROW, linkId, since, STATS_BURST) // a day at most, then the hash is deleted
    .run();
  if (charged.meta.changes > 0) return 0;
  const busyUntil = await c.env.DB.prepare('SELECT busy_until FROM stats_use WHERE person = ?').bind(person).first<number>('busy_until');
  return Math.max(1, Math.ceil(((busyUntil ?? now) - STATS_BURST - now) / 1000));
}

app.get('/api/health', async (c) => {
  await c.env.DB.prepare('SELECT 1').first();
  return c.json({ status: 'ok', commit: c.env.COMMIT }); // the deploy job checks that this commit is live
});

app.post('/api/links', zValidator('json', createBody, (result, c) => {
  if (!result.success) return c.json({ error: result.error.issues[0]?.message ?? 'Invalid request' }, 400);
}), async (c) => {
  const { slug: customSlug, expiresAt } = c.req.valid('json');
  const now = Date.now();
  const origin = new URL(c.req.url).origin;

  // Store the parsed form: it drops stray whitespace and control characters that could
  // otherwise end up in the Location header, and turns Unicode hostnames into punycode.
  const target = new URL(c.req.valid('json').url);
  const url = target.href;
  const problem = targetProblem(target, new URL(origin).hostname);
  if (problem) return c.json({ error: problem }, 400);
  if (url.length > 2048) return c.json({ error: 'URL is too long' }, 400);
  if (customSlug && RESERVED.has(customSlug.toLowerCase())) return c.json({ error: 'That slug is reserved' }, 400);
  const expires = expiresAt ? Date.parse(expiresAt) : null;
  if (expires !== null && expires <= now) return c.json({ error: 'expiresAt must be in the future' }, 400);

  // Every attempt that gets this far counts, whatever happens next (flagged URL, taken slug,
  // Safe Browsing error), so neither bad submissions nor deleting links frees budget.
  // Counting and inserting in one statement keeps the limit exact: D1 runs writes one at a time, so
  // requests sent at the same moment can't all see the same count. A refused one writes nothing.
  const creator = await personHash(c);
  const limit = Number(c.env.CREATE_LIMIT_PER_HOUR) || DEFAULT_CREATE_LIMIT; // a missing var must not disable the limit
  const attempt = await c.env.DB
    .prepare(`INSERT INTO create_attempts (creator_hash, ts) SELECT ?1, ?2
              WHERE (SELECT COUNT(*) FROM create_attempts WHERE creator_hash = ?1 AND ts > ?3) < ?4`)
    .bind(creator, now, now - HOUR, limit)
    .run();
  if (attempt.meta.changes === 0) {
    const oldest = await c.env.DB
      .prepare('SELECT MIN(ts) AS oldest FROM create_attempts WHERE creator_hash = ? AND ts > ?')
      .bind(creator, now - HOUR)
      .first<number>('oldest');
    const retryAfter = Math.max(1, Math.ceil(((oldest ?? now) + HOUR - now) / 1000));
    c.header('Retry-After', String(retryAfter));
    return c.json({ error: `Rate limit reached: ${limit} links per hour. Try again in ${Math.ceil(retryAfter / 60)} min.` }, 429);
  }

  // After the rate limit, so abusers can't spend our Safe Browsing quota.
  if (c.env.URL_SCREENING !== 'off') {
    if (!c.env.SAFE_BROWSING_KEY) {
      console.error('SAFE_BROWSING_KEY is not set, refusing to create links unscreened');
      return c.json({ error: 'Link creation is temporarily unavailable' }, 503);
    }
    let flagged: boolean;
    try {
      flagged = (await unsafeUrls([url], c.env.SAFE_BROWSING_KEY)).length > 0;
    } catch (err) {
      console.error('safe browsing lookup failed', { err: String(err) });
      return c.json({ error: 'Could not check this URL for safety right now, please retry' }, 503);
    }
    if (flagged) return c.json({ error: 'This URL is flagged as unsafe by Google Safe Browsing' }, 400);
  }

  // Again, because the screening above can take seconds.
  if (expires !== null && expires <= Date.now()) return c.json({ error: 'expiresAt must be in the future' }, 400);

  const token = randomToken();
  const tokenHash = await sha256(token);
  const insert = c.env.DB.prepare(
    `INSERT INTO links (slug, url, token_hash, created_at, expires_at, checked_at)
     VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`, // either the exact slug or a case variant exists
  );

  // Random slugs: 3 tries at 7 chars, then 8. The case-insensitive unique index leaves 36^7
  // (~78 billion) usable codes. Letters are twice as likely as digits once case is ignored, so at a
  // million links a collision is ~1 in 50,000 tries: 1 / (1e6 * (114 / 62^2)^7).
  // Growing is a safety valve, not something that happens in practice.
  const candidates = customSlug ? [customSlug] : [7, 7, 7, 8, 8].map((n) => randomSlug(n));
  let slug: string | null = null;
  for (const candidate of candidates) {
    const { meta } = await insert.bind(candidate, url, tokenHash, now, expires, now).run();
    if (meta.changes === 1) { slug = candidate; break; }
  }
  if (!slug) {
    return customSlug
      ? c.json({ error: 'That slug is already taken' }, 409)
      : c.json({ error: 'Could not allocate a slug, please retry' }, 503);
  }

  return c.json({
    slug,
    shortUrl: `${origin}/${slug}`,
    url,
    createdAt: new Date(now).toISOString(),
    expiresAt: expires ? new Date(expires).toISOString() : null,
    manageToken: token,
  }, 201);
});

app.get(`/api/links/:slug{${SLUG}}`, async (c) => {
  const link = await authorize(c, c.req.param('slug'));
  if (link instanceof Response) return link;

  const days = lastDays(STATS_DAYS);
  const since = Date.parse(days[0]!);
  const wait = await statsWait(c, link.id, since);
  if (wait > 0) {
    c.header('Retry-After', String(wait));
    return c.json({ error: `You have opened a lot of stats. Try again in ${Math.ceil(wait / 60)} min.` }, 429);
  }

  // One scan for everything: D1 bills rows read, and a query per breakdown read each click 11 times.
  // Bounded to the last STATS_DAYS via the (link_id, ts) index, so old clicks cost nothing.
  // ponytail: still scans each recent click; add a daily rollup table if links get ~100k clicks a month.
  type Group = { day: string; country: string | null; device: string | null; browser: string | null; referrer: string | null; is_bot: number; n: number };
  const { results: groups } = await c.env.DB
    .prepare(`SELECT date(ts / 1000, 'unixepoch') AS day, country, device, browser, referrer, is_bot, COUNT(*) AS n
              FROM clicks WHERE link_id = ? AND ts >= ? GROUP BY 1, 2, 3, 4, 5, 6`)
    .bind(link.id, since)
    .all<Group>();
  const humans = groups.filter((g) => !g.is_bot);
  const sum = (list: Group[]) => list.reduce((total, g) => total + g.n, 0);
  const countBy = (column: 'day' | 'country' | 'device' | 'browser' | 'referrer') => {
    const counts = new Map<string | null, number>();
    for (const g of humans) counts.set(g[column], (counts.get(g[column]) ?? 0) + g.n);
    return counts;
  };
  const top = (column: Parameters<typeof countBy>[0]) =>
    [...countBy(column)].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([value, clicks]) => ({ value, clicks }));

  const perDay = countBy('day');
  return c.json({
    slug: link.slug,
    url: link.url,
    createdAt: new Date(link.created_at).toISOString(),
    expiresAt: link.expires_at ? new Date(link.expires_at).toISOString() : null,
    blocked: link.blocked === 1,
    days: STATS_DAYS, // every number below covers this window
    clicks: sum(humans),
    botClicks: sum(groups) - sum(humans),
    daily: days.map((day) => ({ day, clicks: perDay.get(day) ?? 0 })),
    countries: top('country'),
    devices: top('device'),
    browsers: top('browser'),
    referrers: top('referrer'),
  });
});

app.delete(`/api/links/:slug{${SLUG}}`, async (c) => {
  const link = await authorize(c, c.req.param('slug'));
  if (link instanceof Response) return link;
  // The emptied row stays, so its slug and id are never used again. Other data centers may serve the
  // old target for CACHE_SECONDS: a reused slug would send visitors there, and SQLite gives a removed
  // row's id to the next link, which would then get the old link's clicks.
  // First and on its own, so a takedown holds even if clearing a very long click history fails below.
  await c.env.DB.prepare("UPDATE links SET url = '', token_hash = '', expires_at = ? WHERE id = ?").bind(Date.now(), link.id).run(); // expired: never rechecked
  // Overwritten, not removed: the next visit would ask the nearest read replica, which may not have the
  // delete yet, and cache the old target again.
  await caches.default.put(cacheKey(c, link.slug), Response.json({ url: '' }, { headers: { 'Cache-Control': `max-age=${CACHE_SECONDS}` } }));
  await c.env.DB.prepare('DELETE FROM clicks WHERE link_id = ?').bind(link.id).run();
  return c.body(null, 204);
});

app.get(`/:slug{${SLUG}}`, async (c) => {
  // Browsers may fetch a link before anyone clicks it. Redirecting would count a visit that never
  // happened, and hide the real one if they reuse the answer. A non-2xx makes them ask again on click.
  if (c.req.header('Sec-Purpose')?.startsWith('prefetch')) return c.body(null, 503, { 'Cache-Control': 'no-store' });

  const slug = c.req.param('slug');
  const key = cacheKey(c, slug);
  let link = await (await caches.default.match(key))?.json<Cached>();
  const cacheStatus = link ? 'HIT' : 'MISS';

  if (!link) {
    // Nearest read replica first. Replicas lag, so a link created moments ago may be missing there:
    // only the primary (a plain DB query) can say a link does not exist. It also covers a failed
    // replica read, e.g. one that has not received a migration yet.
    const find = (db: D1Database | D1DatabaseSession) =>
      db.prepare("SELECT id, url, expires_at, blocked FROM links WHERE slug = ? AND url <> ''").bind(slug).first<Cached>();
    link = await find(c.env.DB.withSession('first-unconstrained')).catch(() => null) ?? await find(c.env.DB) ?? undefined;
    const ttl = Math.min(CACHE_SECONDS, link?.expires_at ? Math.floor((link.expires_at - Date.now()) / 1000) : CACHE_SECONDS);
    if (link && ttl > 0) c.executionCtx.waitUntil(caches.default.put(key, Response.json(link, { headers: { 'Cache-Control': `max-age=${ttl}` } })));
  }

  if (!link?.url) return htmlPage(404, 'Link not found', 'This short link does not exist or was deleted.'); // no url: deleted here, see DELETE
  if (link.expires_at && link.expires_at <= Date.now()) return htmlPage(410, 'Link expired', 'This short link has expired.');
  if (link.blocked) return htmlPage(403, 'Link blocked', 'Google Safe Browsing lists this destination as possibly unsafe, so this link is turned off.');

  // Recorded after the response is sent, so analytics never slows the redirect. HEAD requests
  // come from link checkers, not people, so they are not counted.
  if (c.req.method === 'GET') {
    const ua = parseUserAgent(c.req.header('User-Agent'));
    const cf = c.req.raw.cf as IncomingRequestCfProperties | undefined;
    const { id } = link;
    const record = async () => {
      const now = Date.now();
      const usage = [await personHash(c), Math.floor(now / HOUR), VISITS_PER_HOUR];
      // SELECT, not VALUES: a cached link may have been deleted since, and then nothing is stored.
      const statements = [c.env.DB
        .prepare(`INSERT INTO clicks (link_id, ts, country, device, browser, referrer, is_bot)
                  SELECT id, ?5, ?6, ?7, ?8, ?9, ?10 FROM links WHERE id = ?4 AND url <> ''
                  AND COALESCE((SELECT visits FROM visit_use WHERE person = ?1 AND hour = ?2), 0) < ?3`)
        .bind(...usage, id, now, cf?.country ?? null, ua.device, ua.browser, referrerHost(c.req.header('Referer')), ua.isBot ? 1 : 0)];
      // 1 visit in 10 counts as 10: close enough for a limit, and it costs a tenth of the writes.
      if (Math.random() < 0.1) statements.push(c.env.DB
        .prepare(`INSERT INTO visit_use (person, hour, visits) VALUES (?1, ?2, 10)
                  ON CONFLICT (person, hour) DO UPDATE SET visits = visits + 10 WHERE visits < ?3`)
        .bind(...usage));
      await c.env.DB.batch(statements);
    };
    c.executionCtx.waitUntil(record().catch((err) => console.error('click insert failed', { slug, err: String(err) })));
  }

  c.header('Cache-Control', 'private, max-age=0'); // every visit should reach us and be counted
  c.header('X-Cache', cacheStatus); // shows whether the lookup was skipped
  return c.redirect(link.url, 302);
});

app.notFound((c) =>
  c.req.path.startsWith('/api/')
    ? c.json({ error: 'Not found' }, 404)
    : htmlPage(404, 'Page not found', 'There is nothing at this address.'),
);

app.onError((err, c) => {
  if (err instanceof HTTPException) return c.json({ error: err.message }, err.status); // only the body parser throws these: broken JSON
  console.error('unhandled', { path: c.req.path, err: String(err) });
  return c.req.path.startsWith('/api/')
    ? c.json({ error: 'Internal server error' }, 500)
    : htmlPage(500, 'Something went wrong', 'Please try this link again in a moment.'); // visitors are browsers
});

/**
 * Deletes the salted IP hashes the limits no longer need. The cron is hourly, so they are gone within two
 * hours of creating a link, visiting one or normal use of stats, and about a day after very heavy use of stats.
 */
export async function pruneLimits(db: D1Database, now = Date.now()) {
  await db.prepare('DELETE FROM create_attempts WHERE ts < ?').bind(now - HOUR).run(); // uses create_attempts_time
  await db.prepare('DELETE FROM stats_use WHERE busy_until < ?').bind(now).run();
  await db.prepare('DELETE FROM visit_use WHERE hour < ?').bind(Math.floor(now / HOUR)).run();
}

/**
 * Screens links again about a day after their last check (23 hours, so a run never just misses them), because a safe page can turn malicious later.
 * Flagged links stop redirecting, and come back if Google clears them. If the lookup fails nothing
 * is updated, so the same links are due again next hour.
 * ponytail: 500 links (one Google request) an hour, so 12,000 a day; loop batches beyond that.
 */
export async function recheckLinks(env: Env, now = Date.now()) {
  if (env.URL_SCREENING === 'off') return;
  // Expired and deleted links never come back. Move them out of the way once, or every run would read
  // past all of them, forever, to reach the links that are due.
  await env.DB.prepare('UPDATE links SET checked_at = ?1 WHERE checked_at < ?2 AND expires_at <= ?3')
    .bind(Number.MAX_SAFE_INTEGER, now - 23 * HOUR, now)
    .run();
  const { results } = await env.DB
    .prepare(`SELECT id, url FROM links WHERE checked_at < ?1 AND (expires_at IS NULL OR expires_at > ?2) AND url <> ''
              ORDER BY checked_at LIMIT 500`)
    .bind(now - 23 * HOUR, now)
    .all<Pick<Link, 'id' | 'url'>>();
  if (results.length === 0) return;

  const urls = new Set(results.map((l) => l.url));
  const unsafe = new Set(await unsafeUrls([...urls], env.SAFE_BROWSING_KEY));
  // Google repeats the URL it was sent. If it ever didn't, the link would be marked safe by mistake.
  for (const url of unsafe) if (!urls.has(url)) throw new Error('Safe Browsing flagged an unknown URL');
  const ids = (links: typeof results) => JSON.stringify(links.map((l) => l.id)); // D1 allows only 100 bound values
  await env.DB
    .prepare(`UPDATE links SET checked_at = ?1, blocked = id IN (SELECT value FROM json_each(?2))
              WHERE id IN (SELECT value FROM json_each(?3))`)
    .bind(now, ids(results.filter((l) => unsafe.has(l.url))), ids(results))
    .run();
}

export default {
  fetch: app.fetch,
  async scheduled(_controller, env) {
    // One failing must not stop the other: rechecking is what turns unsafe links off.
    await pruneLimits(env.DB).catch((err) => console.error('prune failed', err));
    await recheckLinks(env);
  },
} satisfies ExportedHandler<Env>;
