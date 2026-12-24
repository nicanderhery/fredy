/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import {
  hasWarmRentExtractor,
  isBlockedResponse,
  readImmoscoutRentFigures,
  readKleinanzeigenRentFigures,
  readWgGesuchtRentFigures,
  warmRentExtractor,
} from '../../../lib/services/listings/warmRentExtractors.js';

const fixture = (name) => fs.readFileSync(path.resolve('test/testFixtures', name), 'utf8');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ImmoScout warm-rent extractor', () => {
  const detail = JSON.parse(fixture('immoscout_detail.json'));

  it('reads Kaltmiete, Warmmiete, Nebenkosten and Gesamtmiete from the recorded exposé', () => {
    expect(readImmoscoutRentFigures(detail)).toEqual({
      warmPrice: 2780,
      coldPrice: 2300,
      additionalCosts: 480,
      heatingCosts: null,
    });
  });

  it('asks the mobile exposé API and never a public HTML page', async () => {
    const calls = [];
    vi.stubGlobal('fetch', async (url) => {
      calls.push(String(url));
      return { ok: true, status: 200, text: async () => fixture('immoscout_detail.json') };
    });

    const result = await warmRentExtractor('immoscout').extract({
      link: 'https://www.immobilienscout24.de/expose/168963883',
    });

    expect(calls).toEqual(['https://api.mobile.immobilienscout24.de/expose/168963883']);
    expect(result).toEqual({
      ok: true,
      figures: { warmPrice: 2780, coldPrice: 2300, additionalCosts: 480, heatingCosts: null },
    });
  });

  it('treats a 403 from the exposé API as a bot wall', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 403, text: async () => 'Access Denied' }));
    const result = await warmRentExtractor('immoscout').extract({
      link: 'https://www.immobilienscout24.de/expose/168963883',
    });
    expect(result).toMatchObject({ ok: false, blocked: true });
  });
});

describe('Kleinanzeigen and WG-Gesucht readers', () => {
  it('reads Warmmiete, Nebenkosten and Heizkosten from a Kleinanzeigen attribute list', () => {
    const html = `
      <ul>
        <li class="addetailslist--detail">Kaltmiete<span class="addetailslist--detail--value">800 €</span></li>
        <li class="addetailslist--detail">Nebenkosten<span class="addetailslist--detail--value">150 €</span></li>
        <li class="addetailslist--detail">Heizkosten<span class="addetailslist--detail--value">70 €</span></li>
        <li class="addetailslist--detail">Warmmiete<span class="addetailslist--detail--value">1.020 €</span></li>
      </ul>`;
    expect(readKleinanzeigenRentFigures(html, 800)).toEqual({
      warmPrice: 1020,
      coldPrice: 800,
      additionalCosts: 150,
      heatingCosts: 70,
    });
  });

  it('reads Gesamtmiete and Miete from the recorded WG-Gesucht exposé', () => {
    expect(readWgGesuchtRentFigures(fixture('wgGesucht_detail.html'), 599)).toMatchObject({
      warmPrice: 599,
      coldPrice: 599,
    });
  });
});

describe('extractor registry', () => {
  it('covers ImmoScout and leaves a provider without a reader unsupported', () => {
    expect(hasWarmRentExtractor('immoscout')).toBe(true);
    expect(hasWarmRentExtractor('immowelt')).toBe(false);
  });

  it('recognises captcha and rate-limit answers', () => {
    expect(isBlockedResponse(429, '')).toBe(true);
    expect(isBlockedResponse(200, 'Please complete the captcha')).toBe(true);
    expect(isBlockedResponse(200, '{"sections":[]}')).toBe(false);
  });
});
