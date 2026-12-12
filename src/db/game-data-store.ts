// ADR-0041: DB-backed game data. The shipped assets under server/public/data/
// are re-indexed into GameDataFile rows; the HTTP layer regenerates .bin/.xml
// payloads from those rows at serve time, and every server-side reader
// (item-catalog, cash-catalog, recipe-catalog, daily-ingredients, garden-plot)
// reads through this module so pricing/moderation always agree with what the
// client receives. Disk files stay pristine as the re-index source; sourceHash
// tracks drift; edited=true once any admin edit diverges from source.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import * as zlib from 'node:zlib';
import { prisma } from './client';

export type GameDataKind = 'items' | 'text' | 'collada' | 'newsletter' | 'resconfig' | 'challenge';

export interface GameDataFileEntry {
  readonly name: string;
  readonly kind: GameDataKind;
  /** Disk source asset: the decompressed .xml view (byte-identical to the inflated .bin). */
  readonly xmlFile: string;
}

// The 14 data files the client loads (GameInitLoader.ASSET_NAMES + resconfig).
// Logical name -> disk source + kind. quiz.xml is latin-1 (two non-ASCII
// bytes), so encoding is detected per file, not assumed.
export const GAME_DATA_FILES: readonly GameDataFileEntry[] = [
  { name: 'restaurant', kind: 'items', xmlFile: 'restaurant.xml' },
  { name: 'front', kind: 'items', xmlFile: 'front.xml' },
  { name: 'avatar', kind: 'items', xmlFile: 'avatar.xml' },
  { name: 'ingredient', kind: 'items', xmlFile: 'ingredient.xml' },
  { name: 'recipe', kind: 'items', xmlFile: 'recipe.xml' },
  { name: 'perk', kind: 'items', xmlFile: 'perk.xml' },
  { name: 'appointment', kind: 'items', xmlFile: 'appointment.xml' },
  { name: 'quiz', kind: 'items', xmlFile: 'quiz.xml' },
  { name: 'challenge', kind: 'challenge', xmlFile: 'challenge.xml' },
  { name: 'model', kind: 'collada', xmlFile: 'model.xml' },
  { name: 'lang_en', kind: 'text', xmlFile: 'lang_en.xml' },
  { name: 'lang_fr', kind: 'text', xmlFile: 'lang_fr.xml' },
  { name: 'newsletter', kind: 'newsletter', xmlFile: 'newsletter[1].xml' },
  { name: 'resconfig', kind: 'resconfig', xmlFile: 'resconfig[1].xml' },
];

export function dataDir(): string {
  return path.resolve(__dirname, '..', '..', 'public', 'data');
}

/** Logical name for a data-file request path (basename minus `[1]` minus extension). */
export function logicalNameFromRequest(filePath: string): string {
  const base = path.basename(filePath).replace(/\[\d+\]/g, '').replace(/\.(bin|xml)$/i, '');
  return base;
}

export function isDataFilePath(filePath: string): boolean {
  const dir = dataDir();
  return filePath.startsWith(dir + path.sep);
}

// ---------------------------------------------------------------------------
// Encoding + source bytes
// ---------------------------------------------------------------------------

function detectEncoding(bytes: Buffer): 'utf8' | 'latin1' {
  // Strict UTF-8 decode; the shipped quiz.xml carries two latin-1 bytes and
  // must round-trip byte-identically, so it is stored as latin1.
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    // Re-encode and compare: guarantees a lossless round trip.
    return Buffer.from(text, 'utf8').equals(bytes) ? 'utf8' : 'latin1';
  } catch {
    return 'latin1';
  }
}

function readSourceBytes(entry: GameDataFileEntry): Buffer {
  return fs.readFileSync(path.join(dataDir(), entry.xmlFile));
}

export function sourceHashOf(entry: GameDataFileEntry): string {
  return crypto.createHash('sha256').update(readSourceBytes(entry)).digest('hex');
}

// ---------------------------------------------------------------------------
// In-memory cache + revision (sync readers)
// ---------------------------------------------------------------------------

