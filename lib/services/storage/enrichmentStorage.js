/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import db from './db.js';
import { ENRICHMENT_KIND_WARM_RENT } from './enrichmentSchema.js';

/**
 * Persistence for listing enrichment, the shared queue and per-provider backoff.
 *
 * Everything lives in fork tables. Upstream `listings` is only read.
 */

const ENRICHMENT_COLUMNS = `w.warm_price, w.cold_price, w.additional_costs, w.heating_costs, w.details,
            w.source AS enrichment_source, w.status AS enrichment_status,
            w.updated_at AS enrichment_at, w.attempts AS enrichment_attempts`;

/**
 * Attach enrichment columns to listing rows the API already loaded. Missing table or missing row
 * leaves the listing unchanged, so a reader never fails because enrichment has not run.
 *
 * The warm-rent aliases (`rent_enrichment_status`, `warm_rent_source`) stay on the payload so the
 * UI and the triage script keep reading the names they already use.
 *
 * @param {Object[]} listings
 * @returns {Promise<Object[]>}
 */
export async function attachEnrichment(listings) {
  if (!Array.isArray(listings) || listings.length === 0) return listings;
  try {
    if (!(await db.tableExists('listing_enrichment'))) return listings;

    const ids = listings.map((listing) => listing.id).filter(Boolean);
    if (ids.length === 0) return listings;

    const rows = await db.query(
      `SELECT listing_id AS id, warm_price, cold_price, additional_costs, heating_costs, details,
              source AS enrichment_source, status AS enrichment_status,
              updated_at AS enrichment_at, attempts AS enrichment_attempts
         FROM listing_enrichment
        WHERE listing_id IN (${ids.map((_, index) => `@id${index}`).join(', ')})`,
      Object.fromEntries(ids.map((id, index) => [`id${index}`, id])),
    );
    const byId = new Map(rows.map((row) => [row.id, row]));
    return listings.map((listing) => {
      const extra = byId.get(listing.id);
      if (extra == null) return listing;
      return {
        ...listing,
        ...extra,
        id: listing.id,
        warm_rent_source: extra.enrichment_source,
        rent_enrichment_status: extra.enrichment_status,
        rent_enrichment_at: extra.enrichment_at,
        rent_enrichment_attempts: extra.enrichment_attempts,
      };
    });
  } catch {
    return listings;
  }
}

/**
 * @param {Object|null} listing
 * @returns {Promise<Object|null>}
 */
export async function attachEnrichmentToListing(listing) {
  if (listing == null) return listing;
  const [attached] = await attachEnrichment([listing]);
  return attached;
}

/** @deprecated Use {@link attachEnrichment}. */
export const attachWarmRent = attachEnrichment;
/** @deprecated Use {@link attachEnrichmentToListing}. */
export const attachWarmRentToListing = attachEnrichmentToListing;

/**
 * @param {string} listingId
 * @returns {Promise<Object|undefined>}
 */
export async function getListingForEnrichment(listingId) {
  return db.get(
    `SELECT l.id, l.provider, l.link, l.price, l.charges_included, l.charges, l.manually_deleted,
            ${ENRICHMENT_COLUMNS},
            j.deal_type AS "dealType"
       FROM listings l
       JOIN jobs j ON j.id = l.job_id
       LEFT JOIN listing_enrichment w ON w.listing_id = l.id
      WHERE l.id = @listingId`,
    { listingId },
  );
}

/**
 * Write enrichment figures and status for one listing. Never touches `listings`.
 *
 * @param {string} listingId
 * @param {{
 *   warmPrice?: number|null,
 *   coldPrice?: number|null,
 *   additionalCosts?: number|null,
 *   heatingCosts?: number|null,
 *   details?: string|null,
 *   source?: string|null,
 *   status: string,
 *   attempts?: number,
 *   at?: number
 * }} fields
 * @returns {Promise<void>}
 */
