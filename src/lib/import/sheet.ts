import { secondsToTime } from '../calc';
import { cleanValue } from '../fieldValues';
import { clockSeconds } from '../invoice/hours';

/*
 * Reads hours from a spreadsheet (the app's own Timesheet sheet, edited by hand
 * or by an assistant, or any table with similar headers). Cells arrive as plain
 * values; nothing here depends on the file format.
 */

export type CellValue = string | number | boolean | Date | null | undefined;
export interface SheetData {
  name: string;
  rows: CellValue[][];
}

export type RowProblem = 'date' | 'time' | 'midnight' | 'hours';

export interface SheetRow {
  /** Row number as shown in Excel. */
  line: number;
  date: string;
  start?: string;
  end?: string;
  /** Hours cell, when it has a value. */
  hours?: number;
  description: string;
  category: string;
  requestedBy: string;
  project: string;
  /** Other columns with a value, keyed by their header in lower case. */
  other: Record<string, CellValue>;
}

export interface ParsedSheet {
  name: string;
  rows: SheetRow[];
  problems: { line: number; problem: RowProblem; text: string }[];
}

type Column = 'date' | 'start' | 'end' | 'hours' | 'description' | 'category' | 'requestedBy' | 'project';

const HEADERS: Record<Column, string[]> = {
  date: ['date', 'fecha', 'dia', 'day', 'work date'],
  start: ['start', 'start time', 'inicio', 'hora inicio', 'hora de inicio', 'from', 'desde', 'entrada', 'time in', 'clock in'],
  end: ['end', 'end time', 'fin', 'hora fin', 'hora de fin', 'final', 'to', 'hasta', 'salida', 'time out', 'clock out'],
  hours: ['hours', 'horas', 'hrs', 'duration', 'duracion', 'total hours', 'hours worked', 'horas trabajadas', 'total horas'],
  description: ['description', 'descripcion', 'task', 'tarea', 'activity', 'actividad', 'details', 'detalle', 'detalles', 'work', 'trabajo'],
  category: ['category', 'categoria', 'type', 'tipo'],
  requestedBy: ['requested by', 'solicitado por', 'pedido por', 'requester', 'solicitante'],
  project: ['project', 'proyecto', 'event', 'evento'],
};

/** Lower case, no accents, single spaces: how headers and names are compared. */
export function headerKey(value: CellValue): string {
  return cleanValue(typeof value === 'string' ? value : '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[.:*]+$/, '')
    .replace(/ ?\((h|hrs|hours|horas|decimal)\)$/, '');
}

const DAY = 86400;
const EXCEL_EPOCH = Date.UTC(1899, 11, 30);

function isoDate(y: number, m: number, d: number): string | null {
  const year = y < 100 ? 2000 + y : y;
  const date = new Date(Date.UTC(year, m - 1, d));
  if (year < 1990 || year > 2200 || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString().slice(0, 10);
}

const MONTHS = ['jan|ene', 'feb', 'mar', 'apr|abr', 'may', 'jun', 'jul', 'aug|ago', 'sep|set', 'oct', 'nov', 'dec|dic'].map((m) => new RegExp(`^(${m})`));

/** Dates as Excel dates, serial numbers, ISO, 10/29/26, "Oct 29, 2026" or "29 oct 2026". */
export function parseDate(value: CellValue, dayFirst: boolean): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : isoDate(value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate());
  if (typeof value === 'number') return value > 30000 && value < 110000 ? new Date(EXCEL_EPOCH + Math.floor(value) * DAY * 1000).toISOString().slice(0, 10) : null;
  if (typeof value !== 'string') return null;
  const text = headerKey(value);
  const iso = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(text);
  if (iso) return isoDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const slashed = /(?:^|\s)(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})(?:\s|$)/.exec(text);
  if (slashed) {
    const [a, b, y] = [Number(slashed[1]), Number(slashed[2]), Number(slashed[3])];
    const day = a > 12 || (dayFirst && b <= 12);
    return day ? isoDate(y, b, a) : isoDate(y, a, b);
  }
  const words = text.split(/[^a-z0-9]+/);
  const month = words.map((w) => MONTHS.findIndex((m) => m.test(w))).find((i) => i >= 0);
  const numbers = words.filter((w) => /^\d+(st|nd|rd|th)?$/.test(w)).map((w) => parseInt(w, 10));
  const year = numbers.find((n) => n > 1900);
  const day = numbers.find((n) => n <= 31);
  return month !== undefined && year && day ? isoDate(year, month + 1, day) : null;
}

