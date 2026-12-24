/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/services/logger.js', () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { createTestDb, addJobs } from '../../helpers/testDb.js';
import * as listingsStorage from '../../../lib/services/storage/listingsStorage.js';
import {
  enrichmentRequestsToday,
  getProviderEnrichmentState,
  nextDueEnrichment,
  utcDay,
} from '../../../lib/services/storage/enrichmentStorage.js';
import { processNextEnrichment, settleAndEnqueueWarmRent } from '../../../lib/services/listings/enrichmentQueue.js';
import { ENRICHMENT_DEFAULTS } from '../../../lib/services/listings/enrichmentConfig.js';
import db from '../../../lib/services/storage/db.js';

const listing = (hash, overrides = {}) => ({
  id: hash,
  price: 2300,
  currency: 'EUR',
  size: 80,
  rooms: 2,
  title: `Flat ${hash}`,
  image: null,
  description: 'nice',
  address: '40227 Düsseldorf',
  link: `https://www.immobilienscout24.de/expose/${hash}`,
  ...overrides,
});

const config =
  (overrides = {}) =>
  async () => ({
    ...ENRICHMENT_DEFAULTS,
    minDelaySeconds: 30,
    maxDelaySeconds: 90,
    ...overrides,
  });

async function storeAndSettle(provider, items) {
  await listingsStorage.storeListings('job-1', provider, items);
  for (const item of items) {
    await settleAndEnqueueWarmRent(item, { providerId: provider, dealType: 'rent' });
  }
}

async function enrichmentOf(hash) {
  return db.get(
    `SELECT l.price, w.warm_price, w.cold_price, w.additional_costs, w.status, w.attempts, w.source
       FROM listings l
       LEFT JOIN listing_enrichment w ON w.listing_id = l.id
      WHERE l.hash = @hash`,
    { hash },
  );
}

