/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import db from './db.js';

/**
 * Persistence for warm-rent figures, the enrichment queue and per-provider backoff.
 *
 * Everything lives in fork tables keyed by listing id. Upstream `listings` is only read.
 */

const WARM_RENT_COLUMNS = `w.warm_price, w.cold_price, w.additional_costs, w.heating_costs,
            w.source AS warm_rent_source, w.status AS rent_enrichment_status,
            w.updated_at AS rent_enrichment_at, w.attempts AS rent_enrichment_attempts`;

/**
 * Attach warm-rent columns to listing rows the API already loaded. Missing table or missing row
 * leaves the listing unchanged, so a reader never fails because enrichment has not run.
 *
 * @param {Object[]} listings
 * @returns {Promise<Object[]>}
 */
export async function attachWarmRent(listings) {
  if (!Array.isArray(listings) || listings.length === 0) return listings;
  try {
    if (!(await db.tableExists('listing_warm_rent'))) return listings;

    const ids = listings.map((listing) => listing.id).filter(Boolean);
    if (ids.length === 0) return listings;

    const rows = await db.query(
      `SELECT listing_id AS id, warm_price, cold_price, additional_costs, heating_costs,
              source AS warm_rent_source, status AS rent_enrichment_status,
              updated_at AS rent_enrichment_at, attempts AS rent_enrichment_attempts
         FROM listing_warm_rent
        WHERE listing_id IN (${ids.map((_, index) => `@id${index}`).join(', ')})`,
      Object.fromEntries(ids.map((id, index) => [`id${index}`, id])),
    );
    const byId = new Map(rows.map((row) => [row.id, row]));
    return listings.map((listing) => {
      const extra = byId.get(listing.id);
      return extra == null ? listing : { ...listing, ...extra, id: listing.id };
    });
  } catch {
    // A mocked listings route, or a database that has not run the fork migrations yet, must still
    // answer with the upstream listing rows.
    return listings;
  }
}

/**
 * @param {Object|null} listing
 * @returns {Promise<Object|null>}
 */
export async function attachWarmRentToListing(listing) {
  if (listing == null) return listing;
  const [attached] = await attachWarmRent([listing]);
  return attached;
}

/**
 * @param {string} listingId
 * @returns {Promise<Object|undefined>}
 */
export async function getListingForWarmRent(listingId) {
  return db.get(
    `SELECT l.id, l.provider, l.link, l.price, l.charges_included, l.charges, l.manually_deleted,
            ${WARM_RENT_COLUMNS},
            j.deal_type AS "dealType"
       FROM listings l
       JOIN jobs j ON j.id = l.job_id
       LEFT JOIN listing_warm_rent w ON w.listing_id = l.id
      WHERE l.id = @listingId`,
    { listingId },
  );
}

/**
 * Write the rent figures and the enrichment status of one listing into the fork table.
 *
 * Never touches `listings`.
 *
 * @param {string} listingId
 * @param {{
 *   warmPrice?: number|null,
 *   coldPrice?: number|null,
 *   additionalCosts?: number|null,
 *   heatingCosts?: number|null,
 *   source?: string|null,
 *   status: string,
 *   attempts?: number,
 *   at?: number
 * }} fields
 * @returns {Promise<void>}
 */
export async function saveWarmRentFigures(listingId, fields) {
  const at = fields.at ?? Date.now();
  await db.execute(
    `INSERT INTO listing_warm_rent
        (listing_id, warm_price, cold_price, additional_costs, heating_costs, source, status, attempts, updated_at)
     VALUES (@listingId, @warmPrice, @coldPrice, @additionalCosts, @heatingCosts, @source, @status, @attempts, @at)
     ON CONFLICT(listing_id) DO UPDATE SET
        warm_price = COALESCE(@warmPrice, listing_warm_rent.warm_price),
        cold_price = COALESCE(@coldPrice, listing_warm_rent.cold_price),
        additional_costs = COALESCE(@additionalCosts, listing_warm_rent.additional_costs),
        heating_costs = COALESCE(@heatingCosts, listing_warm_rent.heating_costs),
        source = COALESCE(@source, listing_warm_rent.source),
        status = @status,
        attempts = COALESCE(@attempts, listing_warm_rent.attempts),
        updated_at = @at`,
    {
      listingId,
      warmPrice: fields.warmPrice ?? null,
      coldPrice: fields.coldPrice ?? null,
      additionalCosts: fields.additionalCosts ?? null,
      heatingCosts: fields.heatingCosts ?? null,
      source: fields.source ?? null,
      status: fields.status,
      attempts: fields.attempts ?? 0,
      at,
    },
  );
}

/**
 * @param {string} listingId
 * @returns {Promise<Object|undefined>}
 */
export async function getWarmRentRow(listingId) {
  return db.get(`SELECT * FROM listing_warm_rent WHERE listing_id = @listingId`, { listingId });
}

/**
 * Put a listing on the queue, or leave the existing row as it is.
 *
 * @param {string} listingId
 * @param {string} provider
 * @param {number} [now]
 * @returns {Promise<void>}
 */
