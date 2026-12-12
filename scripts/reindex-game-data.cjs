#!/usr/bin/env node
'use strict';

// Re-index the shipped game-data assets (server/public/data/*.xml — the
// decompressed views, byte-identical to the inflated .bin files) into the
// DB-backed GameDataFile rows (ADR-0041). The server then regenerates every
// .bin/.xml payload from those rows at serve time.
//
// Requires the compiled build (`npm run build`) because it uses the
// game-data-store. By default existing admin edits are preserved; --force
// overwrites them from source.

const fs = require('node:fs');
const path = require('node:path');

function resolveDatabasePath(flagPath) {
  if (flagPath) return path.resolve(flagPath);
  if (process.env.RC_DB_PATH) return path.resolve(process.env.RC_DB_PATH);
  return path.resolve(__dirname, '..', 'dev.db');
}

function parseArgs(argv) {
  const options = { force: false, database: '', help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--force') options.force = true;
    else if (arg === '--database') options.database = String(argv[++index] || '');
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function printHelp() {
  console.log(`Usage:
  node scripts/reindex-game-data.cjs [--force] [--database PATH]

Options:
  --force           Overwrite admin edits from the disk source (default keeps them)
  --database PATH   SQLite file (default: RC_DB_PATH or server/dev.db)
  -h, --help        Show this help

Run "npm run build" first. The server also auto-re-indexes on first boot when
the GameDataFile table is empty.`);
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { printHelp(); return; }

  const dbPath = resolveDatabasePath(options.database);
  if (!fs.existsSync(dbPath)) { console.error(`Database not found: ${dbPath}`); process.exit(1); }

  process.env.RC_DB_PATH = dbPath;
  const { reindexGameData, GAME_DATA_FILES } = require('../dist/db/game-data-store.js');
  console.log(`Database: ${dbPath}`);
  console.log(`Data files to re-index: ${GAME_DATA_FILES.length}`);
  reindexGameData(options.force)
    .then((summary) => {
      console.log('Re-indexed:', JSON.stringify(summary));
      return require('../dist/db/client.js').prisma.$disconnect();
    })
    .then(() => process.exit(0))
    .catch((error) => { console.error(error); process.exit(1); });
}

main();