interface CachedRow {
  readonly name: string;
  readonly kind: GameDataKind;
  readonly xml: string;
  readonly encoding: 'utf8' | 'latin1';
  readonly sourceHash: string;
  readonly edited: boolean;
}

let cache = new Map<string, CachedRow>();
let revision = 0;

export function gameDataRevision(): number {
  return revision;
}

function bumpRevision(): void {
  revision++;
}

/** Loads every GameDataFile row into the in-memory cache (server startup). */
export async function loadGameDataCache(): Promise<void> {
  const rows = await prisma.gameDataFile.findMany();
  cache = new Map(rows.map((row) => [row.name, {
    name: row.name,
    kind: row.kind as GameDataKind,
    xml: row.xml,
    encoding: row.encoding === 'latin1' ? 'latin1' : 'utf8',
    sourceHash: row.sourceHash,
    edited: row.edited,
  }]));
  bumpRevision();
}

/**
 * Startup hook (ADR-0041): hydrate the cache, and when the table is empty
 * (first boot after upgrade) re-index every data file from the disk assets so
 * the DB-backed pipeline is active immediately.
 */
export async function ensureGameDataIndexed(): Promise<ReindexSummary | null> {
  await loadGameDataCache();
  if (cache.size > 0) return null;
  return reindexGameData(false);
}

/**
 * The canonical XML text for a logical file name, for server-side readers.
 * DB row first (admin edits win), disk source as fallback so a never-re-indexed
 * database behaves exactly like today.
 */
export function readDataXml(name: string): string {
  const cached = cache.get(name);
  if (cached) return cached.xml;
  const entry = GAME_DATA_FILES.find((candidate) => candidate.name === name);
  if (!entry) throw new Error(`Unknown game data file: ${name}`);
  const bytes = readSourceBytes(entry);
  const encoding = detectEncoding(bytes);
  return encoding === 'latin1' ? bytes.toString('latin1') : bytes.toString('utf8');
}

export function dataFileKind(name: string): GameDataKind {
  const entry = GAME_DATA_FILES.find((candidate) => candidate.name === name);
  return entry?.kind ?? 'items';
}

/** Whether a DB row exists for this file (serve path consults this). */
export function hasGameDataRow(name: string): boolean {
  return cache.has(name);
}

export function cachedGameData(name: string): CachedRow | undefined {
  return cache.get(name);
}

// ---------------------------------------------------------------------------
// Re-index
// ---------------------------------------------------------------------------

export interface ReindexSummary {
  readonly files: number;
  readonly created: number;
  readonly resynced: number;
  readonly keptEdited: number;
  readonly unchanged: number;
}

/**
 * Upserts every data file from the disk source. Missing rows are created;
 * unedited rows are resynced to source (hash + xml); edited rows keep their xml
 * but refresh sourceHash so drift stays visible. force=true overwrites edits.
 */
export async function reindexGameData(force = false): Promise<ReindexSummary> {
  const summary = { files: 0, created: 0, resynced: 0, keptEdited: 0, unchanged: 0 };
  for (const entry of GAME_DATA_FILES) {
    const bytes = readSourceBytes(entry);
    const encoding = detectEncoding(bytes);
    const xml = encoding === 'latin1' ? bytes.toString('latin1') : bytes.toString('utf8');
    const sourceHash = crypto.createHash('sha256').update(bytes).digest('hex');
    const existing = await prisma.gameDataFile.findUnique({ where: { name: entry.name } });
    summary.files++;
    if (!existing) {
      await prisma.gameDataFile.create({
        data: { name: entry.name, kind: entry.kind, xml, encoding, sourceHash, edited: false },
      });
      summary.created++;
      continue;
    }
    if (existing.edited && !force) {
      await prisma.gameDataFile.update({
        where: { name: entry.name },
        data: { sourceHash, updatedAt: new Date() },
      });
      summary.keptEdited++;
      continue;
    }
    if (existing.xml === xml && existing.sourceHash === sourceHash) {
      summary.unchanged++;
      continue;
    }
    await prisma.gameDataFile.update({
      where: { name: entry.name },
      data: { xml, encoding, sourceHash, edited: false },
    });
    summary.resynced++;
  }
  await loadGameDataCache();
  return summary;
}

