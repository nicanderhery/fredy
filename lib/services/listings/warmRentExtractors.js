/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import * as cheerio from 'cheerio';
import { extractNumber } from '../../utils/extract-number.js';
import { botDetected } from '../extractor/utils.js';
import puppeteerExtractor from '../extractor/puppeteerExtractor.js';
import { asCostFigure, asRentFigure } from './warmRentFigures.js';

/**
 * Per-provider readers for warm rent.
 *
 * Only providers whose detail page (or detail API) states the figure in a stable place have an
 * extractor. Everyone else is marked unsupported and never asked. The scrape itself is unchanged:
 * these run later, one listing at a time, on the background queue.
 *
 * An extractor answers one of:
 * - `{ ok: true, figures }` the page was read
 * - `{ ok: false, blocked: true }` 403, 429, captcha or a bot wall
 * - `{ ok: false, blocked: false }` a transient or parse failure worth retrying
 */

const IMMOSCOUT_API = 'https://api.mobile.immobilienscout24.de';
const IMMOSCOUT_UA = 'ImmoScout_27.3_26.0_._';

const roundCents = (value) => Math.round(value * 100) / 100;

/**
 * @param {any} detailBody
 * @param {string} type
 * @returns {any[]}
 */
function immoscoutAttributes(detailBody, type) {
  return (detailBody?.sections || [])
    .filter((section) => section?.type === type)
    .flatMap((section) => section.attributes || []);
}

/**
 * @param {any} detailBody
 * @param {string} type
 * @param {string} label Label without a trailing colon.
 * @returns {any|null}
 */
function immoscoutAttribute(detailBody, type, label) {
  return (
    immoscoutAttributes(detailBody, type).find((attribute) => attribute?.label?.replace(/:\s*$/, '') === label) ?? null
  );
}

/**
 * Read warm/cold rent from an ImmoScout exposé JSON body.
 *
 * The Kosten list is the authoritative source (`Kaltmiete`, `Nebenkosten`, `Heizkosten`,
 * `Gesamtmiete`). The top attributes repeat Kaltmiete and Warmmiete and fill a gap when the list
 * is missing.
 *
 * @param {any} detailBody Parsed `/expose/{id}` response.
 * @returns {{warmPrice: number|null, coldPrice: number|null, additionalCosts: number|null, heatingCosts: number|null}}
 */
export function readImmoscoutRentFigures(detailBody) {
  const coldFromList = extractNumber(
    immoscoutAttribute(detailBody, 'ATTRIBUTE_LIST', 'Kaltmiete (zzgl. Nebenkosten)')?.text ??
      immoscoutAttribute(detailBody, 'ATTRIBUTE_LIST', 'Kaltmiete')?.text,
  );
  const warmFromList =
    extractNumber(immoscoutAttribute(detailBody, 'ATTRIBUTE_LIST', 'Gesamtmiete')?.text) ??
    extractNumber(immoscoutAttribute(detailBody, 'ATTRIBUTE_LIST', 'Warmmiete')?.text);
  const additionalCosts = asCostFigure(
    extractNumber(immoscoutAttribute(detailBody, 'ATTRIBUTE_LIST', 'Nebenkosten')?.text),
  );
  const heatingLabel = immoscoutAttributes(detailBody, 'ATTRIBUTE_LIST').find((attribute) =>
    /^Heizkosten/i.test(attribute?.label ?? ''),
  );
  const heatingIncluded =
    /enthalten/i.test(heatingLabel?.label ?? '') && /^ja$/i.test(String(heatingLabel?.text ?? '').trim());
  const heatingCosts = heatingIncluded ? null : asCostFigure(extractNumber(heatingLabel?.text));

  const top = immoscoutAttributes(detailBody, 'TOP_ATTRIBUTES');
  const coldFromTop = extractNumber(top.find((attribute) => /^Kaltmiete/i.test(attribute?.label ?? ''))?.text);
  const warmFromTop = extractNumber(top.find((attribute) => /^Warmmiete/i.test(attribute?.label ?? ''))?.text);

  let coldPrice = asRentFigure(coldFromList ?? coldFromTop);
  let warmPrice = asRentFigure(warmFromList ?? warmFromTop);

  const charges =
    additionalCosts != null || heatingCosts != null ? roundCents((additionalCosts ?? 0) + (heatingCosts ?? 0)) : null;
  if (warmPrice == null && coldPrice != null && charges != null && charges > 0) {
    warmPrice = roundCents(coldPrice + charges);
  }
  if (coldPrice == null && warmPrice != null && charges != null && charges > 0 && charges < warmPrice) {
    coldPrice = roundCents(warmPrice - charges);
  }

  return { warmPrice, coldPrice, additionalCosts, heatingCosts };
}

