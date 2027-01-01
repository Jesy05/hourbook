import { rangesOverlap } from '../calc';
import { newId } from '../defaults';
import { cleanValue, valueKey } from '../fieldValues';
import { hoursBetween, round2 } from '../invoice/hours';
import type { CustomValue, Entry, Profile } from '../types';
import { headerKey, type CellValue, type SheetRow } from './sheet';

/*
 * Compares spreadsheet rows with the entries already saved, so importing the
 * same file twice, or a corrected copy of an export, never creates duplicates.
 */

/**
 * new: not in the app. changed: the same entry with something corrected.
 * same: already saved. review: looks like one that is already there, so it is
 * left for the person to decide. repeated: the same row twice in the file.
 */
export type ImportKind = 'new' | 'changed' | 'same' | 'review' | 'repeated';
export type ChangedField = 'start' | 'end' | 'hours' | 'description' | 'category' | 'requestedBy' | 'project' | 'custom';
export type ImportNote = 'overlap' | 'similar' | 'hoursMismatch';

export interface ImportItem {
  line: number;
  kind: ImportKind;
  /** What gets saved: a new entry, or the saved one with the corrections. */
  entry: Entry;
  /** The saved entry this row matches, overlaps or looks like. */
  existing?: Entry;
  changes: ChangedField[];
  notes: ImportNote[];
}

export interface ImportPlan {
  items: ImportItem[];
  /** Saved entries between the file's first and last date that the file does not have. They are kept. */
  notInFile: Entry[];
}

const hoursOf = (e: Entry) => e.seconds / 3600;
/** Equal at the 2 decimals shown in Excel, allowing for how each side rounds. */
const sameHours = (a: number, b: number) => Math.abs(round2(a) - round2(b)) < 0.0101;
const minute = (time: string | undefined) => time?.slice(0, 5);
const rowHours = (r: SheetRow) => r.hours ?? hoursBetween(r.start, r.end) ?? 0;

function toCustom(value: CellValue, type: 'text' | 'select' | 'number' | 'checkbox'): CustomValue | undefined {
  if (type === 'checkbox') return value === true || /^(yes|si|true|x|1)$/.test(headerKey(typeof value === 'number' ? String(value) : value)) ? true : undefined;
  if (type === 'number') {
    const n = typeof value === 'number' ? value : Number(String(value).trim().replace(',', '.'));
    return Number.isFinite(n) ? n : undefined;
  }
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).trim();
}

function customValues(row: SheetRow, profile: Profile): Record<string, CustomValue> {
  const out: Record<string, CustomValue> = {};
  for (const field of profile.customFields.filter((f) => f.enabled && f.name.trim())) {
    const cell = row.other[headerKey(field.name)];
    const value = cell === undefined ? undefined : toCustom(cell, field.type);
    if (value !== undefined) out[field.id] = value;
  }
  return out;
}

/** The profile's spelling of a category, or the text as written for a new one. */
function category(profile: Profile, value: string): string {
  return profile.categories.find((c) => valueKey(c) === valueKey(value)) ?? value;
}

function createEntry(row: SheetRow, profile: Profile, now: number): Entry {
  const span = hoursBetween(row.start, row.end);
  // Times carry seconds, so they win over a rounded hours cell that agrees with them.
  const hours = span !== null && (row.hours === undefined || sameHours(span, row.hours)) ? span : (row.hours ?? 0);
  const custom = customValues(row, profile);
  return {
    id: newId(),
    profileId: profile.id,
    date: row.date,
    ...(row.start && row.end ? { start: row.start, end: row.end } : {}),
    seconds: Math.round(hours * 3600),
    description: row.description,
    category: category(profile, row.category || profile.categories.find((c) => c === 'Other') || profile.categories[0] || ''),
    ...(row.requestedBy ? { requestedBy: row.requestedBy } : {}),
    ...(row.project ? { project: row.project } : {}),
    ...(Object.keys(custom).length ? { custom } : {}),
    createdAt: now,
  };
}

