/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import logger from '../logger.js';
import { getSettings } from '../storage/settingsStorage.js';
import { launchBrowser, closeBrowser } from '../extractor/puppeteerExtractor.js';
import { isInMaintenance } from '../storage/migration/maintenance.js';
import { ENRICHMENT_KIND_WARM_RENT } from '../storage/enrichmentSchema.js';
import {
  delayEnrichment,
  dequeueEnrichment,
  enqueueEnrichment,
  enrichmentRequestsToday,
  getListingEnrichment,
  getListingForEnrichment,
  getProviderEnrichmentState,
  nextDueEnrichment,
  requeuePendingEnrichment,
  saveListingEnrichment,
  saveProviderEnrichmentState,
  utcDay,
} from '../storage/enrichmentStorage.js';
import { enrichmentDelayMs, providerBackoffMs, readEnrichmentConfig } from './enrichmentConfig.js';
import { hasWarmRentExtractor, warmRentExtractor } from './warmRentExtractors.js';
import { figuresFromListing, mergeFigures, warmRentKnown } from './warmRentFigures.js';

/**
 * Background worker for the shared enrichment queue.
 *
 * Independent of the job scrape loop: it owns its own timer, talks to one listing at a time, and
 * a blocked portal only pauses that provider. Notifications never wait for it. Today the only
 * task kind is `warm_rent`; later kinds can share this loop.
 */

const IDLE_POLL_MS = 5_000;
const DISABLED_POLL_MS = 30_000;

/**
 * @typedef {Object} EnrichmentWorkerDeps
 * @property {() => number} [now]
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {() => number} [random]
 * @property {typeof readEnrichmentConfig} [readConfig]
 * @property {(providerId: string, listing: Object, browser: any) => Promise<Object>} [extract]
 * @property {() => Promise<any>} [openBrowser]
 * @property {(browser: any) => Promise<void>} [closeBrowser]
 */

let loopPromise = null;
let stopRequested = false;
let running = false;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {EnrichmentWorkerDeps} [deps]
 * @returns {void}
 */
export function startEnrichmentWorker(deps = {}) {
  if (loopPromise != null) return;
  stopRequested = false;
  loopPromise = runLoop(deps).finally(() => {
    loopPromise = null;
    running = false;
  });
}

/** @deprecated Use {@link startEnrichmentWorker}. */
export const startWarmRentEnrichment = startEnrichmentWorker;

/**
 * @returns {Promise<void>}
 */
export async function stopEnrichmentWorker() {
  stopRequested = true;
  if (loopPromise != null) await loopPromise;
}

/**
 * @returns {boolean}
 */
export function isEnrichmentWorkerRunning() {
  return running;
}

/**
 * @param {EnrichmentWorkerDeps} [deps]
 * @returns {Promise<void>}
 */
export async function runEnrichmentLoop(deps = {}) {
  stopRequested = false;
  await runLoop(deps);
}

/**
 * One scheduling step: pick a due task, run its kind, persist. Returns how long to wait next.
 *
 * @param {EnrichmentWorkerDeps} [deps]
 * @returns {Promise<{ waitMs: number, processed: boolean }>}
 */
export async function processNextEnrichment(deps = {}) {
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const readConfig = deps.readConfig ?? readEnrichmentConfig;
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

  const due = await nextDueEnrichment(now());
  if (due == null) {
    return { waitMs: IDLE_POLL_MS, processed: false };
  }

  await processQueuedTask(due, { ...deps, now, random, config });
  return { waitMs: enrichmentDelayMs(config, random), processed: true };
}

/** @deprecated Use {@link processNextEnrichment}. */
export const processNextWarmRent = processNextEnrichment;

/**
 * @param {EnrichmentWorkerDeps} deps
 * @returns {Promise<void>}
 */
async function runLoop(deps) {
  const sleep = deps.sleep ?? defaultSleep;
  running = true;
  try {
    await requeuePendingEnrichment((deps.now ?? Date.now)());
  } catch (error) {
    logger.warn('Enrichment worker could not rebuild its queue.', error?.message || error);
  }

  while (!stopRequested) {
    let waitMs = IDLE_POLL_MS;
    try {
      const step = await processNextEnrichment(deps);
      waitMs = step.waitMs;
    } catch (error) {
      logger.warn('Enrichment worker step failed.', error?.message || error);
    }
    if (stopRequested) break;
    await sleep(waitMs);
  }
}

/**
 * @param {{ listingId: string, kind: string, provider: string, attempts: number }} due
 * @param {EnrichmentWorkerDeps & { config: import('./enrichmentConfig.js').EnrichmentConfig }} ctx
 * @returns {Promise<void>}
 */