/**
 * @param {string} html
 * @returns {Record<string, string>}
 */
function kleinanzeigenFigures(html) {
  const $ = cheerio.load(html);
  const figures = {};
  $('.addetailslist--detail').each((_, element) => {
    const entry = $(element);
    const value = entry.find('.addetailslist--detail--value').first().text().replace(/\s+/g, ' ').trim();
    const label = entry.clone().children().remove().end().text().replace(/\s+/g, ' ').trim();
    if (label && value) figures[label] = value;
  });
  return figures;
}

/**
 * Read warm/cold rent from a Kleinanzeigen advert page.
 *
 * @param {string} html
 * @param {number|null|undefined} listedPrice The search-card price, usually the Kaltmiete.
 * @returns {{warmPrice: number|null, coldPrice: number|null, additionalCosts: number|null, heatingCosts: number|null}}
 */
export function readKleinanzeigenRentFigures(html, listedPrice) {
  const figures = kleinanzeigenFigures(html);
  const additionalCosts = asCostFigure(extractNumber(figures['Nebenkosten']));
  const heatingCosts = asCostFigure(extractNumber(figures['Heizkosten']));
  const warmPrice = asRentFigure(extractNumber(figures['Warmmiete']));
  const listed = asRentFigure(listedPrice);
  const charges =
    additionalCosts != null || heatingCosts != null ? roundCents((additionalCosts ?? 0) + (heatingCosts ?? 0)) : null;

  let coldPrice = listed;
  if (
    warmPrice != null &&
    listed != null &&
    warmPrice === listed &&
    charges != null &&
    charges > 0 &&
    charges < listed
  ) {
    // The warm rent was typed into the Kaltmiete field.
    coldPrice = roundCents(listed - charges);
  }

  let warm = warmPrice;
  if (warm == null && coldPrice != null && charges != null && charges > 0) {
    warm = roundCents(coldPrice + charges);
  }

  return { warmPrice: warm, coldPrice, additionalCosts, heatingCosts };
}

/**
 * @param {import('cheerio').CheerioAPI} $
 * @param {string} label
 * @returns {number|null}
 */
function wgCostFigure($, label) {
  const detail = $('.section_panel_detail')
    .filter((_, element) => $(element).text().trim() === label)
    .first();
  return extractNumber(detail.closest('.row').find('.section_panel_value').first().text().trim());
}

/**
 * Read warm/cold rent from a WG-Gesucht exposé. The search card already shows the Gesamtmiete.
 *
 * @param {string} html
 * @param {number|null|undefined} listedPrice The Gesamtmiete from the card.
 * @returns {{warmPrice: number|null, coldPrice: number|null, additionalCosts: number|null, heatingCosts: number|null}}
 */
export function readWgGesuchtRentFigures(html, listedPrice) {
  const $ = cheerio.load(html);
  const gesamtmieteLabel = $('.key_fact_detail')
    .filter((_, element) => $(element).text().trim() === 'Gesamtmiete')
    .first();
  const warmPrice =
    asRentFigure(extractNumber(gesamtmieteLabel.parent().find('.key_fact_value').first().text())) ??
    asRentFigure(listedPrice);
  const coldPrice = asRentFigure(wgCostFigure($, 'Miete:'));
  const nebenkosten = asCostFigure(wgCostFigure($, 'Nebenkosten:'));
  const sonstige = asCostFigure(wgCostFigure($, 'Sonstige Kosten:'));
  let additionalCosts = nebenkosten;
  if (nebenkosten != null || sonstige != null) {
    additionalCosts = roundCents((nebenkosten ?? 0) + (sonstige ?? 0));
  } else if (warmPrice != null && coldPrice != null && warmPrice > coldPrice) {
    additionalCosts = roundCents(warmPrice - coldPrice);
  }
  return { warmPrice, coldPrice, additionalCosts, heatingCosts: null };
}

