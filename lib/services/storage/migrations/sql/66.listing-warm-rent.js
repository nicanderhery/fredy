/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Warm rent, cold rent and the background enrichment that fills them.
 *
 * The search-card `price` stays what it has always been: the figure the job filter and the
 * notifications use. These columns sit beside it.
 *
 * - `warm_price` / `cold_price`: the two rents, where they can be told apart.
 * - `additional_costs` / `heating_costs`: Nebenkosten and Heizkosten, where the advert states them.
 * - `rent_enrichment_status`: `pending`, `done`, `failed` or `unsupported`.
 * - `rent_enrichment_at`: when that status last changed.
 * - `rent_enrichment_attempts`: how often the queue has already asked the portal.
 *
 * The queue and the per-provider pause live in their own tables so a restart picks up where it
 * left off, and so a blocked portal never holds the scrape loop.
 *
 * Existing rows are filled from `charges_included` and `charges` where that already decides the
 * warm rent. Everything else that still lacks a warm rent is marked `pending`; the worker marks a
 * provider without an extractor `unsupported` when it first sees the row.
 *
 * @param {{ dialect: 'sqlite' | 'postgres', execute: Function, query: Function }} tx
 */
export async function up(tx) {
  const real = tx.dialect === 'postgres' ? 'DOUBLE PRECISION' : 'REAL';
  const integer = tx.dialect === 'postgres' ? 'BIGINT' : 'INTEGER';

  await addColumn(tx, 'warm_price', real);
  await addColumn(tx, 'cold_price', real);
  await addColumn(tx, 'additional_costs', real);
  await addColumn(tx, 'heating_costs', real);
  await addColumn(tx, 'rent_enrichment_status', 'TEXT');
  await addColumn(tx, 'rent_enrichment_at', integer);
  await addColumn(tx, 'rent_enrichment_attempts', `${integer} NOT NULL DEFAULT 0`);

  await tx.execute(
    `CREATE TABLE IF NOT EXISTS rent_enrichment_queue (
      listing_id      TEXT PRIMARY KEY REFERENCES listings (id) ON DELETE CASCADE,
      provider        TEXT    NOT NULL,
      enqueued_at     ${integer} NOT NULL,
      next_attempt_at ${integer} NOT NULL,
      attempts        ${integer} NOT NULL DEFAULT 0,
      last_error      TEXT
    )`,
  );
  await tx.execute(
    `CREATE INDEX IF NOT EXISTS idx_rent_enrichment_queue_due ON rent_enrichment_queue (next_attempt_at, enqueued_at)`,
  );

  await tx.execute(
    `CREATE TABLE IF NOT EXISTS rent_enrichment_provider_state (
      provider            TEXT PRIMARY KEY,
      paused_until        ${integer},
      consecutive_blocks  ${integer} NOT NULL DEFAULT 0,
      daily_count         ${integer} NOT NULL DEFAULT 0,
      daily_count_date    TEXT
    )`,
  );

  const now = Date.now();

  // A rent quoted with the charges in it is already the warm rent. The charges, where stated, give
  // the cold rent.
  await tx.execute(
    `UPDATE listings
        SET warm_price = price,
            cold_price = CASE
              WHEN charges IS NOT NULL AND charges > 0 AND charges < price THEN price - charges
              ELSE cold_price
            END,
            additional_costs = COALESCE(additional_costs, charges),
            rent_enrichment_status = 'done',
            rent_enrichment_at = @now
      WHERE warm_price IS NULL
        AND charges_included = 1
        AND price IS NOT NULL
        AND price > 0`,
    { now },
  );

  // A cold rent whose advert already stated the charges: the warm rent is the sum, no request.
  await tx.execute(
    `UPDATE listings
        SET cold_price = price,
            warm_price = price + charges,
            additional_costs = COALESCE(additional_costs, charges),
            rent_enrichment_status = 'done',
            rent_enrichment_at = @now
      WHERE warm_price IS NULL
        AND charges_included = 0
        AND charges IS NOT NULL
        AND charges > 0
        AND price IS NOT NULL
        AND price > 0`,
    { now },
  );

  await tx.execute(
    `UPDATE listings
        SET cold_price = COALESCE(cold_price, price),
            rent_enrichment_status = 'pending',
            rent_enrichment_at = @now
      WHERE rent_enrichment_status IS NULL
        AND warm_price IS NULL`,
    { now },
  );

  await tx.execute(
    `UPDATE listings
        SET rent_enrichment_status = 'done',
            rent_enrichment_at = COALESCE(rent_enrichment_at, @now)
      WHERE rent_enrichment_status IS NULL
        AND warm_price IS NOT NULL`,
    { now },
  );

  await tx.execute(
    `INSERT INTO rent_enrichment_queue (listing_id, provider, enqueued_at, next_attempt_at, attempts)
     SELECT l.id, l.provider, @now, @now, 0
       FROM listings l
      WHERE l.rent_enrichment_status = 'pending'
        AND l.manually_deleted = 0
        AND NOT EXISTS (SELECT 1 FROM rent_enrichment_queue q WHERE q.listing_id = l.id)`,
    { now },
  );
}

/**
 * @param {{ dialect: string, execute: Function, query: Function }} tx
 * @param {string} name
 * @param {string} type
 */
async function addColumn(tx, name, type) {
  if (tx.dialect === 'postgres') {
    await tx.execute(`ALTER TABLE listings ADD COLUMN IF NOT EXISTS ${name} ${type}`);
    return;
  }
  const columns = await tx.query(`PRAGMA table_info(listings)`);
  if (!columns.some((column) => column.name === name)) {
    await tx.execute(`ALTER TABLE listings ADD COLUMN ${name} ${type}`);
  }
}