/** Clock time as "HH:mm:ss". undefined = empty cell, null = not a time. */
export function parseTime(value: CellValue): string | undefined | null {
  if (value === null || value === undefined || value === '') return undefined;
  let seconds: number | null = null;
  if (value instanceof Date) {
    // Times come as a fraction of day zero; a full date and time keeps only its time.
    const total = Math.round((value.getTime() - EXCEL_EPOCH) / 1000);
    seconds = total === DAY ? DAY : ((total % DAY) + DAY) % DAY;
  } else if (typeof value === 'number') {
    if (value >= 0 && value <= 1) seconds = Math.round(value * DAY);
    else if (value > 30000) seconds = Math.round((value % 1) * DAY);
  } else if (typeof value === 'string') {
    const text = value.trim().toLowerCase().replace(/[\s.]/g, '');
    if (text === '' || text === '-') return undefined;
    const match = /^(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?(am|pm|a|p)?$/.exec(text);
    if (match && (match[2] || match[4])) {
      let h = Number(match[1]);
      const half = match[4]?.[0];
      if (half && (h < 1 || h > 12)) return null;
      if (half === 'p' && h < 12) h += 12;
      if (half === 'a' && h === 12) h = 0;
      if (h <= 24 && Number(match[2] ?? 0) < 60 && Number(match[3] ?? 0) < 60) seconds = h * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
    }
  }
  return seconds === null || seconds > DAY ? null : secondsToTime(seconds);
}

/** Hours from 4.18, "4,18", "4:10", "4h 10m" or an [h]:mm duration. undefined = empty, null = not hours. */
export function parseHours(value: CellValue): number | undefined | null {
  if (value === null || value === undefined || value === '') return undefined;
  if (value instanceof Date) return (value.getTime() - EXCEL_EPOCH) / 3600000;
  if (typeof value === 'number') return value >= 0 ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  if (text === '' || text === '-') return undefined;
  const clock = /^(\d{1,3}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (clock) return Number(clock[1]) + Number(clock[2]) / 60 + Number(clock[3] ?? 0) / 3600;
  const units = /^(?:(\d+)\s*h(?:rs?|ours?|oras?)?)?\s*(?:(\d+)\s*m(?:in(?:utes|utos|s)?)?)?$/.exec(text);
  if (units && (units[1] || units[2])) return Number(units[1] ?? 0) + Number(units[2] ?? 0) / 60;
  const plain = /^(\d+(?:[.,]\d+)?)\s*(?:h|hrs?|hours?|horas?)?$/.exec(text);
  return plain ? Number(plain[1].replace(',', '.')) : null;
}

function text(value: CellValue): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).trim();
}

function findHeader(rows: CellValue[][]): { index: number; columns: Partial<Record<Column, number>>; labels: string[] } | null {
  for (let index = 0; index < Math.min(rows.length, 40); index++) {
    const labels = Array.from(rows[index] ?? [], headerKey);
    const columns: Partial<Record<Column, number>> = {};
    for (const key of Object.keys(HEADERS) as Column[]) {
      // Earlier names in each list win, so "Hours" beats "Duration".
      const found = HEADERS[key].map((name) => labels.indexOf(name)).find((i) => i >= 0);
      if (found !== undefined) columns[key] = found;
    }
    if (columns.date !== undefined && (columns.hours !== undefined || (columns.start !== undefined && columns.end !== undefined))) return { index, columns, labels };
  }
  return null;
}

