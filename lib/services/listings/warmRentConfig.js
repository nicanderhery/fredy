/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { readConfigFromStorage } from '../../utils.js';

/**
 * How the warm-rent enrichment queue is tuned.
 *
 * Defaults live here rather than in `DEFAULT_CONFIG`, so an existing `conf/config.json` is not
 * rewritten on start. Every value can be set in that file under `warmRentEnrichment`, and every
 * value can be overridden by an environment variable.
 *
 * @typedef {Object} WarmRentEnrichmentConfig
 * @property {boolean} enabled
 * @property {number} minDelaySeconds
 * @property {number} maxDelaySeconds
 * @property {number} dailyCap
 * @property {number} maxRetries
 * @property {number} backoffBaseSeconds
 * @property {number} backoffMaxSeconds
 */

/** @type {WarmRentEnrichmentConfig} */
export const WARM_RENT_ENRICHMENT_DEFAULTS = Object.freeze({
  enabled: true,
  minDelaySeconds: 30,
  maxDelaySeconds: 90,
  dailyCap: 200,
  maxRetries: 5,
  backoffBaseSeconds: 300,
  backoffMaxSeconds: 6 * 60 * 60,
});

/**
 * @param {*} value
 * @param {boolean} fallback
 * @returns {boolean}
 */
function asBoolean(value, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const text = String(value).trim().toLowerCase();
  if (['0', 'false', 'off', 'no'].includes(text)) return false;
  if (['1', 'true', 'on', 'yes'].includes(text)) return true;
  return fallback;
}

/**
 * @param {*} value
 * @param {number} fallback
 * @param {{ min?: number, max?: number }} [bounds]
 * @returns {number}
 */
function asNumber(value, fallback, bounds = {}) {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return fallback;
  const min = bounds.min ?? 0;
  const max = bounds.max ?? Number.POSITIVE_INFINITY;
  return Math.min(max, Math.max(min, number));
}

/**
 * Read the enrichment config from `conf/config.json` and the environment.
 *
 * Environment wins over the file, so a container can switch the queue off without editing a volume.
 *
 * | File key | Environment | Default |
 * | --- | --- | --- |
 * | `warmRentEnrichment.enabled` | `FREDY_WARM_RENT_ENRICHMENT` | `true` |
 * | `warmRentEnrichment.minDelaySeconds` | `FREDY_WARM_RENT_MIN_DELAY` | `30` |
 * | `warmRentEnrichment.maxDelaySeconds` | `FREDY_WARM_RENT_MAX_DELAY` | `90` |
 * | `warmRentEnrichment.dailyCap` | `FREDY_WARM_RENT_DAILY_CAP` | `200` |
 * | `warmRentEnrichment.maxRetries` | `FREDY_WARM_RENT_MAX_RETRIES` | `5` |
 *
 * @param {{ config?: Object, env?: NodeJS.ProcessEnv }} [source] Injectable for tests.
 * @returns {Promise<WarmRentEnrichmentConfig>}
 */
export async function readWarmRentEnrichmentConfig({ config, env = process.env } = {}) {
  let stored = config;
  if (stored == null) {
    try {
      stored = await readConfigFromStorage();
    } catch {
      stored = {};
    }
  }
  const block =
    stored?.warmRentEnrichment && typeof stored.warmRentEnrichment === 'object' ? stored.warmRentEnrichment : {};
  const defaults = WARM_RENT_ENRICHMENT_DEFAULTS;

  const minDelaySeconds = asNumber(env.FREDY_WARM_RENT_MIN_DELAY ?? block.minDelaySeconds, defaults.minDelaySeconds, {
    min: 0,
    max: 3600,
  });
  const maxDelaySeconds = asNumber(env.FREDY_WARM_RENT_MAX_DELAY ?? block.maxDelaySeconds, defaults.maxDelaySeconds, {
    min: 0,
    max: 3600,
  });

  return {
    enabled: asBoolean(env.FREDY_WARM_RENT_ENRICHMENT ?? block.enabled, defaults.enabled),
    minDelaySeconds: Math.min(minDelaySeconds, maxDelaySeconds),
    maxDelaySeconds: Math.max(minDelaySeconds, maxDelaySeconds),
    dailyCap: asNumber(env.FREDY_WARM_RENT_DAILY_CAP ?? block.dailyCap, defaults.dailyCap, { min: 0, max: 100_000 }),
    maxRetries: asNumber(env.FREDY_WARM_RENT_MAX_RETRIES ?? block.maxRetries, defaults.maxRetries, {
      min: 1,
      max: 50,
    }),
    backoffBaseSeconds: asNumber(block.backoffBaseSeconds, defaults.backoffBaseSeconds, { min: 1, max: 86_400 }),
    backoffMaxSeconds: asNumber(block.backoffMaxSeconds, defaults.backoffMaxSeconds, { min: 1, max: 7 * 86_400 }),
  };
}

/**
 * A delay in milliseconds, uniformly drawn from the configured range.
 *
 * @param {WarmRentEnrichmentConfig} config
 * @param {() => number} [random]
 * @returns {number}
 */
export function enrichmentDelayMs(config, random = Math.random) {
  const min = config.minDelaySeconds * 1000;
  const max = config.maxDelaySeconds * 1000;
  if (max <= min) return min;
  return Math.round(min + random() * (max - min));
}

/**
 * How long a provider stays paused after `consecutiveBlocks` bot-wall answers.
 *
 * @param {WarmRentEnrichmentConfig} config
 * @param {number} consecutiveBlocks
 * @returns {number} Milliseconds.
 */
export function providerBackoffMs(config, consecutiveBlocks) {
  const steps = Math.max(0, consecutiveBlocks - 1);
  const seconds = Math.min(config.backoffMaxSeconds, config.backoffBaseSeconds * 2 ** steps);
  return seconds * 1000;
}
