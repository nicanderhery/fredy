/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { describe, expect, it } from 'vitest';
import { figuresFromListing, warmRentKnown } from '../../../lib/services/listings/warmRentFigures.js';
import {
  enrichmentDelayMs,
  providerBackoffMs,
  readEnrichmentConfig,
  ENRICHMENT_DEFAULTS,
} from '../../../lib/services/listings/enrichmentConfig.js';

describe('figuresFromListing', () => {
  it('treats a rent quoted with the charges as the warm rent', () => {
    expect(figuresFromListing({ price: 599, chargesIncluded: true })).toMatchObject({
      warmPrice: 599,
      coldPrice: null,
    });
  });

  it('adds stated charges to a cold rent', () => {
    expect(figuresFromListing({ price: 800, chargesIncluded: false, charges: 220 })).toMatchObject({
      warmPrice: 1020,
      coldPrice: 800,
      additionalCosts: 220,
    });
  });

  it('does not invent a warm rent from an unlabelled card price', () => {
    const figures = figuresFromListing({ price: 2300 });
    expect(figures.warmPrice).toBeNull();
    expect(warmRentKnown(figures)).toBe(false);
  });
});

describe('warm-rent enrichment config', () => {
  it('defaults to a 30-90 s delay and a daily cap of 200', async () => {
    const config = await readEnrichmentConfig({ config: {}, env: {} });
    expect(config).toMatchObject(ENRICHMENT_DEFAULTS);
  });

  it('lets the environment switch the queue off', async () => {
    const legacy = await readEnrichmentConfig({
      config: { warmRentEnrichment: { enabled: true } },
      env: { FREDY_WARM_RENT_ENRICHMENT: '0' },
    });
    expect(legacy.enabled).toBe(false);

    const generic = await readEnrichmentConfig({
      config: { enrichment: { enabled: true } },
      env: { FREDY_ENRICHMENT: '0' },
    });
    expect(generic.enabled).toBe(false);
  });

  it('draws the delay from the configured range', () => {
    expect(enrichmentDelayMs({ minDelaySeconds: 30, maxDelaySeconds: 90 }, () => 0)).toBe(30_000);
    expect(enrichmentDelayMs({ minDelaySeconds: 30, maxDelaySeconds: 90 }, () => 1)).toBe(90_000);
  });

  it('doubles the provider pause after each consecutive block', () => {
    const config = { backoffBaseSeconds: 300, backoffMaxSeconds: 21_600 };
    expect(providerBackoffMs(config, 1)).toBe(300_000);
    expect(providerBackoffMs(config, 2)).toBe(600_000);
    expect(providerBackoffMs(config, 3)).toBe(1_200_000);
  });
});
