#!/usr/bin/env node
// Runs `node --test` on every *.test.mjs file in test/<suite>/, listed explicitly. A quoted glob needs
// Node 21+ (Node 20 looks for a file literally named `*.test.mjs`), an unquoted one isn't expanded by
// cmd.exe on Windows, and a directory argument works on Node 20 only. This works on all of them.
//   node test/run.mjs <unit|integration> [extra node --test flags]
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [suite, ...flags] = process.argv.slice(2);
if (!suite) {
  console.error('usage: node test/run.mjs <unit|integration> [node --test flags]');
  process.exit(64);
}
const dir = fileURLToPath(new URL(suite, import.meta.url));
const files = readdirSync(dir).filter(f => f.endsWith('.test.mjs')).sort().map(f => join(dir, f));
if (!files.length) {
  console.error(`no *.test.mjs files in ${dir}`);
  process.exit(1);
}
const r = spawnSync(process.execPath, ['--test', ...flags, ...files], { stdio: 'inherit' });
process.exit(r.status ?? 1);
