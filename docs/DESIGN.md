# Design

Why the system looks the way it does, what it can handle, and what breaks first. Setup and API are in
the [README](../README.md).

## Requirements

- Create a short link (random or custom slug, optional expiry) and redirect visitors to its target.
- Show how often people clicked, only to whoever holds the link's token (or the operator's). Bots don't count.
- Redirects matter most: they must be fast, and must work even if analytics fails.
- Run on a free plan with nothing to maintain.

## The redirect path

1. **Cache** in the visitor's data center, for 5 minutes. A hit skips the database lookup.
2. **Nearest D1 read replica** on a cache miss.
3. **Primary database** only if the replica doesn't have the link, before answering 404.
4. Send the `302` without waiting for the click to be saved.

Measured on the live site on 2026-12-22, from India through Cloudflare's Marseille data center, with
the primary database in Asia-Pacific. Times are medians, including the visitor's own network
(about 130 ms):

| Visit | Primary only | With replicas |
|---|---|---|
| First visit to a link (8 new links each) | 359 ms | 259 ms |
| Repeat visit, from the cache | 192 ms | 205 ms (no real change) |
| Link that doesn't exist | 293 ms | 400 ms (checks both databases) |

It is a small sample: 2 of the 8 first visits with replicas were still slow (374 and 602 ms). Slower
404s are the price of new links always working.

## Decisions

| Decision | Why | What it costs |
|---|---|---|
| `302`, not `301` | Browsers remember a `301`, so repeat clicks would skip us: no count, and no way to turn a link off | Every click is a request |
| Random slugs, not sequential IDs | Sequential codes let anyone list every link | A collision check on insert. With 1M links, about 1 insert in 50,000 retries |
| Never wait for the click to be saved | A slow or failed write can't delay a redirect | A click can be lost if the write fails. Fine for analytics, not for billing |
| One SQL database | Uniqueness, stats and rate limits are plain SQL, with nothing to keep in sync | One database handles writes one at a time |
| Refuse new links if Safe Browsing is down | An unscreened link can hurt people; a failed create can be retried | Creating links depends on Google. Redirects don't |

## Link IDs

Each link has two: the database's own integer key, which is never shown, and the slug people see.

- **Slugs are case-sensitive base62** (`0-9a-zA-Z`). Short links are clicked or scanned far more often than
  typed, so a shorter code is worth more than one that is easy to type.
- **No two slugs may differ only by case.** A second unique index on `lower(slug)` refuses `MY-LAUNCH` when
  `my-launch` exists. Visiting a link with the wrong case is a 404, never someone else's link. The database
  enforces it, so there is no gap between checking and inserting.
- **Room:** 62^7 is about 3.5 trillion codes, and the case rule leaves 36^7, about 78 billion. They aren't
  equally likely (ignoring case, a letter comes up twice as often as a digit), hence the 1 in 50,000 above.
  After 3 collisions in a row the slug grows to 8 characters, so creating a link doesn't start failing as it
  fills up.

## Consistency

- **New link:** works at once. Replicas lag, but a miss is always checked on the primary.
- **Slugs:** a unique index on the primary decides, so two people can't claim the same one.
- **Deleted or blocked link:** can keep redirecting for about 5 minutes from data center caches. A delete
  takes effect at once only in the data center that handled it, where it replaces the cached copy.
  Accepted, because the alternative is a database read on every click.
- **Deleted slugs and IDs are never used again.** The row stays, without its target, token or clicks.
  Otherwise a cached copy of the old link could send a reused slug to its old target, or count its visits
  for a newer link, because SQLite gives a removed row's ID to the next one.
- **Expired link:** stops on time. The expiry is stored in the cached copy and checked on every visit.

## Capacity

Each visit, from a person or a bot, writes 2 rows: the click and its index entry. The [visit limit](#abuse) adds
up to 0.2 on average.

| | Free plan allows | Visits it covers |
|---|---|---|
| Rows written | 100,000 a day | **about 45,000 a day** if nothing else writes (the first limit) |
| Worker requests | 100,000 a day | 100,000 a day |
| Rows read by redirects | 5 million a day | about 1 million a day, before caching |
| Database size | 500 MB | about 7.5 million in total: 5 months at 45,000 a day |

- A click takes about 65 bytes with its index entry (measured locally with 100,000 of them).
- The daily Safe Browsing check also writes 2 rows per link. It covers up to 12,000 links a day, which would
  use 24,000 of the 100,000 rows and leave room for about 34,000 visits.
- Deleting a link writes 1 row per click it ever had (measured).
- Opening a link's stats reads about 3 rows per click in the last 30 days (measured), so a link with 10,000
  recent clicks can be opened about 160 times a day in total. One query does all the counting, plus a quick
  count first to charge the [limit](#abuse). Six separate queries read 11 rows per click.
- Old clicks are never deleted, although stats only show the last 30 days. Clean-up is the first thing to add
  if the database starts to fill.

## Abuse

Everything shares one free daily allowance, so no single person may use it up. "Person" means one IP address
(one /64 for IPv6), stored only as a salted hash.

| | Limit per person | Most they can use in a day |
|---|---|---|
| Creating links | 20 tries an hour, exact | 480 links |
| Counted visits | about 1,000 an hour | 24,000 visits, about 50,000 of the 100,000 rows written |
| Stats | 500,000 rows read, then 100,000 an hour, exact | about 3 million of the 5 million rows read |

- **Visits past the limit still redirect.** They are only left out of the stats, and write nothing.
- **The visit limit updates its count for only 1 visit in 10, adding 10.** Updating it every time would cost half
  as many writes again. Cloudflare's own rate limiter costs none, but it was too loose: set to 20 a minute, it
  let 165 of 280 visits in a minute through in a live test (Cloudflare documents it as approximate).
- **Stats are limited by rows, not requests.** One view of a busy link costs as much as thousands of views of a
  quiet one. A link with 10,000 recent clicks can be opened 17 times in a row, then about 3 times an hour.
- **Refusing is cheap:** at most 5 rows read (tested).
- **What this doesn't stop:** many IP addresses at once, or plain request floods (100,000 requests a day). That
  needs Cloudflare's firewall rules or the paid plan.

## At 100 times that

5 million visits a day is about 58 a second on average, and several times that at peak. In the order
things break:

1. **Click writes.** D1 runs queries one at a time and an insert takes milliseconds, so peaks would
   queue up. Fix: send clicks to a queue and insert them in batches.
2. **Storage.** At 65 bytes a click, that is 325 MB a day, so the paid plan's 10 GB limit is a month away.
   Fix: keep daily totals per link, and delete raw clicks after 30 days.
3. **Cost.** On the paid plan, writes would be about $250 a month and requests about $42. Daily totals
   help here too, if they are added up before they are written.
4. **Not redirect reads.** Popular links come from the cache, and replicas share the rest.

## Left out on purpose

- **Redis:** the data center cache does the job without another service. V1 had Redis and gained nothing
  from it, because it queried the database on every hit anyway.
- **Snowflake IDs:** they let many writers create IDs without coordinating. There is one database here.
- **Accounts:** a secret token per link is enough until people need links on more than one device.
