/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Fork-only enrichment tables. They sit beside upstream Fredy's schema: no columns are added to
 * `listings`, and none of these tables declare a foreign key, so an upstream migration that
 * rebuilds `listings` cannot fail on a constraint we introduced.
 *
 * `listing_enrichment` is one row per listing. Warm-rent figures live in typed columns today;
 * `details` is a JSON bag for later enrichment kinds. The queue is shared: `kind` names the task
 * (`warm_rent`, and whatever comes next).
 *
 * PostgreSQL types are listed here so `postgresColumnTypes()` can include them without describing
 * the tables in the upstream baseline.
 */

/** The enrichment task that reads warm / cold rent from a detail page. */
export const ENRICHMENT_KIND_WARM_RENT = 'warm_rent';

/**
 * @param {'sqlite' | 'postgres'} dialect
 * @returns {string[]}
 */
export function enrichmentTableStatements(dialect) {
  const real = dialect === 'postgres' ? 'DOUBLE PRECISION' : 'REAL';
  const integer = dialect === 'postgres' ? 'BIGINT' : 'INTEGER';
  return [
    `CREATE TABLE IF NOT EXISTS listing_enrichment (
      listing_id        TEXT PRIMARY KEY,
      warm_price        ${real},
      cold_price        ${real},
      additional_costs  ${real},
      heating_costs     ${real},
      details           TEXT,
      source            TEXT,
      status            TEXT    NOT NULL,
      attempts          ${integer} NOT NULL DEFAULT 0,
      updated_at        ${integer}
    )`,
    `CREATE TABLE IF NOT EXISTS enrichment_queue (
      listing_id      TEXT    NOT NULL,
      kind            TEXT    NOT NULL,
      provider        TEXT    NOT NULL,
      enqueued_at     ${integer} NOT NULL,
      next_attempt_at ${integer} NOT NULL,
      attempts        ${integer} NOT NULL DEFAULT 0,
      last_error      TEXT,
      PRIMARY KEY (listing_id, kind)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_enrichment_queue_due ON enrichment_queue (next_attempt_at, enqueued_at)`,
    `CREATE TABLE IF NOT EXISTS enrichment_provider_state (
      provider            TEXT PRIMARY KEY,
      paused_until        ${integer},
      consecutive_blocks  ${integer} NOT NULL DEFAULT 0,
      daily_count         ${integer} NOT NULL DEFAULT 0,
      daily_count_date    TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS fork_schema_migrations (
      name        TEXT PRIMARY KEY,
      checksum    TEXT NOT NULL,
      applied_at  TEXT NOT NULL
    )`,
  ];
}

/**
 * Column types of the fork tables on PostgreSQL, for the database-copy check.
 *
 * @returns {Record<string, Record<string, string>>}
 */
export function enrichmentPostgresColumnTypes() {
  return {
    listing_enrichment: {
      listing_id: 'TEXT',
      warm_price: 'DOUBLE PRECISION',
      cold_price: 'DOUBLE PRECISION',
      additional_costs: 'DOUBLE PRECISION',
      heating_costs: 'DOUBLE PRECISION',
      details: 'TEXT',
      source: 'TEXT',
      status: 'TEXT',
      attempts: 'BIGINT',
      updated_at: 'BIGINT',
    },
    enrichment_queue: {
      listing_id: 'TEXT',
      kind: 'TEXT',
      provider: 'TEXT',
      enqueued_at: 'BIGINT',
      next_attempt_at: 'BIGINT',
      attempts: 'BIGINT',
      last_error: 'TEXT',
    },
    enrichment_provider_state: {
      provider: 'TEXT',
      paused_until: 'BIGINT',
      consecutive_blocks: 'BIGINT',
      daily_count: 'BIGINT',
      daily_count_date: 'TEXT',
    },
    fork_schema_migrations: {
      name: 'TEXT',
      checksum: 'TEXT',
      applied_at: 'TEXT',
    },
  };
}
