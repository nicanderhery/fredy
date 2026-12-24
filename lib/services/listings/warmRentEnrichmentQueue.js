/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import logger from '../logger.js';
import { getSettings } from '../storage/settingsStorage.js';
import { launchBrowser, closeBrowser } from '../extractor/puppeteerExtractor.js';
import { isInMaintenance } from '../storage/migration/maintenance.js';
import {
  delayWarmRent,
  dequeueWarmRent,
  enqueueWarmRent,
  enrichmentRequestsToday,
  getListingForWarmRent,
  getProviderEnrichmentState,
  nextDueWarmRent,
  requeuePendingWarmRent,
  saveProviderEnrichmentState,
  saveWarmRentFigures,
  utcDay,
} from '../storage/warmRentStorage.js';
import { enrichmentDelayMs, providerBackoffMs, readWarmRentEnrichmentConfig } from './warmRentConfig.js';
import { hasWarmRentExtractor, warmRentExtractor } from './warmRentExtractors.js';
import { figuresFromListing, mergeFigures, warmRentKnown } from './warmRentFigures.js';

/**
 * Background worker that fills warm rent from detail pages.
 *
 * Independent of the job scrape loop: it owns its own timer, talks to one listing at a time, and
 * a blocked portal only pauses that provider. Notifications never wait for it.
 */

const IDLE_POLL_MS = 5_000;
const DISABLED_POLL_MS = 30_000;

/**
 * @typedef {Object} WarmRentWorkerDeps
 * @property {() => number} [now]
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {() => number} [random]
 * @property {typeof readWarmRentEnrichmentConfig} [readConfig]
 * @property {(providerId: string, listing: Object, browser: any) => Promise<Object>} [extract]
 * @property {() => Promise<any>} [openBrowser]
 * @property {(browser: any) => Promise<void>} [closeBrowser]
 */

let loopPromise = null;
let stopRequested = false;
let running = false;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Start the worker if it is not already running. Safe to call twice.
 *
 * @param {WarmRentWorkerDeps} [deps]
 * @returns {void}
 */
export function startWarmRentEnrichment(deps = {}) {
  if (loopPromise != null) return;
  stopRequested = false;
  loopPromise = runLoop(deps).finally(() => {
    loopPromise = null;
    running = false;
  });
}

/**
 * Ask the worker to stop after the listing it is on. For tests.
 *
 * @returns {Promise<void>}
 */
export async function stopWarmRentEnrichment() {
  stopRequested = true;
  if (loopPromise != null) await loopPromise;
}

/**
 * Whether the worker loop is alive.
 *
 * @returns {boolean}
 */
export function isWarmRentEnrichmentRunning() {
  return running;
}

/**
 * Process due queue items until told to stop. Exported so a test can drive one pass.
 *
 * @param {WarmRentWorkerDeps} [deps]
 * @returns {Promise<void>}
 */
export async function runWarmRentEnrichmentLoop(deps = {}) {
  stopRequested = false;
  await runLoop(deps);
}

/**
 * One scheduling step: pick a due listing, extract, persist. Returns how long to wait next.
 *
 * @param {WarmRentWorkerDeps} [deps]
 * @returns {Promise<{ waitMs: number, processed: boolean }>}
 */
export async function processNextWarmRent(deps = {}) {
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const readConfig = deps.readConfig ?? readWarmRentEnrichmentConfig;
  const config = await readConfig();

  if (!config.enabled) {
    return { waitMs: DISABLED_POLL_MS, processed: false };
  }
  if (isInMaintenance()) {
    return { waitMs: IDLE_POLL_MS, processed: false };
  }

  const today = utcDay(now());
  if (config.dailyCap > 0 && (await enrichmentRequestsToday(today)) >= config.dailyCap) {
    return { waitMs: msUntilNextUtcDay(now()), processed: false };
  }

  const due = await nextDueWarmRent(now());
  if (due == null) {
    return { waitMs: IDLE_POLL_MS, processed: false };
  }

  await processQueuedListing(due, { ...deps, now, random, config });
  return { waitMs: enrichmentDelayMs(config, random), processed: true };
}

