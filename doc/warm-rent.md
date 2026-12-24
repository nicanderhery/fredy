# Warm rent

Fredy still stores the search-card `price` as the listing price. Job filters (`maxPrice`) and
notifications keep using that figure, so a scrape and a notification behave exactly as before.

Beside it, each listing can carry:

| Field | Meaning |
| --- | --- |
| `warm_price` | Warmmiete / Gesamtmiete |
| `cold_price` | Kaltmiete, where it can be told apart |
| `additional_costs` | Nebenkosten |
| `heating_costs` | Heizkosten, when stated separately |
| `rent_enrichment_status` | `pending`, `done`, `failed` or `unsupported` |
| `rent_enrichment_at` | When that status last changed |

`GET /api/listings/table` returns these columns with every row (`SELECT l.*`).

## Scrape time

If the search result already contains the warm rent or the charges, Fredy fills the new fields
while storing the listing and does not open the detail page. WG-Gesucht cards quote the
Gesamtmiete; InBerlinWohnen states Kaltmiete, Nebenkosten and Gesamtmiete; a card labelled
Warmmiete is stored as warm.

## Background enrichment

Listings that still lack a warm rent are queued. A worker, independent of the job loop, opens one
detail page (or ImmoScout's exposé API) at a time. A stuck or blocked enrichment never delays
scraping or notifications.

Extractors exist for:

- ImmoScout (`immoscout`, `immoscoutAt`) — mobile exposé API
- Kleinanzeigen — advert page
- WG-Gesucht — exposé Kosten panel

Every other provider is marked `unsupported`.

## Configuration

Set these in `conf/config.json`, or override them with the environment. The environment wins.

```json
{
  "sqlitepath": "/db",
  "warmRentEnrichment": {
    "enabled": true,
    "minDelaySeconds": 30,
    "maxDelaySeconds": 90,
    "dailyCap": 200,
    "maxRetries": 5
  }
}
```

| File key | Environment | Default |
| --- | --- | --- |
| `warmRentEnrichment.enabled` | `FREDY_WARM_RENT_ENRICHMENT` | `true` (`0` / `false` / `off` disables) |
| `warmRentEnrichment.minDelaySeconds` | `FREDY_WARM_RENT_MIN_DELAY` | `30` |
| `warmRentEnrichment.maxDelaySeconds` | `FREDY_WARM_RENT_MAX_DELAY` | `90` |
| `warmRentEnrichment.dailyCap` | `FREDY_WARM_RENT_DAILY_CAP` | `200` |
| `warmRentEnrichment.maxRetries` | `FREDY_WARM_RENT_MAX_RETRIES` | `5` |

Between two portal requests the worker waits a random time in `[minDelaySeconds, maxDelaySeconds]`.
A 403, 429, captcha or bot-protection page pauses that provider with exponential backoff (5 minutes,
then 10, 20, …, capped at 6 hours). After `maxRetries` the listing is marked `failed`.

The queue and the per-provider pause live in the database, so a restart continues the same work.