function parseSheet(sheet: SheetData, dayFirstDefault: boolean): (ParsedSheet & { timed: boolean }) | null {
  const header = findHeader(sheet.rows);
  if (!header) return null;
  const { columns, labels, index } = header;
  const body = sheet.rows.slice(index + 1);
  const cell = (row: CellValue[], key: Column) => (columns[key] === undefined ? undefined : row[columns[key]]);

  // 29/10/2026 can only be day first: one such date settles the whole column.
  const slashed = body.map((r) => /^\D*(\d{1,2})[/.-](\d{1,2})[/.-]\d{2,4}/.exec(text(cell(r, 'date')))).filter((m) => m !== null);
  const dayFirst = slashed.some((m) => Number(m[1]) > 12) || (dayFirstDefault && !slashed.some((m) => Number(m[2]) > 12));

  const known = new Set(Object.values(columns));
  const rows: SheetRow[] = [];
  const problems: ParsedSheet['problems'] = [];
  body.forEach((raw, i) => {
    const line = index + i + 2;
    const row = raw ?? [];
    const dateCell = cell(row, 'date');
    const description = text(cell(row, 'description'));
    const label = row.map(text).filter(Boolean).slice(0, 4).join(' | ').slice(0, 120);
    const empty = (['date', 'start', 'end', 'hours'] as const).every((k) => text(cell(row, k)) === '');
    if (empty || row.some((v) => typeof v === 'string' && /^(grand |sub)?total(es)?\b/.test(headerKey(v)) && v !== cell(row, 'description'))) return;

    const date = parseDate(dateCell, dayFirst);
    if (!date) return void problems.push({ line, problem: 'date', text: label });
    const start = parseTime(cell(row, 'start'));
    let end = parseTime(cell(row, 'end'));
    const hours = parseHours(cell(row, 'hours'));
    if (start === null || end === null) return void problems.push({ line, problem: 'time', text: label });
    if (hours === null) return void problems.push({ line, problem: 'hours', text: label });
    // Midnight as an end time means the end of that day.
    if (end !== undefined && clockSeconds(end) === 0 && start) end = secondsToTime(DAY);
    if (start && end && clockSeconds(end)! <= clockSeconds(start)!) return void problems.push({ line, problem: 'midnight', text: label });
    if (start && !end && hours) {
      const finish = clockSeconds(start)! + Math.round(hours * 3600);
      if (finish <= DAY) end = secondsToTime(finish);
    }
    if (!(start && end) && !hours) return void problems.push({ line, problem: 'hours', text: label });
    if ((hours ?? 0) > 24) return void problems.push({ line, problem: 'hours', text: label });

    const other: SheetRow['other'] = {};
    labels.forEach((name, ci) => {
      if (name && !known.has(ci) && text(row[ci]) !== '') other[name] = row[ci];
    });
    rows.push({
      line,
      date,
      ...(start && end ? { start, end } : {}),
      ...(hours ? { hours } : {}),
      description,
      category: cleanValue(text(cell(row, 'category'))),
      requestedBy: cleanValue(text(cell(row, 'requestedBy'))),
      project: cleanValue(text(cell(row, 'project'))),
      other,
    });
  });
  return { name: sheet.name, rows, problems, timed: columns.start !== undefined && columns.end !== undefined };
}

/**
 * Every sheet that has a table of hours, best one first: the app's Timesheet,
 * then tables with start and end times, then the longest. Only one is used, so
 * an invoice's own lines are never counted on top of its timesheet.
 */
export function parseSheets(sheets: SheetData[], dayFirst = false): ParsedSheet[] {
  return sheets
    .map((s) => parseSheet(s, dayFirst))
    .filter((s): s is NonNullable<typeof s> => s !== null && s.rows.length + s.problems.length > 0)
    .sort((a, b) => Number(headerKey(b.name) === 'timesheet') - Number(headerKey(a.name) === 'timesheet') || Number(b.timed) - Number(a.timed) || b.rows.length - a.rows.length)
    .map(({ name, rows, problems }) => ({ name, rows, problems }));
}

/** CSV text to rows; accepts comma, semicolon or tab, and quoted cells. */
export function parseCsv(source: string): CellValue[][] {
  const input = source.replace(/^\uFEFF/, '');
  const firstLine = input.split(/\r?\n/, 1)[0] ?? '';
  const separator = [',', ';', '\t'].sort((a, b) => firstLine.split(b).length - firstLine.split(a).length)[0];
  const rows: string[][] = [[]];
  let value = '';
  let quoted = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quoted) {
      if (ch === '"' && input[i + 1] === '"') {
        value += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else value += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === separator || ch === '\n') {
      rows[rows.length - 1].push(value.replace(/\r$/, ''));
      value = '';
      if (ch === '\n') rows.push([]);
    } else value += ch;
  }
  rows[rows.length - 1].push(value.replace(/\r$/, ''));
  return rows;
}