/**
 * @param {WarmRentWorkerDeps} deps
 * @returns {Promise<void>}
 */
async function runLoop(deps) {
  const sleep = deps.sleep ?? defaultSleep;
  running = true;
  try {
    await requeuePendingWarmRent((deps.now ?? Date.now)());
  } catch (error) {
    logger.warn('Warm-rent enrichment could not rebuild its queue.', error?.message || error);
  }

  while (!stopRequested) {
    let waitMs = IDLE_POLL_MS;
    try {
      const step = await processNextWarmRent(deps);
      waitMs = step.waitMs;
    } catch (error) {
      logger.warn('Warm-rent enrichment step failed.', error?.message || error);
    }
    if (stopRequested) break;
    await sleep(waitMs);
  }
}

/**
 * @param {{ listingId: string, provider: string, attempts: number }} due
 * @param {WarmRentWorkerDeps & { config: import('./warmRentConfig.js').WarmRentEnrichmentConfig }} ctx
 * @returns {Promise<void>}
 */
async function processQueuedListing(due, ctx) {
  const now = ctx.now ?? Date.now;
  const listing = await getListingForWarmRent(due.listingId);
  if (listing == null || listing.manually_deleted) {
    await dequeueWarmRent(due.listingId);
    return;
  }

  if (listing.dealType === 'buy') {
    await saveWarmRentFigures(listing.id, { status: 'unsupported', at: now() });
    await dequeueWarmRent(listing.id);
    return;
  }

  const extractor = warmRentExtractor(listing.provider);
  if (extractor == null) {
    await saveWarmRentFigures(listing.id, { status: 'unsupported', at: now() });
    await dequeueWarmRent(listing.id);
    return;
  }

  const current = figuresFromListing(listing);
  if (warmRentKnown(current)) {
    await saveWarmRentFigures(listing.id, { ...current, status: 'done', at: now() });
    await dequeueWarmRent(listing.id);
    return;
  }

  const today = utcDay(now());
  const state = await getProviderEnrichmentState(listing.provider);
  const dailyCount = state.daily_count_date === today ? Number(state.daily_count ?? 0) : 0;

  let browser = null;
  const extract =
    ctx.extract ??
    (async (providerId, row, launched) => {
      const impl = warmRentExtractor(providerId);
      return impl.extract(row, launched);
    });

  try {
    if (extractor.needsBrowser && ctx.extract == null) {
      browser = ctx.openBrowser != null ? await ctx.openBrowser() : await launchEnrichmentBrowser(listing.link);
    }

    await saveProviderEnrichmentState(listing.provider, {
      dailyCount: dailyCount + 1,
      dailyCountDate: today,
    });

    const result = await extract(listing.provider, listing, browser);
    const attempts = Number(due.attempts ?? 0) + 1;

    if (result?.ok) {
      const figures = mergeFigures(current, result.figures);
      await saveWarmRentFigures(listing.id, {
        ...figures,
        chargesIncluded:
          figures.warmPrice != null && figures.coldPrice != null
            ? listing.price != null && figures.warmPrice === Number(listing.price)
            : listing.charges_included == null
              ? null
              : listing.charges_included === 1,
        charges:
          figures.additionalCosts != null || figures.heatingCosts != null
            ? (figures.additionalCosts ?? 0) + (figures.heatingCosts ?? 0)
            : figures.warmPrice != null && figures.coldPrice != null
              ? figures.warmPrice - figures.coldPrice
              : null,
        status: 'done',
        attempts,
        at: now(),
      });
      await dequeueWarmRent(listing.id);
      await saveProviderEnrichmentState(listing.provider, { consecutiveBlocks: 0, pausedUntil: null });
      return;
    }

    if (result?.blocked) {
      const consecutive = Number(state.consecutive_blocks ?? 0) + 1;
      const pauseMs = providerBackoffMs(ctx.config, consecutive);
      await saveProviderEnrichmentState(listing.provider, {
        consecutiveBlocks: consecutive,
        pausedUntil: now() + pauseMs,
      });
      await retryOrFail(listing, due, attempts, ctx, result.reason ?? 'blocked', now() + pauseMs);
      logger.warn(
        `Warm-rent enrichment paused ${listing.provider} for ${Math.round(pauseMs / 1000)}s after a bot wall.`,
      );
      return;
    }

    await retryOrFail(
      listing,
      due,
      attempts,
      ctx,
      result?.reason ?? 'extract failed',
      now() + enrichmentDelayMs(ctx.config, ctx.random),
    );
  } catch (error) {
    const attempts = Number(due.attempts ?? 0) + 1;
    await retryOrFail(
      listing,
      due,
      attempts,
      ctx,
      error?.message || 'extract failed',
      now() + enrichmentDelayMs(ctx.config),
    );
  } finally {
    if (browser != null) {
      const closer = ctx.closeBrowser ?? closeBrowser;
      await closer(browser).catch(() => {});
    }
  }
}

