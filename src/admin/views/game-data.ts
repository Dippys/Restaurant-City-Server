// Admin view: DB-backed game data editor (ADR-0041). Lists the 14 data files
// the client loads, shows source/edited status, and for each file offers a
// structured item editor (groups → items → attributes) plus a raw XML editor
// with well-formedness validation, restore-from-source, and an audit trail.
import { api } from '../api.js';
import { also, badge, confirmDialog, fmt, h, toast } from '../ui.js';
import type { GameDataFileDetail, GameDataFileInfo, GameDataGroupRow, GameDataItemRow } from '../types.js';

export async function render(container: HTMLElement, params: string[]): Promise<void> {
  const name = params[0] ? decodeURIComponent(params[0]) : '';
  if (name) return renderDetail(container, name);
  return renderList(container);
}

async function renderList(container: HTMLElement): Promise<void> {
  container.textContent = 'Loading…';
  const { files } = await api.gameDataFiles();
  let filter = '';
  const panel = h('section', { class: 'rc-panel' });
  const redraw = () => {
    const shown = files.filter((file) => !filter || `${file.name} ${file.kind}`.includes(filter));
    panel.textContent = '';
    panel.append(h('table', { class: 'rc-table' },
      h('thead', {}, h('tr', {}, ...['File', 'Kind', 'Size', 'Items', 'Status', 'Source hash', 'Updated', ''].map((label) => h('th', {}, label)))),
      h('tbody', {}, ...(shown.length ? shown.map((file) => h('tr', {},
        h('td', {}, h('b', {}, file.name), h('div', { class: 'rc-dim' }, file.indexed ? (file.edited ? 'edited in DB' : 'indexed from source') : 'not indexed')),
        h('td', {}, file.kind),
        h('td', {}, fmt(file.xmlBytes)),
        h('td', {}, file.itemCount === null ? '—' : fmt(file.itemCount)),
        h('td', {}, file.edited ? badge('EDITED', 'warn') : file.indexed ? badge('source', 'ok') : badge('disk only', 'muted')),
        h('td', { class: 'rc-mono rc-dim' }, file.sourceHash ? file.sourceHash.slice(0, 12) : '—'),
        h('td', {}, file.updatedAt ? new Date(file.updatedAt).toLocaleString() : '—'),
        h('td', {}, also(h('button', { class: 'rc-btn small', type: 'button' }, 'Open'), (button) => button.addEventListener('click', () => { location.hash = `#/game-data/${encodeURIComponent(file.name)}`; }))),
      )) : [h('tr', {}, h('td', { colspan: '8', class: 'rc-empty' }, 'No data files.'))])),
    ));
  };
  const reindexButton = also(h('button', { class: 'rc-btn primary', type: 'button' }, 'Re-index all from source'), (button) => button.addEventListener('click', async () => {
    if (!(await confirmDialog('Re-index all game data?', 'Upserts every data file from the disk assets. Edited files keep their edits; unedited files are resynced to source.', false))) return;
    button.disabled = true;
    try {
      const result = await api.reindexGameData();
      toast(`Re-indexed ${fmt(result.result.files)} files: ${fmt(result.result.created)} created, ${fmt(result.result.resynced)} resynced, ${fmt(result.result.keptEdited)} kept edited, ${fmt(result.result.unchanged)} unchanged`);
      await renderList(container);
    } catch (error) { toast(error instanceof Error ? error.message : String(error), false); button.disabled = false; }
  }));
  const search = also(h('input', { class: 'rc-input', type: 'search', placeholder: 'search file, kind…' }), (input) => input.addEventListener('input', () => { filter = input.value.trim().toLowerCase(); redraw(); }));
  const edited = files.filter((file) => file.edited).length;
  const indexed = files.filter((file) => file.indexed).length;
  container.textContent = '';
  container.append(h('h1', { class: 'rc-title' }, 'Game data'),
    h('p', { class: 'rc-sub' }, 'The 14 data files the Flash client loads, served from the database (re-indexed from the shipped assets). Edits here reach the game immediately.'),
    h('div', { class: 'rc-cards' }, card('Files', fmt(files.length), 'client data files'), card('Indexed', fmt(indexed), 'rows in the database'), card('Edited', fmt(edited), 'diverged from source'), card('Items', fmt(files.reduce((sum, file) => sum + (file.itemCount ?? 0), 0)), 'item rows across files')),
    h('div', { class: 'rc-toolbar' }, search, reindexButton), panel);
  redraw();
}

