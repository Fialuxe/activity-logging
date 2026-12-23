// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview In-memory D1 stub for tests, backed by node:sqlite (Node 22.5+)
 * with the real migrations/schema.sql applied, so SQL errors, UNIQUE
 * constraints and upserts behave as they will on D1. Implements the subset of
 * the D1 API the Worker uses:
 * prepare(sql).bind(...).run() / .all() / .first(), and batch().
 */

import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';

const SCHEMA_PATH = join(
    dirname(fileURLToPath(import.meta.url)), '..', 'migrations',
    'schema.sql');

/**
 * Creates a fresh D1 stub with the schema applied.
 * @return {!Object} Stub with .prepare/.batch plus ._db for inspection.
 */
export function makeD1Stub() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(SCHEMA_PATH, 'utf8'));

  /**
   * Wraps one prepared statement with bound parameters.
   * @param {string} sql
   * @param {!Array<*>} params
   * @return {!Object}
   */
  function statement(sql, params) {
    return {
      sql,
      params,
      bind(...next) {
        return statement(sql, next);
      },
      async run() {
        const result = db.prepare(sql).run(...params);
        return {
          success: true,
          meta: {
            changes: Number(result.changes),
            last_row_id: Number(result.lastInsertRowid),
          },
        };
      },
      async all() {
        const rows = db.prepare(sql).all(...params)
            .map((row) => ({...row}));
        return {success: true, results: rows};
      },
      async first() {
        const row = db.prepare(sql).get(...params);
        return row ? {...row} : null;
      },
    };
  }

  return {
    _db: db,
    prepare(sql) {
      return statement(sql, []);
    },
    async batch(statements) {
      const results = [];
      for (const stmt of statements) {
        results.push(/^\s*SELECT/i.test(stmt.sql) ?
            await stmt.all() : await stmt.run());
      }
      return results;
    },
  };
}
