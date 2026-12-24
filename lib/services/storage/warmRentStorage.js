/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import db from './db.js';

/**
 * Persistence for warm-rent figures, the enrichment queue and per-provider backoff.
 *
 * The queue is a table rather than an in-memory list so a restart continues the same work, and so
 * a stuck enrichment never sits on the scrape loop's call stack.
 */

/**
 * @param {string} listingId
 * @returns {Promise<Object|undefined>}
 */
export async function getListingForWarmRent(listingId) {
  return db.get(
    `SELECT l.id, l.provider, l.link, l.price, l.charges_included, l.charges,
            l.warm_price, l.cold_price, l.additional_costs, l.heating_costs,
            l.rent_enrichment_status, l.rent_enrichment_attempts, l.manually_deleted,
            j.deal_type AS "dealType"
       FROM listings l
       JOIN jobs j ON j.id = l.job_id
      WHERE l.id = @listingId`,
    { listingId },
  );
}

/**
 * Write the rent figures and the enrichment status of one listing.
 *
 * Never touches `price`.
 *
 * @param {string} listingId
 * @param {{
 *   warmPrice?: number|null,
 *   coldPrice?: number|null,
 *   additionalCosts?: number|null,
 *   heatingCosts?: number|null,
 *   chargesIncluded?: boolean|null,
 *   charges?: number|null,
 *   status: string,
 *   attempts?: number,
 *   at?: number
 * }} fields
 * @returns {Promise<void>}
 */
export async function saveWarmRentFigures(listingId, fields) {
  const at = fields.at ?? Date.now();
  await db.execute(
    `UPDATE listings
        SET warm_price = COALESCE(@warmPrice, warm_price),
            cold_price = COALESCE(@coldPrice, cold_price),
            additional_costs = COALESCE(@additionalCosts, additional_costs),
            heating_costs = COALESCE(@heatingCosts, heating_costs),
            charges_included = COALESCE(@chargesIncluded, charges_included),
            charges = COALESCE(@charges, charges),
            rent_enrichment_status = @status,
            rent_enrichment_at = @at,
            rent_enrichment_attempts = COALESCE(@attempts, rent_enrichment_attempts)
      WHERE id = @listingId`,
    {
      listingId,
      warmPrice: fields.warmPrice ?? null,
      coldPrice: fields.coldPrice ?? null,
      additionalCosts: fields.additionalCosts ?? null,
      heatingCosts: fields.heatingCosts ?? null,
      chargesIncluded: fields.chargesIncluded == null ? null : fields.chargesIncluded ? 1 : 0,
      charges: fields.charges ?? null,
      status: fields.status,
      at,
      attempts: fields.attempts ?? null,
    },
  );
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
    `INSERT INTO rent_enrichment_queue (listing_id, provider, enqueued_at, next_attempt_at, attempts)
     VALUES (@listingId, @provider, @now, @now, 0)
     ON CONFLICT(listing_id) DO NOTHING`,
    { listingId, provider, now },
  );
}

/**
 * Rebuild queue rows for listings still marked pending, after a restart or a migration.
 *
 * @param {number} [now]
 * @returns {Promise<void>}
 */
export async function requeuePendingWarmRent(now = Date.now()) {
  await db.execute(
    `INSERT INTO rent_enrichment_queue (listing_id, provider, enqueued_at, next_attempt_at, attempts)
     SELECT l.id, l.provider, @now, @now, COALESCE(l.rent_enrichment_attempts, 0)
       FROM listings l
      WHERE l.rent_enrichment_status = 'pending'
        AND l.manually_deleted = 0
        AND NOT EXISTS (SELECT 1 FROM rent_enrichment_queue q WHERE q.listing_id = l.id)`,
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
       FROM rent_enrichment_queue q
       LEFT JOIN rent_enrichment_provider_state s ON s.provider = q.provider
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
  await db.execute(`DELETE FROM rent_enrichment_queue WHERE listing_id = @listingId`, { listingId });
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
    `UPDATE rent_enrichment_queue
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
  const row = await db.get(`SELECT * FROM rent_enrichment_provider_state WHERE provider = @provider`, { provider });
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
    `INSERT INTO rent_enrichment_provider_state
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
       FROM rent_enrichment_provider_state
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
