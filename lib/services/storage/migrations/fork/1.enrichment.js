/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { ENRICHMENT_KIND_WARM_RENT, enrichmentTableStatements } from '../../enrichmentSchema.js';

/**
 * Create the enrichment tables and fill what the stored listings already decide for warm rent.
 *
 * Idempotent: every statement is `IF NOT EXISTS` or an insert that skips a listing already present.
 * Reads `listings` and `jobs`; never alters them.
 *
 * @param {{ dialect: 'sqlite' | 'postgres', execute: Function }} tx
 */
export async function up(tx) {
  for (const sql of enrichmentTableStatements(tx.dialect)) {
    await tx.execute(sql);
  }

  const now = Date.now();

  await tx.execute(
    `INSERT INTO listing_enrichment
        (listing_id, warm_price, cold_price, additional_costs, heating_costs, source, status, attempts, updated_at)
     SELECT l.id,
            l.price,
            CASE WHEN l.charges IS NOT NULL AND l.charges > 0 AND l.charges < l.price THEN l.price - l.charges END,
            l.charges,
            NULL,
            'backfill',
            'done',
            0,
            @now
       FROM listings l
      WHERE l.charges_included = 1
        AND l.price IS NOT NULL
        AND l.price > 0
        AND NOT EXISTS (SELECT 1 FROM listing_enrichment w WHERE w.listing_id = l.id)`,
    { now },
  );

  await tx.execute(
    `INSERT INTO listing_enrichment
        (listing_id, warm_price, cold_price, additional_costs, heating_costs, source, status, attempts, updated_at)
     SELECT l.id,
            l.price + l.charges,
            l.price,
            l.charges,
            NULL,
            'backfill',
            'done',
            0,
            @now
       FROM listings l
      WHERE l.charges_included = 0
        AND l.charges IS NOT NULL
        AND l.charges > 0
        AND l.price IS NOT NULL
        AND l.price > 0
        AND NOT EXISTS (SELECT 1 FROM listing_enrichment w WHERE w.listing_id = l.id)`,
    { now },
  );

  await tx.execute(
    `INSERT INTO listing_enrichment
        (listing_id, warm_price, cold_price, additional_costs, heating_costs, source, status, attempts, updated_at)
     SELECT l.id, NULL, l.price, l.charges, NULL, 'backfill', 'pending', 0, @now
       FROM listings l
       LEFT JOIN jobs j ON j.id = l.job_id
      WHERE l.manually_deleted = 0
        AND (j.deal_type IS NULL OR j.deal_type != 'buy')
        AND NOT EXISTS (SELECT 1 FROM listing_enrichment w WHERE w.listing_id = l.id)`,
    { now },
  );

  await tx.execute(
    `INSERT INTO listing_enrichment
        (listing_id, warm_price, cold_price, additional_costs, heating_costs, source, status, attempts, updated_at)
     SELECT l.id, NULL, NULL, NULL, NULL, 'backfill', 'unsupported', 0, @now
       FROM listings l
      WHERE NOT EXISTS (SELECT 1 FROM listing_enrichment w WHERE w.listing_id = l.id)`,
    { now },
  );

  await tx.execute(
    `INSERT INTO enrichment_queue (listing_id, kind, provider, enqueued_at, next_attempt_at, attempts)
     SELECT l.id, @kind, l.provider, @now, @now, 0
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