export async function saveListingEnrichment(listingId, fields) {
  const at = fields.at ?? Date.now();
  await db.execute(
    `INSERT INTO listing_enrichment
        (listing_id, warm_price, cold_price, additional_costs, heating_costs, details, source, status, attempts, updated_at)
     VALUES (@listingId, @warmPrice, @coldPrice, @additionalCosts, @heatingCosts, @details, @source, @status, @attempts, @at)
     ON CONFLICT(listing_id) DO UPDATE SET
        warm_price = COALESCE(@warmPrice, listing_enrichment.warm_price),
        cold_price = COALESCE(@coldPrice, listing_enrichment.cold_price),
        additional_costs = COALESCE(@additionalCosts, listing_enrichment.additional_costs),
        heating_costs = COALESCE(@heatingCosts, listing_enrichment.heating_costs),
        details = COALESCE(@details, listing_enrichment.details),
        source = COALESCE(@source, listing_enrichment.source),
        status = @status,
        attempts = COALESCE(@attempts, listing_enrichment.attempts),
        updated_at = @at`,
    {
      listingId,
      warmPrice: fields.warmPrice ?? null,
      coldPrice: fields.coldPrice ?? null,
      additionalCosts: fields.additionalCosts ?? null,
      heatingCosts: fields.heatingCosts ?? null,
      details: fields.details ?? null,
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
export async function getListingEnrichment(listingId) {
  return db.get(`SELECT * FROM listing_enrichment WHERE listing_id = @listingId`, { listingId });
}

/**
 * Put a listing on the shared queue for one task kind.
 *
 * @param {string} listingId
 * @param {string} provider
 * @param {string} [kind]
 * @param {number} [now]
 * @returns {Promise<void>}
 */
export async function enqueueEnrichment(listingId, provider, kind = ENRICHMENT_KIND_WARM_RENT, now = Date.now()) {
  await db.execute(
    `INSERT INTO enrichment_queue (listing_id, kind, provider, enqueued_at, next_attempt_at, attempts)
     VALUES (@listingId, @kind, @provider, @now, @now, 0)
     ON CONFLICT(listing_id, kind) DO NOTHING`,
    { listingId, kind, provider, now },
  );
}

/**
 * Rebuild warm-rent queue rows still marked pending, and drop queue rows whose listing is gone.
 *
 * @param {number} [now]
 * @returns {Promise<void>}
 */
export async function requeuePendingEnrichment(now = Date.now()) {
  await db.execute(`DELETE FROM enrichment_queue WHERE listing_id NOT IN (SELECT id FROM listings)`);
  await db.execute(
    `INSERT INTO enrichment_queue (listing_id, kind, provider, enqueued_at, next_attempt_at, attempts)
     SELECT l.id, @kind, l.provider, @now, @now, COALESCE(w.attempts, 0)
       FROM listing_enrichment w
       JOIN listings l ON l.id = w.listing_id
      WHERE w.status = 'pending'
        AND l.manually_deleted = 0
        AND NOT EXISTS (
          SELECT 1 FROM enrichment_queue q WHERE q.listing_id = l.id AND q.kind = @kind
        )`,
    { now, kind: ENRICHMENT_KIND_WARM_RENT },
  );
}

/**
 * The next due task whose provider is not paused.
 *
 * @param {number} now
 * @returns {Promise<Object|undefined>}
 */
export async function nextDueEnrichment(now = Date.now()) {
  return db.get(
    `SELECT q.listing_id AS "listingId", q.kind, q.provider, q.attempts, q.enqueued_at AS "enqueuedAt"
       FROM enrichment_queue q
       LEFT JOIN enrichment_provider_state s ON s.provider = q.provider
      WHERE q.next_attempt_at <= @now
        AND (s.paused_until IS NULL OR s.paused_until <= @now)
      ORDER BY q.next_attempt_at ASC, q.enqueued_at ASC
      LIMIT 1`,
    { now },
  );
}

/**
 * @param {string} listingId
 * @param {string} [kind]
 * @returns {Promise<void>}
 */
export async function dequeueEnrichment(listingId, kind = ENRICHMENT_KIND_WARM_RENT) {
  await db.execute(`DELETE FROM enrichment_queue WHERE listing_id = @listingId AND kind = @kind`, {
    listingId,
    kind,
  });
}

/**
 * @param {string} listingId
 * @param {{ attempts: number, nextAttemptAt: number, lastError?: string|null, kind?: string }} fields
 * @returns {Promise<void>}
 */
export async function delayEnrichment(
  listingId,
  { attempts, nextAttemptAt, lastError = null, kind = ENRICHMENT_KIND_WARM_RENT },
) {
  await db.execute(
    `UPDATE enrichment_queue
        SET attempts = @attempts,
            next_attempt_at = @nextAttemptAt,
            last_error = @lastError
      WHERE listing_id = @listingId AND kind = @kind`,
    { listingId, kind, attempts, nextAttemptAt, lastError },
  );
}

/**
 * @param {string} provider
 * @returns {Promise<{ provider: string, paused_until: number|null, consecutive_blocks: number, daily_count: number, daily_count_date: string|null }>}
 */
export async function getProviderEnrichmentState(provider) {
  const row = await db.get(`SELECT * FROM enrichment_provider_state WHERE provider = @provider`, { provider });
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
    `INSERT INTO enrichment_provider_state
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
 * @param {string} today YYYY-MM-DD
 * @returns {Promise<number>}
 */
export async function enrichmentRequestsToday(today) {
  const row = await db.get(
    `SELECT COALESCE(SUM(daily_count), 0) AS total
       FROM enrichment_provider_state
      WHERE daily_count_date = @today`,
    { today },
  );
  return Number(row?.total ?? 0);
}

/**
 * @param {number} [now]
 * @returns {string}
 */
export function utcDay(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}
