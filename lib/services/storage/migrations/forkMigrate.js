/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import fs from 'fs';
import path from 'path';
import { pathToFileURL, fileURLToPath } from 'url';
import crypto from 'crypto';
import db from '../db.js';
import logger from '../../logger.js';

/**
 * Fork migrations. They run after upstream Fredy's numbered sequence and are tracked in
 * `fork_schema_migrations`, so a later upstream `67.*.js` cannot collide with or reorder them.
 */

const FORK_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fork');

/**
 * @param {string} filePath
 * @returns {string}
 */
function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/**
 * @param {string} [dir]
 * @returns {Array<{ name: string, path: string }>}
 */
export function listForkMigrationFiles(dir = FORK_DIR) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((file) => /^\d+\..+\.js$/.test(file))
    .map((file) => ({ name: file, path: path.join(dir, file) }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

/**
 * Apply pending fork migrations. Safe to call on every start: already applied files are skipped,
 * and each `up` is written to be idempotent.
 *
 * @param {{ facade?: typeof db, dir?: string }} [options]
 * @returns {Promise<void>}
 */
export async function runForkMigrations({ facade = db, dir = FORK_DIR } = {}) {
  const files = listForkMigrationFiles(dir);
  if (files.length === 0) return;

  await facade.execute(
    `CREATE TABLE IF NOT EXISTS fork_schema_migrations (
      name        TEXT PRIMARY KEY,
      checksum    TEXT NOT NULL,
      applied_at  TEXT NOT NULL
    )`,
  );

  const executed = new Map(
    (await facade.query('SELECT name, checksum FROM fork_schema_migrations')).map((row) => [row.name, row.checksum]),
  );

  for (const file of files) {
    const checksum = sha256File(file.path);
    if (executed.has(file.name)) {
      if (executed.get(file.name) !== checksum) {
        await facade.execute('UPDATE fork_schema_migrations SET checksum = @checksum WHERE name = @name', {
          checksum,
          name: file.name,
        });
      }
      continue;
    }

    logger.info(`Applying fork migration: ${file.name}`);
    const mod = await import(pathToFileURL(file.path).href);
    const up = mod.up || mod.default;
    if (typeof up !== 'function') {
      throw new Error(`Fork migration ${file.path} must export function up(tx)`);
    }

    try {
      await facade.withTransaction(async (tx) => {
        await up(tx);
        await tx.execute(
          `INSERT INTO fork_schema_migrations (name, checksum, applied_at) VALUES (@name, @checksum, @appliedAt)`,
          { name: file.name, checksum, appliedAt: new Date().toISOString() },
        );
      });
    } catch (error) {
      throw new Error(`Fork migration failed and was rolled back: ${file.name}`, { cause: error });
    }
  }
}