/**
 * @param {Object} listing
 * @param {{ listingId: string }} due
 * @param {number} attempts
 * @param {WarmRentWorkerDeps & { config: import('./warmRentConfig.js').WarmRentEnrichmentConfig }} ctx
 * @param {string} reason
 * @param {number} nextAttemptAt
 */
async function retryOrFail(listing, due, attempts, ctx, reason, nextAttemptAt) {
  const now = ctx.now ?? Date.now;
  if (attempts >= ctx.config.maxRetries) {
    await saveWarmRentFigures(listing.id, { status: 'failed', attempts, at: now() });
    await dequeueWarmRent(listing.id);
    logger.warn(`Warm-rent enrichment failed for listing '${listing.id}' after ${attempts} attempt(s): ${reason}`);
    return;
  }
  await saveWarmRentFigures(listing.id, { status: 'pending', attempts, at: now() });
  await delayWarmRent(due.listingId, { attempts, nextAttemptAt, lastError: reason });
}

/**
 * @param {string} url
 * @returns {Promise<any>}
 */
async function launchEnrichmentBrowser(url) {
  const settings = await getSettings();
  return launchBrowser(url, { proxyUrl: settings.proxyUrl, browserCdpUrl: settings.browserCdpUrl });
}

/**
 * @param {number} now
 * @returns {number}
 */
function msUntilNextUtcDay(now) {
  const next = new Date(now);
  next.setUTCHours(24, 0, 0, 0);
  return Math.max(1_000, next.getTime() - now);
}

/**
 * After a listing is stored: persist scrape-time figures and enqueue a detail fetch when needed.
 *
 * Cheap and local. The worker does the portal request later.
 *
 * @param {Object} listing Parsed listing after `storeListings` wrote the row id onto `listing.id`.
 * @param {{ providerId: string, dealType?: string|null }} ctx
 * @returns {Promise<void>}
 */
export async function settleAndEnqueueWarmRent(listing, { providerId, dealType = null }) {
  if (listing?.id == null) return;

  if (dealType === 'buy') {
    await saveWarmRentFigures(listing.id, { status: 'unsupported' });
    return;
  }

  const figures = figuresFromListing(listing);
  if (warmRentKnown(figures)) {
    await saveWarmRentFigures(listing.id, {
      ...figures,
      chargesIncluded:
        listing.chargesIncluded ??
        (figures.coldPrice != null && figures.warmPrice !== listing.price ? false : listing.chargesIncluded),
      charges: listing.charges ?? figures.charges,
      status: 'done',
    });
    listing.warmPrice = figures.warmPrice;
    listing.coldPrice = figures.coldPrice;
    listing.additionalCosts = figures.additionalCosts;
    listing.heatingCosts = figures.heatingCosts;
    return;
  }

  if (!hasWarmRentExtractor(providerId)) {
    await saveWarmRentFigures(listing.id, {
      ...figures,
      status: 'unsupported',
    });
    return;
  }

  await saveWarmRentFigures(listing.id, { ...figures, status: 'pending' });
  await enqueueWarmRent(listing.id, providerId);
}