export async function enqueueWarmRent(listingId, provider, now = Date.now()) {
  await db.execute(
    `INSERT INTO warm_rent_queue (listing_id, provider, enqueued_at, next_attempt_at, attempts)
     VALUES (@listingId, @provider, @now, @now, 0)
     ON CONFLICT(listing_id) DO NOTHING`,
    { listingId, provider, now },
  );
}

/**
 * Rebuild queue rows for listings still marked pending, and drop queue rows whose listing is gone.
 *
 * @param {number} [now]
 * @returns {Promise<void>}
 */
export async function requeuePendingWarmRent(now = Date.now()) {
  await db.execute(
    `DELETE FROM warm_rent_queue
      WHERE listing_id NOT IN (SELECT id FROM listings)`,
  );
  await db.execute(
    `INSERT INTO warm_rent_queue (listing_id, provider, enqueued_at, next_attempt_at, attempts)
     SELECT l.id, l.provider, @now, @now, COALESCE(w.attempts, 0)
       FROM listing_warm_rent w
       JOIN listings l ON l.id = w.listing_id
      WHERE w.status = 'pending'
        AND l.manually_deleted = 0
        AND NOT EXISTS (SELECT 1 FROM warm_rent_queue q WHERE q.listing_id = l.id)`,
    { now },
  );
}

/**
 * The next listing whose provider is not paused and whose retry time has come.
 *
 * @param {number} now
 * @returns {Promise<Object|undefined>}
 */
export async function nextDueWarmRent(now = Date.now()) {
  return db.get(
    `SELECT q.listing_id AS "listingId", q.provider, q.attempts, q.enqueued_at AS "enqueuedAt"
       FROM warm_rent_queue q
       LEFT JOIN warm_rent_provider_state s ON s.provider = q.provider
      WHERE q.next_attempt_at <= @now
        AND (s.paused_until IS NULL OR s.paused_until <= @now)
      ORDER BY q.next_attempt_at ASC, q.enqueued_at ASC
      LIMIT 1`,
    { now },
  );
}

/**
 * @param {string} listingId
 * @returns {Promise<void>}
 */
export async function dequeueWarmRent(listingId) {
  await db.execute(`DELETE FROM warm_rent_queue WHERE listing_id = @listingId`, { listingId });
}

/**
 * Keep the listing on the queue and try again later.
 *
 * @param {string} listingId
 * @param {{ attempts: number, nextAttemptAt: number, lastError?: string|null }} fields
 * @returns {Promise<void>}
 */
export async function delayWarmRent(listingId, { attempts, nextAttemptAt, lastError = null }) {
  await db.execute(
    `UPDATE warm_rent_queue
        SET attempts = @attempts,
            next_attempt_at = @nextAttemptAt,
            last_error = @lastError
      WHERE listing_id = @listingId`,
    { listingId, attempts, nextAttemptAt, lastError },
  );
}

/**
 * @param {string} provider
 * @returns {Promise<{ provider: string, paused_until: number|null, consecutive_blocks: number, daily_count: number, daily_count_date: string|null }>}
 */
export async function getProviderEnrichmentState(provider) {
  const row = await db.get(`SELECT * FROM warm_rent_provider_state WHERE provider = @provider`, { provider });
  return (
    row ?? {
      provider,
      paused_until: null,
      consecutive_blocks: 0,
      daily_count: 0,
      daily_count_date: null,
    }
  );
}

/**
 * @param {string} provider
 * @param {{ pausedUntil?: number|null, consecutiveBlocks?: number, dailyCount?: number, dailyCountDate?: string|null }} fields
 * @returns {Promise<void>}
 */
export async function saveProviderEnrichmentState(provider, fields) {
  const current = await getProviderEnrichmentState(provider);
  await db.execute(
    `INSERT INTO warm_rent_provider_state
        (provider, paused_until, consecutive_blocks, daily_count, daily_count_date)
     VALUES (@provider, @pausedUntil, @consecutiveBlocks, @dailyCount, @dailyCountDate)
     ON CONFLICT(provider) DO UPDATE SET
        paused_until = @pausedUntil,
        consecutive_blocks = @consecutiveBlocks,
        daily_count = @dailyCount,
        daily_count_date = @dailyCountDate`,
    {
      provider,
      pausedUntil: fields.pausedUntil !== undefined ? fields.pausedUntil : current.paused_until,
      consecutiveBlocks: fields.consecutiveBlocks ?? current.consecutive_blocks ?? 0,
      dailyCount: fields.dailyCount ?? current.daily_count ?? 0,
      dailyCountDate: fields.dailyCountDate !== undefined ? fields.dailyCountDate : current.daily_count_date,
    },
  );
}

/**
 * How many enrichment requests have already gone out today, across every provider.
 *
 * @param {string} today YYYY-MM-DD
 * @returns {Promise<number>}
 */
export async function enrichmentRequestsToday(today) {
  const row = await db.get(
    `SELECT COALESCE(SUM(daily_count), 0) AS total
       FROM warm_rent_provider_state
      WHERE daily_count_date = @today`,
    { today },
  );
  return Number(row?.total ?? 0);
}

/**
 * UTC calendar day, the key the daily cap is counted on.
 *
 * @param {number} [now]
 * @returns {string}
 */
export function utcDay(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}
