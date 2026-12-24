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
  nextDueWarmRent,
  utcDay,
} from '../../../lib/services/storage/warmRentStorage.js';
import { processNextWarmRent } from '../../../lib/services/listings/warmRentEnrichmentQueue.js';
import { WARM_RENT_ENRICHMENT_DEFAULTS } from '../../../lib/services/listings/warmRentConfig.js';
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
    ...WARM_RENT_ENRICHMENT_DEFAULTS,
    minDelaySeconds: 30,
    maxDelaySeconds: 90,
    ...overrides,
  });

describe('warm-rent enrichment queue', () => {
  beforeEach(async () => {
    await createTestDb();
    await addJobs('job-1');
  });

  it('fills warm rent from the card when the scrape already knows it, without queueing', async () => {
    await listingsStorage.storeListings('job-1', 'wgGesucht', [
      listing('wg-1', {
        price: 599,
        chargesIncluded: true,
        warmPrice: 599,
        link: 'https://www.wg-gesucht.de/x.1.html',
      }),
    ]);

    const row = await db.get(`SELECT warm_price, rent_enrichment_status FROM listings WHERE hash = 'wg-1'`);
    expect(row).toEqual({ warm_price: 599, rent_enrichment_status: 'done' });
    expect(await nextDueWarmRent()).toBeUndefined();
  });

  it('queues an ImmoScout rental whose card only carried the cold rent', async () => {
    await listingsStorage.storeListings('job-1', 'immoscout', [listing('168963883')]);
    const row = await db.get(
      `SELECT price, cold_price, warm_price, rent_enrichment_status FROM listings WHERE hash = '168963883'`,
    );
    expect(row.price).toBe(2300);
    expect(row.warm_price).toBeNull();
    expect(row.rent_enrichment_status).toBe('pending');
    expect(await nextDueWarmRent()).toMatchObject({ provider: 'immoscout' });
  });

  it('marks a provider without an extractor unsupported and does not queue it', async () => {
    await listingsStorage.storeListings('job-1', 'immowelt', [listing('iw-1')]);
    const row = await db.get(`SELECT rent_enrichment_status FROM listings WHERE hash = 'iw-1'`);
    expect(row.rent_enrichment_status).toBe('unsupported');
    expect(await nextDueWarmRent()).toBeUndefined();
  });

  it('writes the figures the extractor read and leaves the listed price alone', async () => {
    await listingsStorage.storeListings('job-1', 'immoscout', [listing('168963883')]);
    const extract = vi.fn(async () => ({
      ok: true,
      figures: { warmPrice: 2780, coldPrice: 2300, additionalCosts: 480, heatingCosts: null },
    }));

    const step = await processNextWarmRent({
      extract,
      readConfig: config(),
      random: () => 0,
    });

    expect(step.processed).toBe(true);
    expect(step.waitMs).toBe(30_000);
    const row = await db.get(
      `SELECT price, warm_price, cold_price, additional_costs, rent_enrichment_status FROM listings WHERE hash = '168963883'`,
    );
    expect(row).toEqual({
      price: 2300,
      warm_price: 2780,
      cold_price: 2300,
      additional_costs: 480,
      rent_enrichment_status: 'done',
    });
    expect(await nextDueWarmRent()).toBeUndefined();
  });

  it('pauses a provider after a 403 and retries the listing later', async () => {
    await listingsStorage.storeListings('job-1', 'immoscout', [listing('168963883')]);
    const now = Date.now();
    const extract = vi.fn(async () => ({ ok: false, blocked: true, reason: 'blocked (403)' }));

    await processNextWarmRent({ extract, readConfig: config(), random: () => 0, now: () => now });

    const state = await getProviderEnrichmentState('immoscout');
    expect(state.consecutive_blocks).toBe(1);
    expect(state.paused_until).toBe(now + 300_000);
    expect(await nextDueWarmRent(now)).toBeUndefined();
    expect(await nextDueWarmRent(now + 300_000)).toMatchObject({ provider: 'immoscout' });

    const row = await db.get(
      `SELECT rent_enrichment_status, rent_enrichment_attempts FROM listings WHERE hash = '168963883'`,
    );
    expect(row.rent_enrichment_status).toBe('pending');
    expect(row.rent_enrichment_attempts).toBe(1);
  });

  it('marks the listing failed after the configured retry count', async () => {
    await listingsStorage.storeListings('job-1', 'immoscout', [listing('168963883')]);
    const extract = vi.fn(async () => ({ ok: false, blocked: false, reason: 'timeout' }));
    let now = Date.now();

    for (let i = 0; i < 3; i += 1) {
      await processNextWarmRent({
        extract,
        readConfig: config({ maxRetries: 3, minDelaySeconds: 0, maxDelaySeconds: 0 }),
        random: () => 0,
        now: () => now,
      });
      now += 1;
    }

    const row = await db.get(`SELECT rent_enrichment_status FROM listings WHERE hash = '168963883'`);
    expect(row.rent_enrichment_status).toBe('failed');
    expect(await nextDueWarmRent(now)).toBeUndefined();
  });

  it('stops for the day once the daily cap is reached', async () => {
    await listingsStorage.storeListings('job-1', 'immoscout', [listing('a'), listing('b')]);
    const now = Date.now();
    const extract = vi.fn(async () => ({
      ok: true,
      figures: { warmPrice: 2780, coldPrice: 2300, additionalCosts: 480, heatingCosts: null },
    }));

    await processNextWarmRent({
      extract,
      readConfig: config({ dailyCap: 1 }),
      random: () => 0,
      now: () => now,
    });

    expect(await enrichmentRequestsToday(utcDay(now))).toBe(1);
    const second = await processNextWarmRent({
      extract,
      readConfig: config({ dailyCap: 1 }),
      random: () => 0,
      now: () => now,
    });
    expect(second.processed).toBe(false);
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it('does nothing while enrichment is switched off', async () => {
    await listingsStorage.storeListings('job-1', 'immoscout', [listing('168963883')]);
    const extract = vi.fn();
    const step = await processNextWarmRent({ extract, readConfig: config({ enabled: false }) });
    expect(step.processed).toBe(false);
    expect(extract).not.toHaveBeenCalled();
  });
});
