#!/usr/bin/env bun
/**
 * Apply every migration to a fresh SQLite database and compare it with schema.ts (D492).
 * Exits non-zero on an error; prints warnings. Run by `bun run check:migrations` and CI.
 *
 *   bun packages/db/scripts/check-schema.ts
 */
import { checkSchemaParity } from '../src/schema-parity.ts';

const report = checkSchemaParity();
for (const warning of report.warnings) console.warn(`warning: ${warning}`);
for (const error of report.errors) console.error(`error: ${error}`);
console.log(
	`schema parity: ${report.tables} schema.ts tables checked, ${report.errors.length} error(s), ${report.warnings.length} warning(s)`,
);
if (report.errors.length > 0) process.exit(1);