describe('enrichment queue', () => {
  beforeEach(async () => {
    await createTestDb();
    await addJobs('job-1');
  });

  it('does not add enrichment columns to the upstream listings table', async () => {
    const columns =
      db.dialect === 'postgres'
        ? await db.query(`SELECT column_name AS name FROM information_schema.columns WHERE table_name = 'listings'`)
        : await db.query(`PRAGMA table_info(listings)`);
    expect(columns.map((column) => column.name)).not.toContain('warm_price');
    expect(await db.tableExists('listing_enrichment')).toBe(true);
    expect(await db.tableExists('enrichment_queue')).toBe(true);
    expect(await db.tableExists('enrichment_provider_state')).toBe(true);
  });

  it('fills warm rent from the card when the scrape already knows it, without queueing', async () => {
    await storeAndSettle('wgGesucht', [
      listing('wg-1', {
        price: 599,
        chargesIncluded: true,
        warmPrice: 599,
        link: 'https://www.wg-gesucht.de/x.1.html',
      }),
    ]);

    expect(await enrichmentOf('wg-1')).toMatchObject({ warm_price: 599, status: 'done', source: 'scrape' });
    expect(await nextDueEnrichment()).toBeUndefined();
  });

  it('queues an ImmoScout rental whose card only carried the cold rent', async () => {
    await storeAndSettle('immoscout', [listing('168963883')]);
    const row = await enrichmentOf('168963883');
    expect(row.price).toBe(2300);
    expect(row.warm_price).toBeNull();
    expect(row.status).toBe('pending');
    expect(await nextDueEnrichment()).toMatchObject({ provider: 'immoscout', kind: 'warm_rent' });
  });

  it('marks a provider without an extractor unsupported and does not queue it', async () => {
    await storeAndSettle('immowelt', [listing('iw-1')]);
    expect((await enrichmentOf('iw-1')).status).toBe('unsupported');
    expect(await nextDueEnrichment()).toBeUndefined();
  });

  it('writes the figures the extractor read and leaves the listed price alone', async () => {
    await storeAndSettle('immoscout', [listing('168963883')]);
    const extract = vi.fn(async () => ({
      ok: true,
      figures: { warmPrice: 2780, coldPrice: 2300, additionalCosts: 480, heatingCosts: null },
    }));

    const step = await processNextEnrichment({
      extract,
      readConfig: config(),
      random: () => 0,
    });

    expect(step.processed).toBe(true);
    expect(step.waitMs).toBe(30_000);
    expect(await enrichmentOf('168963883')).toMatchObject({
      price: 2300,
      warm_price: 2780,
      cold_price: 2300,
      additional_costs: 480,
      status: 'done',
      source: 'detail',
    });
    expect(await nextDueEnrichment()).toBeUndefined();
  });

  it('pauses a provider after a 403 and retries the listing later', async () => {
    await storeAndSettle('immoscout', [listing('168963883')]);
    const now = Date.now();
    const extract = vi.fn(async () => ({ ok: false, blocked: true, reason: 'blocked (403)' }));

    await processNextEnrichment({ extract, readConfig: config(), random: () => 0, now: () => now });

    const state = await getProviderEnrichmentState('immoscout');
    expect(state.consecutive_blocks).toBe(1);
    expect(state.paused_until).toBe(now + 300_000);
    expect(await nextDueEnrichment(now)).toBeUndefined();
    expect(await nextDueEnrichment(now + 300_000)).toMatchObject({ provider: 'immoscout', kind: 'warm_rent' });

    const row = await enrichmentOf('168963883');
    expect(row.status).toBe('pending');
    expect(row.attempts).toBe(1);
  });

  it('marks the listing failed after the configured retry count', async () => {
    await storeAndSettle('immoscout', [listing('168963883')]);
    const extract = vi.fn(async () => ({ ok: false, blocked: false, reason: 'timeout' }));
    let now = Date.now();

    for (let i = 0; i < 3; i += 1) {
      await processNextEnrichment({
        extract,
        readConfig: config({ maxRetries: 3, minDelaySeconds: 0, maxDelaySeconds: 0 }),
        random: () => 0,
        now: () => now,
      });
      now += 1;
    }

    expect((await enrichmentOf('168963883')).status).toBe('failed');
    expect(await nextDueEnrichment(now)).toBeUndefined();
  });

  it('stops for the day once the daily cap is reached', async () => {
    await storeAndSettle('immoscout', [listing('a'), listing('b')]);
    const now = Date.now();
    const extract = vi.fn(async () => ({
      ok: true,
      figures: { warmPrice: 2780, coldPrice: 2300, additionalCosts: 480, heatingCosts: null },
    }));

    await processNextEnrichment({
      extract,
      readConfig: config({ dailyCap: 1 }),
      random: () => 0,
      now: () => now,
    });

    expect(await enrichmentRequestsToday(utcDay(now))).toBe(1);
    const second = await processNextEnrichment({
      extract,
      readConfig: config({ dailyCap: 1 }),
      random: () => 0,
      now: () => now,
    });
    expect(second.processed).toBe(false);
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it('does nothing while enrichment is switched off', async () => {
    await storeAndSettle('immoscout', [listing('168963883')]);
    const extract = vi.fn();
    const step = await processNextEnrichment({ extract, readConfig: config({ enabled: false }) });
    expect(step.processed).toBe(false);
    expect(extract).not.toHaveBeenCalled();
  });

  it('does not fail when the listing was hard-deleted and left an orphan enrichment row', async () => {
    await storeAndSettle('immoscout', [listing('168963883')]);
    const stored = await db.get(`SELECT id FROM listings WHERE hash = '168963883'`);
    await db.execute(`DELETE FROM listings WHERE id = @id`, { id: stored.id });

    const step = await processNextEnrichment({
      extract: vi.fn(),
      readConfig: config({ minDelaySeconds: 0, maxDelaySeconds: 0 }),
    });
    expect(step.processed).toBe(true);
    expect(await nextDueEnrichment()).toBeUndefined();
  });
});
