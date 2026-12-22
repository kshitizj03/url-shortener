# Design

Why the system looks the way it does, what it can handle, and what breaks first. Setup and API are in
the [README](../README.md).

## Requirements

- Create a short link (random or custom slug, optional expiry) and redirect visitors to its target.
- Show the creator, and only the creator, how many people clicked. Bots don't count.
- Redirects matter most: they must be fast, and must work even if analytics fails.
- Run on a free plan with nothing to maintain.

## The redirect path

1. **Cache** in the visitor's data center, for 5 minutes. A hit needs no database.
2. **Nearest D1 read replica** on a cache miss.
3. **Primary database** only if the replica doesn't have the link, before answering 404.
4. Send the `302`, then record the click.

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
| Random slugs, not sequential IDs | Sequential codes let anyone list every link | A collision check on insert. With 1M links, about 1 insert in 78,000 retries |
| Record clicks after the response | A slow or failed write can't delay a redirect | A click can be lost if the write fails. Fine for analytics, not for billing |
| One SQL database | Uniqueness, stats and rate limits are plain SQL, with nothing to keep in sync | One database handles writes one at a time |
| Refuse new links if Safe Browsing is down | An unscreened link can hurt people; a failed create can be retried | Creating links depends on Google. Redirects don't |

## Consistency

- **New link:** works at once. Replicas lag, but a miss is always checked on the primary.
- **Slugs:** a unique index on the primary decides, so two people can't claim the same one.
- **Deleted or blocked link:** can keep redirecting for about 5 minutes from other data centers' caches.
  Accepted, because the alternative is a database read on every click.
- **Expired link:** stops on time. The expiry is stored in the cached copy and checked on every visit.

## Capacity

Each visit writes 2 rows: the click and its index entry.

| | Free plan allows, per day | Visits per day |
|---|---|---|
| Rows written | 100,000 | **50,000** (the first limit) |
| Worker requests | 100,000 | 100,000 |
| Rows read by redirects | 5 million | over 2 million, before caching |

## At 100 times that

5 million visits a day is about 58 a second on average, and several times that at peak. In the order
things break:

1. **Click writes.** D1 runs queries one at a time and an insert takes milliseconds, so peaks would
   queue up. Fix: send clicks to a queue and insert them in batches.
2. **Storage.** At roughly 100 bytes a click (an estimate), that is 500 MB a day against a 10 GB limit.
   Fix: keep daily totals per link, and delete raw clicks after 30 days.
3. **Cost.** On the paid plan, writes would be about $250 a month and requests about $42. Daily totals
   help here too, if they are added up before they are written.
4. **Not redirect reads.** Popular links come from the cache, and replicas share the rest.

## Left out on purpose

- **Redis:** the data center cache does the job without another service. V1 had Redis and gained nothing
  from it, because it queried the database on every hit anyway.
- **Snowflake IDs:** they let many writers create IDs without coordinating. There is one database here.
- **Accounts:** a secret token per link is enough until people need links on more than one device.