/** Restores one file from its disk source, discarding admin edits. */
export async function restoreGameDataFile(name: string, actor: string): Promise<CachedRow> {
  const entry = GAME_DATA_FILES.find((candidate) => candidate.name === name);
  if (!entry) throw new Error(`Unknown game data file: ${name}`);
  const bytes = readSourceBytes(entry);
  const encoding = detectEncoding(bytes);
  const xml = encoding === 'latin1' ? bytes.toString('latin1') : bytes.toString('utf8');
  const sourceHash = crypto.createHash('sha256').update(bytes).digest('hex');
  await prisma.gameDataFile.upsert({
    where: { name },
    update: { xml, encoding, sourceHash, edited: false },
    create: { name, kind: entry.kind, xml, encoding, sourceHash, edited: false },
  });
  await recordEdit(name, 'restore', '', '', actor);
  await loadGameDataCache();
  return cachedGameData(name)!;
}

// ---------------------------------------------------------------------------
// Validation + editing
// ---------------------------------------------------------------------------

/** Minimal well-formedness check (balanced tags, quoted attributes, comments/CDATA/PIs skipped). */
export function assertWellFormedXml(xml: string): void {
  if (!xml || !xml.trim()) throw new Error('XML is empty.');
  const stack: string[] = [];
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<\/?([A-Za-z_][\w:.-]*)((?:\s+[A-Za-z_:][\w:.-]*(?:\s*=\s*"[^"]*")?)*)\s*(\/?)>/g;
  let match: RegExpExecArray | null;
  let lastIndex = 0;
  while ((match = re.exec(xml)) !== null) {
    const token = match[0];
    if (token.startsWith('<!--') || token.startsWith('<![CDATA[') || token.startsWith('<?')) continue;
    lastIndex = re.lastIndex;
    const name = match[1]!;
    const attrs = match[2] ?? '';
    const selfClosing = match[3] === '/';
    if (!selfClosing && !token.startsWith('</')) stack.push(name);
    else if (token.startsWith('</')) {
      const open = stack.pop();
      if (open !== name) throw new Error(`Mismatched closing tag </${name}> (expected </${open ?? '?'}>).`);
    }
    void attrs;
  }
  if (stack.length > 0) throw new Error(`Unclosed tag <${stack[stack.length - 1]}>.`);
}

function attributePattern(attr: string): RegExp {
  return new RegExp(`\\b${attr}="[^"]*"`);
}

/** Sets/removes one attribute on an `<item ...>` tag string (keeps other attributes). */
function patchItemTag(tag: string, attr: string, value: string | null): string {
  const pattern = attributePattern(attr);
  if (value === null) {
    return tag.replace(new RegExp(`\\s*${attr}="[^"]*"`), '');
  }
  const encoded = value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  if (pattern.test(tag)) return tag.replace(pattern, `${attr}="${encoded}"`);
  return `${tag} ${attr}="${encoded}"`;
}

/**
 * Structured edit: set (value non-null) or remove (value null) one attribute on
 * the `occurrence`-th `<item ... id="N" .../>` in the file (0-based; shipped
 * data legitimately repeats ids, e.g. perk.xml Employee 6000000 "Ruby Juice"
 * and "Water", so edits must target one row). Returns the changed xml.
 */
export function editItemAttributeInXml(xml: string, itemId: number, attr: string, value: string | null, occurrence = 0): string {
  assertWellFormedXml(xml);
  if (!/^[A-Za-z_][\w:.-]*$/.test(attr)) throw new Error(`Invalid attribute name: ${attr}`);
  if (!Number.isInteger(occurrence) || occurrence < 0) throw new Error(`Invalid occurrence: ${occurrence}`);
  let changed = false;
  let seen = -1;
  // Lazy attribute group so a trailing `/` (self-closing) stays out of the tag
  // text and is re-emitted exactly once.
  const out = xml.replace(/<item\b([^>]*?)\s*\/?>/g, (match, tag: string) => {
    const idMatch = /(?:^|\s)id="(\d+)"/.exec(tag);
    if (!idMatch || Number(idMatch[1]) !== itemId) return match;
    seen++;
    if (seen !== occurrence) return match;
    const patched = patchItemTag(tag, attr, value);
    if (patched === tag) return match;
    changed = true;
    return `<item${patched}${match.endsWith('/>') ? '/>' : '>'}`;
  });
  if (!changed) throw new Error(`No <item id="${itemId}"> occurrence ${occurrence} found in this file.`);
  return out;
}

/** Saves a full replacement xml for a file (admin raw editor). */
export async function replaceGameDataXml(name: string, xml: string, actor: string): Promise<CachedRow> {
  const entry = GAME_DATA_FILES.find((candidate) => candidate.name === name);
  if (!entry) throw new Error(`Unknown game data file: ${name}`);
  assertWellFormedXml(xml);
  const encoding = detectEncoding(Buffer.from(xml, 'utf8'));
  await prisma.gameDataFile.upsert({
    where: { name },
    update: { xml, encoding, edited: true },
    create: { name, kind: entry.kind, xml, encoding, sourceHash: sourceHashOf(entry), edited: true },
  });
  await recordEdit(name, 'raw', '', String(xml.length), actor);
  await loadGameDataCache();
  return cachedGameData(name)!;
}

/** Applies a structured item-attribute edit and records the audit row. */
export async function applyGameDataItemEdit(
  name: string,
  itemId: number,
  attr: string,
  value: string | null,
  actor: string,
  occurrence = 0,
): Promise<CachedRow> {
  const current = readDataXml(name);
  const next = editItemAttributeInXml(current, itemId, attr, value, occurrence);
  const before = extractAttribute(current, itemId, attr, occurrence) ?? '';
  const after = value ?? '';
  await prisma.gameDataFile.upsert({
    where: { name },
    update: { xml: next, edited: true },
    create: { name, kind: dataFileKind(name), xml: next, encoding: 'utf8', sourceHash: sourceHashOf(GAME_DATA_FILES.find((c) => c.name === name)!), edited: true },
  });
  await recordEdit(name, `items.item[${itemId}#${occurrence}].${attr}`, before, after, actor);
  await loadGameDataCache();
  return cachedGameData(name)!;
}

function extractAttribute(xml: string, itemId: number, attr: string, occurrence = 0): string | null {
  const itemPattern = /<item\b([^>]*)\/?>/g;
  let seen = -1;
  for (const match of xml.matchAll(itemPattern)) {
    const tag = match[1] ?? '';
    const idMatch = /(?:^|\s)id="(\d+)"/.exec(tag);
    if (idMatch && Number(idMatch[1]) === itemId) {
      seen++;
      if (seen !== occurrence) continue;
      const attrMatch = attributePattern(attr).exec(tag);
      return attrMatch ? attrMatch[0].replace(/^[^=]*="|"$/g, '') : null;
    }
  }
  return null;
}

async function recordEdit(file: string, selector: string, before: string, after: string, actor: string): Promise<void> {
  await prisma.gameDataEdit.create({
    data: { file, selector, before: before.slice(0, 1000), after: after.slice(0, 1000), actor },
  });
}

// ---------------------------------------------------------------------------
// Admin read API
// ---------------------------------------------------------------------------

export interface GameDataFileInfo {
  readonly name: string;
  readonly kind: GameDataKind;
  readonly xmlBytes: number;
  readonly sourceHash: string;
  readonly edited: boolean;
  readonly createdAt: Date | null;
  readonly updatedAt: Date | null;
  readonly indexed: boolean;
  readonly itemCount: number | null;
}

export interface GameDataItemRow {
  readonly id: number;
  /** 0-based index among `<item id="N">` rows sharing this id (shipped dupes exist). */
  readonly occurrence: number;
  readonly attributes: Readonly<Record<string, string>>;
}

export interface GameDataGroupRow {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly items: GameDataItemRow[];
}

export interface GameDataFileDetail extends GameDataFileInfo {
  readonly xml: string;
  readonly encoding: 'utf8' | 'latin1';
  readonly groups: GameDataGroupRow[];
  readonly edits: Array<{ selector: string; before: string; after: string; actor: string; createdAt: Date }>;
}

export async function listGameDataFiles(): Promise<GameDataFileInfo[]> {
  const rows = await prisma.gameDataFile.findMany();
  const byName = new Map(rows.map((row) => [row.name, row]));
  return GAME_DATA_FILES.map((entry) => {
    const row = byName.get(entry.name);
    const itemCount = row ? countItems(row.xml) : null;
    return {
      name: entry.name,
      kind: entry.kind,
      xmlBytes: row ? Buffer.byteLength(row.xml, row.encoding === 'latin1' ? 'latin1' : 'utf8') : 0,
      sourceHash: row?.sourceHash ?? '',
      edited: row?.edited ?? false,
      createdAt: row?.createdAt ?? null,
      updatedAt: row?.updatedAt ?? null,
      indexed: Boolean(row),
      itemCount,
    };
  });
}

function countItems(xml: string): number {
  const matches = xml.match(/<item\b/g);
  return matches?.length ?? 0;
}

function parseGroups(xml: string): GameDataGroupRow[] {
  const groups: GameDataGroupRow[] = [];
  const groupBlock = /<group\b([^>]*)>([\s\S]*?)<\/group>/g;
  const occurrenceById = new Map<number, number>();
  for (const gm of xml.matchAll(groupBlock)) {
    const groupAttrs: Record<string, string> = {};
    for (const am of (gm[1] ?? '').matchAll(/([A-Za-z_:][\w:.-]*)="([^"]*)"/g)) {
      groupAttrs[am[1]!] = am[2]!;
    }
    const items: GameDataItemRow[] = [];
    for (const im of (gm[2] ?? '').matchAll(/<item\b([^>]*)\/?>/g)) {
      const attrs: Record<string, string> = {};
      for (const am of (im[1] ?? '').matchAll(/([A-Za-z_:][\w:.-]*)="([^"]*)"/g)) {
        attrs[am[1]!] = am[2]!;
      }
      const id = Number(attrs.id);
      if (Number.isInteger(id)) {
        const occurrence = occurrenceById.get(id) ?? 0;
        occurrenceById.set(id, occurrence + 1);
        items.push({ id, occurrence, attributes: attrs });
      }
    }
    groups.push({ name: groupAttrs.name ?? '', attributes: groupAttrs, items });
  }
  return groups;
}