function card(title: string, value: string, sub: string): HTMLElement {
  return h('div', { class: 'rc-card' }, h('div', { class: 'rc-card-value' }, value), h('div', { class: 'rc-card-title' }, title), h('div', { class: 'rc-dim' }, sub));
}

async function renderDetail(container: HTMLElement, name: string): Promise<void> {
  container.textContent = 'Loading…';
  const { file } = await api.gameDataFile(name);
  container.textContent = '';
  container.append(
    h('div', { class: 'rc-toolbar' },
      also(h('button', { class: 'rc-btn small', type: 'button' }, '← All files'), (button) => button.addEventListener('click', () => { location.hash = '#/game-data'; })),
      h('h1', { class: 'rc-title rc-grow' }, `Game data · ${file.name}`)),
    h('p', { class: 'rc-sub' }, `${file.kind} file · ${fmt(file.xmlBytes)} bytes · ${file.itemCount === null ? '—' : fmt(file.itemCount)} items · ${file.edited ? badge('EDITED', 'warn') : badge('source', 'ok')}`),
    h('div', { class: 'rc-toolbar' },
      also(h('button', { class: 'rc-btn', type: 'button' }, 'Restore from source'), (button) => button.addEventListener('click', async () => {
        if (!(await confirmDialog(`Restore ${file.name}?`, 'Discards every admin edit to this file and reloads it from the shipped disk asset.', true))) return;
        try { await api.restoreGameDataFile(file.name); toast('Restored from source'); await renderDetail(container, name); }
        catch (error) { toast(error instanceof Error ? error.message : String(error), false); }
      }))),
    h('section', { class: 'rc-panel' }, h('h2', {}, 'Structured editor'), file.kind === 'items' ? renderItemEditor(file) : h('p', { class: 'rc-note' }, `This file type (${file.kind}) has no item/group structure; use the raw XML editor below.`)),
    h('section', { class: 'rc-panel' }, h('h2', {}, 'Raw XML'), renderRawEditor(file, name, container)),
    h('section', { class: 'rc-panel' }, h('h2', {}, 'Edit history'), renderHistory(file)),
  );
}

function renderItemEditor(file: GameDataFileDetail): HTMLElement {
  const wrap = h('div', {});
  for (const group of file.groups) {
    wrap.append(renderGroup(group, file.name));
  }
  if (file.groups.length === 0) wrap.append(h('p', { class: 'rc-note' }, 'No groups parsed.'));
  return wrap;
}

function renderGroup(group: GameDataGroupRow, fileName: string): HTMLElement {
  const section = h('details', { class: 'rc-group' },
    h('summary', {}, h('b', {}, group.name || '(unnamed group)'), h('span', { class: 'rc-dim' }, ` · ${group.items.length} items`)));
  const panel = h('div', {});
  const dupIds = new Set<number>();
  for (const item of group.items) {
    if (group.items.filter((candidate) => candidate.id === item.id).length > 1) dupIds.add(item.id);
  }
  const table = h('table', { class: 'rc-table' }, h('thead', {}, h('tr', {}, ...['ID', 'Name', 'Cost', 'Cash', 'Invisible', 'Class', 'Other', ''].map((label) => h('th', {}, label)))));
  const tbody = h('tbody', {});
  for (const item of group.items) {
    tbody.append(renderItemRow(item, fileName, dupIds.has(item.id)));
  }
  table.append(tbody);
  panel.append(table);
  section.append(panel);
  return section;
}

