#!/usr/bin/env node
/**
 * Lightweight repository check: syntax-check every JS file and validate the
 * OpenAPI document is serialisable. Run with `npm run check`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = ['src', 'scripts', 'test'];
const files = [];
for (const dir of dirs) {
  const abs = path.join(root, dir);
  if (!fs.existsSync(abs)) continue;
  const stack = [abs];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.endsWith('.js')) files.push(full);
    }
  }
}

let failed = 0;
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) {
    failed += 1;
    console.error(`Syntax error in ${path.relative(root, file)}:\n${result.stderr}`);
  }
}

const { openApiSpec } = await import('../src/openapi.js');
const serialised = JSON.stringify(openApiSpec);
if (!serialised || serialised.length < 1000) {
  failed += 1;
  console.error('OpenAPI document failed to serialise');
}

if (failed > 0) {
  console.error(`check failed: ${failed} problem(s)`);
  process.exit(1);
}
console.log(`check ok: ${files.length} JS files syntax-checked; OpenAPI has ${Object.keys(openApiSpec.paths).length} paths`);