export async function getGameDataFileDetail(name: string): Promise<GameDataFileDetail> {
  const entry = GAME_DATA_FILES.find((candidate) => candidate.name === name);
  if (!entry) throw new Error(`Unknown game data file: ${name}`);
  const row = await prisma.gameDataFile.findUnique({ where: { name } });
  const xml = row?.xml ?? readDataXml(name);
  const encoding = (row?.encoding as 'utf8' | 'latin1') ?? detectEncoding(Buffer.from(xml, 'utf8'));
  const edits = await prisma.gameDataEdit.findMany({ where: { file: name }, orderBy: { createdAt: 'desc' }, take: 50 });
  return {
    name,
    kind: entry.kind,
    xmlBytes: Buffer.byteLength(xml, encoding),
    sourceHash: row?.sourceHash ?? sourceHashOf(entry),
    edited: row?.edited ?? false,
    createdAt: row?.createdAt ?? null,
    updatedAt: row?.updatedAt ?? null,
    indexed: Boolean(row),
    itemCount: countItems(xml),
    xml,
    encoding,
    groups: entry.kind === 'items' ? parseGroups(xml) : [],
    edits: edits.map((edit) => ({ selector: edit.selector, before: edit.before, after: edit.after, actor: edit.actor, createdAt: edit.createdAt })),
  };
}

// ---------------------------------------------------------------------------
// Payload regeneration (serve path)
// ---------------------------------------------------------------------------

/** The .bin payload the client loads: zlib-compressed canonical xml (ADR-0041). */
export function serveBinPayload(name: string): Buffer | null {
  const row = cachedGameData(name);
  if (!row) return null;
  return zlib.deflateSync(Buffer.from(row.xml, row.encoding));
}

/** The .xml payload: canonical text encoded with the file's stored encoding. */
export function serveXmlPayload(name: string): Buffer | null {
  const row = cachedGameData(name);
  if (!row) return null;
  return Buffer.from(row.xml, row.encoding);
}
