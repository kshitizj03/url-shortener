# URL Shortener

[![CI](https://github.com/kshitizj03/url-shortener/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/kshitizj03/url-shortener/actions/workflows/ci.yml)

Short links with click analytics that count people, not bots, and store no IP addresses. It runs as
one Cloudflare Worker with one D1 (SQLite) database, and fits the free plan.

**Try it:** https://url-shortener.kshitizj.workers.dev

![Click analytics for one link, shown with demo data](docs/dashboard.png)

**Built with** TypeScript, Hono, Zod, Cloudflare Workers and D1. React, Vite, Tailwind CSS and Recharts
on the front. Vitest and GitHub Actions to test and deploy.

## What it does

- **Shortens links** to 7 random characters or a custom slug, with an optional expiry date and a QR code.
- **Counts people, not bots.** Crawlers, scripts and link previews (Slack, WhatsApp, X, Discord) are
  counted separately, judged by what they call themselves (the user agent).
- **Shows the last 30 days:** clicks per day, countries, referrers, devices and browsers.
- **Turns off unsafe links.** Google Safe Browsing checks every link when it is created, then again every
  day. A link that turns unsafe stops redirecting until Google clears it.
- **Needs no account.** Creating a link returns a secret token that opens its stats and can delete it.
  The web app keeps the token in your browser, under My Links.
- **Stores no IP addresses.** The country comes from Cloudflare. Rate limiting uses a salted hash, deleted
  within two hours (about a day for someone who reads very large stats many times).

## How a redirect works

```
GET /aB3xY9z
     │
     ▼
Data center cache ─── hit ───► 302 redirect, then save the click
     │ miss
     ▼
Nearest D1 replica ── found ─► 302 redirect, then save the click
     │ not there
     ▼
Primary D1 database ─ found ─► 302 redirect, then save the click
     │ not there
     ▼
404 page
```

- **Nobody waits for analytics.** The redirect is sent without waiting for the click to be saved.
- **New links work at once.** Replicas lag behind, so only the primary database can say that a link doesn't
  exist.
- **Replicas made first visits faster:** a median of 259 ms instead of 359 ms, in a small test from India.
- **Prefetches don't count.** When a browser loads a link before anyone clicks it, it gets a `503`, so only
  the real visit is redirected and counted.

[docs/DESIGN.md](docs/DESIGN.md) has the full measurements, the reasons behind each decision, how much
traffic the free plan can take, and what breaks first at 100 times that.

## Security

- **Link targets:** only `http(s)` URLs to public domains. Raw IPs, `localhost`, links back to this
  shortener, and URLs with a login in them (`https://paypal.com@evil.example`) are refused.
- **Safe Browsing fails closed:** if Google can't be reached, no link is created.
- **Tokens:** 256 random bits. Only a SHA-256 hash is stored, and it is compared in constant time.
- **Rate limit:** 20 tries per IP per hour (per /64 for IPv6), even if they arrive at the same moment.
  Taken slugs and unsafe URLs count too, and deleting links doesn't win any back.
- **Visits and stats are limited too,** so one person can't use up the free plan's daily allowance. Past
  about 1,000 visits an hour, links still redirect but the visits aren't counted. Stats are limited by how much each view reads
  ([details](docs/DESIGN.md#abuse)).
- **Deleted slugs stay retired,** so nobody can take over a link that is already shared.
- **Lookalike slugs:** two links can't differ only by upper and lower case, so nobody can claim `MY-LAUNCH`
  next to your `my-launch`.
- **Headers and input:** CSP that allows only our own scripts, HSTS, no framing, an 8 KB request limit, and parameterized SQL only.

Known limits: a deleted or blocked link can keep redirecting for about 5 minutes where it is still
cached. People who share an IP address (an office, a campus) share its limits, so very busy
ones are undercounted. Tokens sit in the browser's `localStorage`, so clearing site
data loses them.

To report abuse, open an issue.

## API

```bash
curl -X POST https://url-shortener.kshitizj.workers.dev/api/links \
  -H 'Content-Type: application/json' \
  -d '{"url": "https://example.com/a/long/path"}'
```

| Method and path | Token | Answer |
|---|---|---|
| `POST /api/links` | no | `201` with `slug`, `shortUrl`, `url`, `createdAt`, `expiresAt` and `manageToken`. Send `url`, plus `slug` and `expiresAt` (ISO date) if you want them |
| `GET /api/links/:slug` | yes | `200` with the last 30 days of stats |
| `DELETE /api/links/:slug` | yes | `204`. Deletes the target, the token and the clicks. The slug is never used again |
| `GET /:slug` | no | `302` to the target. Otherwise a page: `404` not found, `410` expired, `403` turned off as unsafe |
| `GET /api/health` | no | `200` if the database answers, with the commit that is live |

Send the token as `Authorization: Bearer <manageToken>`. API errors are JSON, `{ "error": "..." }`:
`400` invalid input, `401` wrong token, `404` no such link, `409` slug taken, `413` body too large, `429` rate limit
(with `Retry-After`), `503` safety check unavailable.

## Run it locally

You need Node.js 22.19 or later. No Cloudflare account or API key.

```bash
cd frontend
npm install
npm run build
cd ../worker
npm install
cp .dev.vars.example .dev.vars   # turns off the Google check, so no key is needed
npm run dev                      # app and API on http://localhost:8787
```

Run `npm test` in `worker/` (inside the real Workers runtime, with a local D1) and in `frontend/`. To work on
the app with hot reload, also run `npm run dev` in `frontend/` and open http://localhost:3000.

## Deploy

Every push to `main` is tested, then deployed by [GitHub Actions](.github/workflows/ci.yml): database
migrations, the Worker, and a check that the live site is up and serving the new version. To undo a deploy,
run `npx wrangler rollback` in `worker/`.

To host your own copy:

```bash
cd worker
npx wrangler d1 create url-shortener        # put the printed database_id in wrangler.jsonc
npx wrangler secret put IP_SALT             # any long random string
npx wrangler secret put SAFE_BROWSING_KEY   # free: Google Cloud console > Safe Browsing API
npx wrangler secret put ADMIN_TOKEN         # optional, random, 32+ characters: sees and deletes any link
npm run deploy                              # after building the frontend, as above
```

- For deploys from GitHub, add the repo secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, and put
  your address in [`ci.yml`](.github/workflows/ci.yml) and [`index.html`](frontend/index.html).
- To use read replicas, turn them on once in the Cloudflare dashboard: the D1 database's Settings > Enable
  Read Replication. Without them, all reads go to the primary.

## What changed from V1

V1 (Express, Prisma, Postgres, Redis) is kept at [`v1.0.0`](https://github.com/kshitizj03/url-shortener/tree/v1.0.0).

| V1 | Problem | V2 |
|---|---|---|
| Redis cache in front of Postgres | A cache hit still queried Postgres, so the cache saved nothing | The cache holds everything a redirect needs |
| Snowflake IDs as short codes | 10 characters and in order, so anyone could list every link | 7 random characters |
| Redis Pub/Sub to an analytics worker | Clicks were lost while the worker was down, and doubled with two workers | Saved right after the response |
| Rate limiter in Redis | Let everything through whenever Redis was down | One indexed count in the same database |
| Public stats | Anyone could read any link's stats, and every click was loaded into memory | Needs the link's token, and SQL does the counting |
| 4 processes to run | Never deployed | 1 Worker and 1 database, live |

## Next

Accounts and API keys, custom domains, and an MCP server so AI agents can create links.

## License

[MIT](LICENSE)