/** The saved entry with the row's corrections. An empty cell never erases a saved value. */
function correctEntry(row: SheetRow, entry: Entry, profile: Profile): { entry: Entry; changes: ChangedField[] } {
  const next: Entry = { ...entry };
  const changes: ChangedField[] = [];
  const before = hoursBetween(entry.start, entry.end);
  if (row.start && row.end) {
    if (minute(row.start) !== minute(entry.start)) {
      next.start = row.start;
      changes.push('start');
    }
    if (minute(row.end) !== minute(entry.end)) {
      next.end = row.end;
      changes.push('end');
    }
  }
  const span = hoursBetween(next.start, next.end);
  if (row.hours !== undefined && !sameHours(row.hours, hoursOf(entry))) {
    const exact = span !== null && sameHours(span, row.hours) ? span : row.hours;
    next.seconds = Math.round(exact * 3600);
    changes.push('hours');
  } else if (changes.length && span !== null) {
    // Times corrected but hours left as they were: recalculate, keeping any pause.
    const pause = before === null ? 0 : Math.max(0, before * 3600 - entry.seconds);
    next.seconds = Math.max(0, Math.round(span * 3600 - pause));
    if (!sameHours(hoursOf(next), hoursOf(entry))) changes.push('hours');
  }
  if (row.description && cleanValue(row.description) !== cleanValue(entry.description)) {
    next.description = row.description;
    changes.push('description');
  }
  if (row.category && valueKey(row.category) !== valueKey(entry.category)) {
    next.category = category(profile, row.category);
    changes.push('category');
  }
  for (const field of ['requestedBy', 'project'] as const) {
    if (row[field] && valueKey(row[field]) !== valueKey(entry[field])) {
      next[field] = row[field];
      changes.push(field);
    }
  }
  const custom = customValues(row, profile);
  if (Object.entries(custom).some(([id, v]) => entry.custom?.[id] !== v)) {
    next.custom = { ...entry.custom, ...custom };
    changes.push('custom');
  }
  return { entry: next, changes };
}

export function planImport(rows: SheetRow[], allEntries: Entry[], profile: Profile, now = Date.now()): ImportPlan {
  const entries = allEntries.filter((e) => e.profileId === profile.id);
  const byDate = new Map<string, Entry[]>();
  for (const e of entries) byDate.set(e.date, [...(byDate.get(e.date) ?? []), e]);
  const used = new Set<string>();
  const matched = new Map<SheetRow, Entry>();

  const sameTimes = (r: { start?: string; end?: string }, e: { start?: string; end?: string }) =>
    !!r.start && !!e.start && minute(r.start) === minute(e.start) && minute(r.end) === minute(e.end);
  const sameText = (r: SheetRow, e: Entry) => valueKey(r.description) === valueKey(e.description);

  // Surest matches first, over the whole file, so a loose match never takes another row's entry.
  const passes: ((r: SheetRow, e: Entry) => boolean)[] = [
    (r, e) => sameTimes(r, e) && sameText(r, e),
    sameTimes,
    (r, e) => (!r.start || !e.start) && sameHours(rowHours(r), hoursOf(e)) && sameText(r, e),
    (r, e) => (!r.start || !e.start) && sameHours(rowHours(r), hoursOf(e)) && (!cleanValue(r.description) || !cleanValue(e.description)),
    (r, e) => !!r.start && !!e.start && (minute(r.start) === minute(e.start) || minute(r.end) === minute(e.end)),
    (r, e) => !!cleanValue(r.description) && sameText(r, e) && rangesOverlap(r, e),
  ];
  for (const fits of passes) {
    for (const row of rows) {
      if (matched.has(row)) continue;
      const entry = (byDate.get(row.date) ?? []).find((e) => !used.has(e.id) && fits(row, e));
      if (entry) {
        matched.set(row, entry);
        used.add(entry.id);
      }
    }
  }

  const items: ImportItem[] = [];
  const added: Entry[] = [];
  for (const row of rows) {
    const existing = matched.get(row);
    if (existing) {
      const { entry, changes } = correctEntry(row, existing, profile);
      items.push({ line: row.line, kind: changes.length ? 'changed' : 'same', entry, existing, changes, notes: [] });
      continue;
    }
    const entry = createEntry(row, profile, now);
    const others = [...(byDate.get(row.date) ?? []), ...added.filter((e) => e.date === row.date)];
    const twin = others.find((e) => sameTimes(row, e) || (!row.start && !e.start && sameHours(rowHours(row), hoursOf(e)) && sameText(row, e)));
    if (twin) {
      items.push({ line: row.line, kind: 'repeated', entry, existing: twin, changes: [], notes: [] });
      continue;
    }
    const clash = others.find((e) => rangesOverlap(entry, e));
    // Same text with other hours, or a row that lost its times but lasts the same: may be the same work.
    const similar = clash
      ? undefined
      : others.find((e) => (!row.start || !e.start) && ((!!cleanValue(row.description) && sameText(row, e)) || (!row.start && !!e.start && sameHours(rowHours(row), hoursOf(e)))));
    const span = hoursBetween(entry.start, entry.end);
    const notes: ImportNote[] = [...(clash ? (['overlap'] as const) : similar ? (['similar'] as const) : []), ...(span !== null && !sameHours(span, hoursOf(entry)) ? (['hoursMismatch'] as const) : [])];
    items.push({ line: row.line, kind: clash || similar ? 'review' : 'new', entry, existing: clash ?? similar, changes: [], notes });
    added.push(entry);
  }

  const dates = rows.map((r) => r.date).sort();
  const notInFile = dates.length
    ? entries.filter((e) => e.date >= dates[0] && e.date <= dates[dates.length - 1] && !used.has(e.id)).sort((a, b) => a.date.localeCompare(b.date) || (a.start ?? '').localeCompare(b.start ?? ''))
    : [];
  return { items, notInFile };
}
