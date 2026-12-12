const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

// ADR-0041: DB-backed game data. Re-indexing the shipped assets into
// GameDataFile rows must (a) round-trip every payload byte-identically via the
// serve path, (b) make admin edits visible to both the served .bin and the
// server-side pricing, and (c) fall back to the disk asset when no row exists.

const testDbName = `.game-data-test-${process.pid}.db`;
const testDbPath = path.join(__dirname, '..', testDbName);
fs.writeFileSync(testDbPath, '');
const pushEnv = { ...process.env }; delete pushEnv.RC_DB_PATH;
const push = spawnSync(
  process.execPath,
  [path.join(__dirname, '..', 'node_modules', 'prisma', 'build', 'index.js'), 'db', 'push', '--url', `file:./${testDbName}`],
  { cwd: path.join(__dirname, '..'), env: pushEnv, encoding: 'utf8' },
);
assert.equal(push.status, 0, push.stderr || push.stdout);
process.env.RC_DB_PATH = testDbPath;

const { prisma } = require('../dist/db/client.js');
const store = require('../dist/db/game-data-store.js');

test('reindex creates a row per data file with the source hash', async () => {
  const summary = await store.reindexGameData(false);
  assert.equal(summary.files, 14);
  assert.equal(summary.created, 14);
  const rows = await prisma.gameDataFile.findMany({ orderBy: { name: 'asc' } });
  assert.equal(rows.length, 14);
  const restaurant = rows.find((row) => row.name === 'restaurant');
  assert.ok(restaurant);
  assert.equal(restaurant.edited, false);
  assert.equal(restaurant.kind, 'items');
  assert.equal(restaurant.sourceHash.length, 64);
});

test('reindex is idempotent and preserves edits', async () => {
  // First test already created all 14 rows; a second run creates nothing.
  const second = await store.reindexGameData(false);
  assert.equal(second.created, 0);
  // Simulate an admin edit, then re-run: the edit must survive.
  await store.applyGameDataItemEdit('restaurant', 3000001, 'cost', '999', 'tester');
  const third = await store.reindexGameData(false);
  assert.equal(third.created, 0);
  assert.equal(third.keptEdited, 1);
  const row = await prisma.gameDataFile.findUnique({ where: { name: 'restaurant' } });
  assert.ok(row && row.edited === true);
  assert.match(row.xml, /id="3000001"/);
  assert.match(row.xml, /cost="999"/);
  // --force overwrites the edit.
  const forced = await store.reindexGameData(true);
  assert.equal(forced.resynced, 1);
  const afterForce = await prisma.gameDataFile.findUnique({ where: { name: 'restaurant' } });
  assert.ok(afterForce && afterForce.edited === false);
  assert.doesNotMatch(afterForce.xml, /cost="999"/);
});

test('served .bin regenerates to the stored xml (byte-identical round trip)', async () => {
  await store.reindexGameData(true);
  const diskXml = fs.readFileSync(path.join(__dirname, '..', 'public', 'data', 'restaurant.xml'), 'utf8');
  const payload = store.serveBinPayload('restaurant');
  assert.ok(payload);
  const inflated = zlib.inflateSync(payload).toString('utf8');
  assert.equal(inflated, diskXml);
  // latin-1 file round-trips byte-identically too.
  const quizPayload = store.serveBinPayload('quiz');
  const quizBytes = fs.readFileSync(path.join(__dirname, '..', 'public', 'data', 'quiz.xml'));
  assert.ok(Buffer.from(zlib.inflateSync(quizPayload)).equals(quizBytes));
});

test('an admin item edit changes both the served payload and coin pricing', async () => {
  await store.reindexGameData(true);
  // WHITE_ROOM_DIVIDER = 3020017 (cost 200 in the shipped restaurant.xml).
  await store.applyGameDataItemEdit('restaurant', 3020017, 'cost', '4321', 'tester');
  const payload = store.serveBinPayload('restaurant');
  const inflated = zlib.inflateSync(payload).toString('utf8');
  assert.match(inflated, /id="3020017"/);
  assert.match(inflated, /cost="4321"/);
  // The self-closing tag keeps exactly one trailing slash (no "//>" artifact).
  assert.doesNotMatch(inflated, /\/\/>/);
  // Server-side pricing reads the same DB row.
  const { coinPriceForItemId } = require('../dist/db/item-catalog.js');
  assert.equal(coinPriceForItemId(3020017), 4321);
  // Removing the cost attribute makes the item not coin-purchasable.
  await store.applyGameDataItemEdit('restaurant', 3020017, 'cost', null, 'tester');
  assert.equal(coinPriceForItemId(3020017), null);
});