async function processQueuedTask(due, ctx) {
  if (due.kind !== ENRICHMENT_KIND_WARM_RENT) {
    logger.warn(`Enrichment queue has no handler for kind '${due.kind}'. Leaving the task in place.`);
    await delayEnrichment(due.listingId, {
      kind: due.kind,
      attempts: due.attempts,
      nextAttemptAt: (ctx.now ?? Date.now)() + 60 * 60 * 1000,
      lastError: `unknown kind ${due.kind}`,
    });
    return;
  }
  await processWarmRentTask(due, ctx);
}

/**
 * @param {{ listingId: string, kind: string, provider: string, attempts: number }} due
 * @param {EnrichmentWorkerDeps & { config: import('./enrichmentConfig.js').EnrichmentConfig }} ctx
 * @returns {Promise<void>}
 */
async function processWarmRentTask(due, ctx) {
  const now = ctx.now ?? Date.now;
  const listing = await getListingForEnrichment(due.listingId);
  if (listing == null || listing.manually_deleted) {
    await dequeueEnrichment(due.listingId, due.kind);
    return;
  }

  if (listing.dealType === 'buy') {
    await saveListingEnrichment(listing.id, { status: 'unsupported', at: now() });
    await dequeueEnrichment(listing.id, due.kind);
    return;
  }

  const extractor = warmRentExtractor(listing.provider);
  if (extractor == null) {
    await saveListingEnrichment(listing.id, { status: 'unsupported', at: now() });
    await dequeueEnrichment(listing.id, due.kind);
    return;
  }

  const current = figuresFromListing(listing);
  if (warmRentKnown(current)) {
    await saveListingEnrichment(listing.id, { ...current, status: 'done', at: now() });
    await dequeueEnrichment(listing.id, due.kind);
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
      await saveListingEnrichment(listing.id, {
        ...figures,
        source: 'detail',
        status: 'done',
        attempts,
        at: now(),
      });
      await dequeueEnrichment(listing.id, due.kind);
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
      logger.warn(`Enrichment paused ${listing.provider} for ${Math.round(pauseMs / 1000)}s after a bot wall.`);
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
 * @param {{ listingId: string, kind: string }} due
 * @param {number} attempts
 * @param {EnrichmentWorkerDeps & { config: import('./enrichmentConfig.js').EnrichmentConfig }} ctx
 * @param {string} reason
 * @param {number} nextAttemptAt
 */
async function retryOrFail(listing, due, attempts, ctx, reason, nextAttemptAt) {
  const now = ctx.now ?? Date.now;
  if (attempts >= ctx.config.maxRetries) {
    await saveListingEnrichment(listing.id, { status: 'failed', attempts, at: now() });
    await dequeueEnrichment(listing.id, due.kind);
    logger.warn(`Warm-rent enrichment failed for listing '${listing.id}' after ${attempts} attempt(s): ${reason}`);
    return;
  }
  await saveListingEnrichment(listing.id, { status: 'pending', attempts, at: now() });
  await delayEnrichment(due.listingId, { kind: due.kind, attempts, nextAttemptAt, lastError: reason });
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
 * After a listing is stored: persist scrape-time warm-rent figures and enqueue a detail fetch
 * when needed. Cheap and local. The worker does the portal request later.
 *
 * @param {Object} listing Parsed listing after `storeListings` wrote the row id onto `listing.id`.
 * @param {{ providerId: string, dealType?: string|null }} ctx
 * @returns {Promise<void>}
 */
export async function settleAndEnqueueWarmRent(listing, { providerId, dealType = null }) {
  if (listing?.id == null) return;
  if ((await getListingEnrichment(listing.id)) != null) return;

  if (dealType === 'buy') {
    await saveListingEnrichment(listing.id, { status: 'unsupported', source: 'scrape' });
    return;
  }

  const figures = figuresFromListing(listing);
  if (warmRentKnown(figures)) {
    await saveListingEnrichment(listing.id, {
      ...figures,
      source: 'scrape',
      status: 'done',
    });
    listing.warmPrice = figures.warmPrice;
    listing.coldPrice = figures.coldPrice;
    listing.additionalCosts = figures.additionalCosts;
    listing.heatingCosts = figures.heatingCosts;
    return;
  }

  if (!hasWarmRentExtractor(providerId)) {
    await saveListingEnrichment(listing.id, {
      ...figures,
      source: 'scrape',
      status: 'unsupported',
    });
    return;
  }

  await saveListingEnrichment(listing.id, { ...figures, source: 'scrape', status: 'pending' });
  await enqueueEnrichment(listing.id, providerId, ENRICHMENT_KIND_WARM_RENT);
}