const KNOWN_COLUMNS = ['id', 'name', 'cost', 'cash', 'invisible', 'className'];

function renderItemRow(item: GameDataItemRow, fileName: string, duplicated = false): HTMLTableRowElement {
  const attrs = item.attributes;
  const other = Object.keys(attrs).filter((key) => !KNOWN_COLUMNS.includes(key) && key !== 'hash').map((key) => `${key}=${attrs[key]}`).join(' ');
  const removeButton = also(h('button', { class: 'rc-btn small', type: 'button' }, '− remove'), (button) => button.addEventListener('click', async () => {
    const attr = prompt(`Remove attribute from item ${item.id}${duplicated ? ` (#${item.occurrence + 1})` : ''}:`, '');
    if (!attr) return;
    try { await api.editGameDataItem(fileName, { itemId: item.id, attr, value: null, occurrence: item.occurrence }); location.reload(); }
    catch (error) { toast(error instanceof Error ? error.message : String(error), false); }
  }));
  const idLabel = duplicated ? `${item.id} #${item.occurrence + 1}` : String(item.id);
  const row = h('tr', {},
    h('td', { class: 'rc-mono' }, idLabel),
    cell(item, 'name', fileName),
    cell(item, 'cost', fileName),
    cell(item, 'cash', fileName),
    cell(item, 'invisible', fileName),
    h('td', {}, attrs.className ?? ''),
    h('td', { class: 'rc-dim' }, other || '—'),
    h('td', {}, removeButton),
  );
  return row;
}

function cell(item: GameDataItemRow, attr: string, fileName: string): HTMLElement {
  const value = item.attributes[attr] ?? '';
  const input = also(h('input', { class: 'rc-input rc-cell', value, 'data-attr': attr }), (element) => element.addEventListener('change', async () => {
    const next = element.value.trim();
    if (next === value) return;
    try {
      await api.editGameDataItem(fileName, { itemId: item.id, attr, value: next === '' && attr !== 'name' ? null : next, occurrence: item.occurrence });
      toast(`Item ${item.id} ${attr} updated`);
      location.reload();
    } catch (error) { toast(error instanceof Error ? error.message : String(error), false); element.value = value; }
  }));
  return h('td', {}, input);
}

function renderRawEditor(file: GameDataFileDetail, name: string, container: HTMLElement): HTMLElement {
  const textarea = also(h('textarea', { class: 'rc-input rc-code', rows: '18', spellcheck: 'false' }), (area) => { area.value = file.xml; });
  const status = h('span', { class: 'rc-dim' }, 'Well-formedness is validated before saving.');
  const save = also(h('button', { class: 'rc-btn primary', type: 'button' }, 'Save raw XML'), (button) => button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await api.saveGameDataRaw(name, textarea.value);
      toast('Raw XML saved');
      await renderDetail(container, name);
    } catch (error) { toast(error instanceof Error ? error.message : String(error), false); button.disabled = false; }
  }));
  return h('div', {}, textarea, h('div', { class: 'rc-toolbar' }, save, status));
}

function renderHistory(file: GameDataFileDetail): HTMLElement {
  if (file.edits.length === 0) return h('p', { class: 'rc-note' }, 'No edits recorded yet.');
  return h('table', { class: 'rc-table' },
    h('thead', {}, h('tr', {}, ...['When', 'Actor', 'Selector', 'Before', 'After'].map((label) => h('th', {}, label)))),
    h('tbody', {}, ...file.edits.map((edit) => h('tr', {},
      h('td', {}, new Date(edit.createdAt).toLocaleString()),
      h('td', {}, edit.actor),
      h('td', { class: 'rc-mono' }, edit.selector),
      h('td', { class: 'rc-dim' }, edit.before || '—'),
      h('td', {}, edit.after || '—'),
    ))),
  );
}