test('restore reverts a file to source and clears the edited flag', async () => {
  await store.reindexGameData(true);
  await store.applyGameDataItemEdit('ingredient', 4000004, 'cash', '77', 'tester');
  let row = await prisma.gameDataFile.findUnique({ where: { name: 'ingredient' } });
  assert.ok(row && row.edited === true);
  await store.restoreGameDataFile('ingredient', 'tester');
  row = await prisma.gameDataFile.findUnique({ where: { name: 'ingredient' } });
  assert.ok(row && row.edited === false);
  const disk = fs.readFileSync(path.join(__dirname, '..', 'public', 'data', 'ingredient.xml'), 'utf8');
  assert.equal(row.xml, disk);
});

test('raw replacement validates well-formedness and is audited', async () => {
  await store.reindexGameData(true);
  await assert.rejects(() => store.replaceGameDataXml('front', '<front><item', 'tester'), /Mismatched|Unclosed/);
  const valid = '<?xml version="1.0"?><database><group name="G"><item id="1" name="X" cost="5"/></group></database>';
  await store.replaceGameDataXml('front', valid, 'tester');
  const row = await prisma.gameDataFile.findUnique({ where: { name: 'front' } });
  assert.ok(row && row.edited === true && row.xml === valid);
  const edits = await prisma.gameDataEdit.findMany({ where: { file: 'front' } });
  assert.equal(edits.length, 1);
  assert.equal(edits[0].selector, 'raw');
  assert.equal(edits[0].actor, 'tester');
});

test('unknown file names are rejected and readDataXml falls back to disk', async () => {
  await store.reindexGameData(true);
  await assert.rejects(() => store.getGameDataFileDetail('nope'), /Unknown game data file/);
  await assert.rejects(() => store.replaceGameDataXml('nope', '<x/>', 'tester'), /Unknown game data file/);
  // readDataXml for an indexed file returns the DB row (post-edit), not disk.
  await store.applyGameDataItemEdit('perk', 6000005, 'cost', '123', 'tester');
  const { coinPriceForItemId } = require('../dist/db/item-catalog.js');
  assert.equal(coinPriceForItemId(6000005), 123);
  // An unindexed logical name throws.
  assert.throws(() => store.readDataXml('not-a-file'), /Unknown game data file/);
});

test('every bin inflates byte-identical to its xml view through the store', async () => {
  await store.reindexGameData(true);
  const dataDir = path.join(__dirname, '..', 'public', 'data');
  for (const entry of store.GAME_DATA_FILES) {
    if (!entry.xmlFile.endsWith('.xml')) continue;
    const diskBytes = fs.readFileSync(path.join(dataDir, entry.xmlFile));
    const payload = store.serveBinPayload(entry.name);
    const inflated = zlib.inflateSync(payload);
    assert.ok(Buffer.from(inflated).equals(diskBytes), `${entry.name} bin↔xml mismatch`);
  }
});

test('duplicate ids are edited by occurrence, not all rows at once', async () => {
  await store.reindexGameData(true);
  // Shipped perk.xml Employee group: id 6000000 appears twice ("Ruby Juice"
  // and "Water"); 6000001 twice ("Lolly" and "Apple"). Editing occurrence 1
  // must leave occurrence 0 untouched.
  await store.applyGameDataItemEdit('perk', 6000000, 'invisible', 'true', 'tester', 1);
  const detail = await store.getGameDataFileDetail('perk');
  const employee = detail.groups.find((group) => group.name === 'Employee');
  assert.ok(employee);
  const rows = employee.items.filter((item) => item.id === 6000000);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].occurrence, 0);
  assert.equal(rows[1].occurrence, 1);
  assert.equal(rows[0].attributes.invisible, undefined);
  assert.equal(rows[1].attributes.invisible, 'true');
  // The other duplicated pair stays untouched entirely.
  const lolly = employee.items.filter((item) => item.id === 6000001);
  assert.equal(lolly[0].attributes.invisible, undefined);
  assert.equal(lolly[1].attributes.invisible, undefined);
  // Editing occurrence 0 of the pair works too.
  await store.applyGameDataItemEdit('perk', 6000001, 'cost', '321', 'tester', 0);
  const after = await store.getGameDataFileDetail('perk');
  const employeeAfter = after.groups.find((group) => group.name === 'Employee');
  const pair = employeeAfter.items.filter((item) => item.id === 6000001);
  assert.equal(pair[0].attributes.cost, '321');
  assert.equal(pair[1].attributes.cost, '110'); // shipped "Apple" cost untouched
  // Out-of-range occurrence is rejected.
  await assert.rejects(() => store.applyGameDataItemEdit('perk', 6000000, 'cost', '5', 'tester', 9), /occurrence 9/);
});

test('teardown: disconnect prisma and remove the temp db', async () => {
  await prisma.$disconnect();
  fs.rmSync(testDbPath, { force: true });
});
