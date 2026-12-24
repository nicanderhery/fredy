# Warm rent

Fredy still stores the search-card `price` as the listing price. Job filters (`maxPrice`) and
notifications keep using that figure, so a scrape and a notification behave exactly as before.

Enrichment data lives in **fork tables**, not on upstream `listings`. Pulling a later Fredy
release, including its new numbered migrations, does not require editing those tables. The tables
are generic so a later enrichment kind can reuse them.

| Table | What it holds |
| --- | --- |
| `listing_enrichment` | One row per listing id. Warm-rent columns: `warm_price`, `cold_price`, `additional_costs`, `heating_costs`. `details` is a JSON bag for later fields. Also `source` (`scrape`, `detail` or `backfill`), `status` (`pending` / `done` / `failed` / `unsupported`), `attempts`, `updated_at` |
| `enrichment_queue` | Shared queue. `kind` names the task; warm rent uses `warm_rent` |
| `enrichment_provider_state` | Per-provider pause and daily request count, shared by every kind |
| `fork_schema_migrations` | Which fork migrations have run |

There are no foreign keys onto `listings`. Deleting a listing leaves orphan rows; the worker
drops queue entries whose listing is gone, and leftover `listing_enrichment` rows are harmless.

`GET /api/listings/table` and `GET /api/listings/:id` attach the enrichment columns to each row
after the upstream query. Warm-rent aliases (`rent_enrichment_status`, `warm_rent_source`) stay
on that payload.

## Migrations

Upstream migrations stay in `lib/services/storage/migrations/sql/` and keep their numbers.
Fork migrations live in `lib/services/storage/migrations/fork/` (`1.enrichment.js`, …) and run
**after** the upstream sequence. They are idempotent (`CREATE TABLE IF NOT EXISTS`, inserts that
skip a listing already present).

## Scrape time

If the search result already contains the warm rent or the charges, Fredy fills
`listing_enrichment` while storing the listing and does not open the detail page. WG-Gesucht cards
quote the Gesamtmiete; InBerlinWohnen states Kaltmiete, Nebenkosten and Gesamtmiete; a card
labelled Warmmiete is stored as warm.

## Background enrichment

Listings that still lack a warm rent are queued as `kind = warm_rent`. A worker, independent of
the job loop, opens one detail page (or ImmoScout's exposé API) at a time. A stuck or blocked
enrichment never delays scraping or notifications.

Extractors exist for:

- ImmoScout (`immoscout`, `immoscoutAt`) — mobile exposé API
- Kleinanzeigen — advert page
- WG-Gesucht — exposé Kosten panel

Every other provider is marked `unsupported`.

## Configuration

Set these in `conf/config.json`, or override them with the environment. The environment wins.
Prefer the generic names; the warm-rent aliases still work.

```json
{
  "sqlitepath": "/db",
  "enrichment": {
    "enabled": true,
    "minDelaySeconds": 30,
    "maxDelaySeconds": 90,
    "dailyCap": 200,
    "maxRetries": 5
  }
}
```

| File key | Environment | Legacy alias | Default |
| --- | --- | --- | --- |
| `enrichment.enabled` | `FREDY_ENRICHMENT` | `warmRentEnrichment.enabled` / `FREDY_WARM_RENT_ENRICHMENT` | `true` (`0` / `false` / `off` disables) |
| `enrichment.minDelaySeconds` | `FREDY_ENRICHMENT_MIN_DELAY` | `FREDY_WARM_RENT_MIN_DELAY` | `30` |
| `enrichment.maxDelaySeconds` | `FREDY_ENRICHMENT_MAX_DELAY` | `FREDY_WARM_RENT_MAX_DELAY` | `90` |
| `enrichment.dailyCap` | `FREDY_ENRICHMENT_DAILY_CAP` | `FREDY_WARM_RENT_DAILY_CAP` | `200` |
| `enrichment.maxRetries` | `FREDY_ENRICHMENT_MAX_RETRIES` | `FREDY_WARM_RENT_MAX_RETRIES` | `5` |

Between two portal requests the worker waits a random time in `[minDelaySeconds, maxDelaySeconds]`.
A 403, 429, captcha or bot-protection page pauses that provider with exponential backoff (5 minutes,
then 10, 20, …, capped at 6 hours). After `maxRetries` the listing is marked `failed`.

The queue and the per-provider pause live in the database, so a restart continues the same work.