/**
 * Whether a response looks like a bot wall rather than an advert.
 *
 * @param {number|null|undefined} status
 * @param {string|null|undefined} body
 * @returns {boolean}
 */
export function isBlockedResponse(status, body) {
  if (status === 403 || status === 429) return true;
  const text = String(body ?? '');
  if (botDetected(text, status ?? 0)) return true;
  return /captcha|datadome|cf-challenge|bot.?protect|please enable js/i.test(text);
}

/**
 * @param {string} link
 * @returns {Promise<{ok: true, figures: Object}|{ok: false, blocked: boolean, reason: string}>}
 */
async function extractImmoscout(listing) {
  const exposeId = listing.link?.split('/').pop();
  if (!exposeId) return { ok: false, blocked: false, reason: 'no exposé id' };

  let response;
  try {
    response = await fetch(`${IMMOSCOUT_API}/expose/${exposeId}`, {
      headers: { 'User-Agent': IMMOSCOUT_UA, 'Content-Type': 'application/json' },
    });
  } catch (error) {
    return { ok: false, blocked: false, reason: error?.message || 'request failed' };
  }

  const raw = await response.text();
  if (isBlockedResponse(response.status, raw)) {
    return { ok: false, blocked: true, reason: `blocked (${response.status})` };
  }
  if (!response.ok) {
    return { ok: false, blocked: false, reason: `HTTP ${response.status}` };
  }

  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return { ok: false, blocked: isBlockedResponse(response.status, raw), reason: 'exposé was not JSON' };
  }
  return { ok: true, figures: readImmoscoutRentFigures(body) };
}

/**
 * @param {Object} listing
 * @param {any} browser
 * @param {(html: string, price: number|null) => Object} read
 * @param {string} name
 * @returns {Promise<{ok: true, figures: Object}|{ok: false, blocked: boolean, reason: string}>}
 */
async function extractFromHtml(listing, browser, read, name) {
  if (!listing.link) return { ok: false, blocked: false, reason: 'no link' };
  let html;
  try {
    html = await puppeteerExtractor(listing.link, null, { browser, name });
  } catch (error) {
    const message = error?.message || 'detail page failed';
    return { ok: false, blocked: isBlockedResponse(null, message), reason: message };
  }
  if (!html) return { ok: false, blocked: false, reason: 'empty detail page' };
  if (isBlockedResponse(null, html)) return { ok: false, blocked: true, reason: 'bot wall' };
  return { ok: true, figures: read(html, listing.price) };
}

/**
 * @typedef {{ needsBrowser: boolean, extract: (listing: Object, browser?: any) => Promise<Object> }} WarmRentExtractor
 */

/** @type {Record<string, WarmRentExtractor>} */
const EXTRACTORS = {
  immoscout: { needsBrowser: false, extract: (listing) => extractImmoscout(listing) },
  immoscoutAt: { needsBrowser: false, extract: (listing) => extractImmoscout(listing) },
  kleinanzeigen: {
    needsBrowser: true,
    extract: (listing, browser) =>
      extractFromHtml(listing, browser, readKleinanzeigenRentFigures, 'kleinanzeigen_rent'),
  },
  wgGesucht: {
    needsBrowser: true,
    extract: (listing, browser) => extractFromHtml(listing, browser, readWgGesuchtRentFigures, 'wgGesucht_rent'),
  },
};

/**
 * @param {string} providerId
 * @returns {boolean}
 */
export function hasWarmRentExtractor(providerId) {
  return EXTRACTORS[providerId] != null;
}

/**
 * @param {string} providerId
 * @returns {WarmRentExtractor|null}
 */
export function warmRentExtractor(providerId) {
  return EXTRACTORS[providerId] ?? null;
}

/**
 * Provider ids that can read warm rent from a detail page.
 *
 * @returns {string[]}
 */
export function warmRentExtractorProviders() {
  return Object.keys(EXTRACTORS).sort();
}
