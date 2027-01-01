import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { newProfile } from '../defaults';
import { generateInvoiceDraft, refreshInvoiceDraft } from '../drafts';
import { buildInvoiceWorkbook } from '../excel/invoice';
import type { Entry, Profile } from '../types';
import { planImport } from './compare';
import { readWorkbook } from './read';
import { parseCsv, parseDate, parseHours, parseSheets, parseTime, type CellValue } from './sheet';

const profile: Profile = { ...newProfile(), id: 'p1', name: 'Jesy', invoiceMode: true, categories: ['Calendar', 'Other'] };
profile.invoice.rate = 20;

const entry = (id: string, date: string, start: string | undefined, end: string | undefined, seconds: number, description: string, extra: Partial<Entry> = {}): Entry => ({
  id, profileId: 'p1', date, start, end, seconds, description, category: 'Other', createdAt: 0, ...extra,
});
const entries: Entry[] = [
  entry('e1', '2026-10-29', '07:00:28', '11:11:19', 15051, 'Event setup', { requestedBy: 'Naima', project: 'NYC event (Nov 2)' }),
  // Paused for 30 minutes: fewer hours than start to end.
  entry('e2', '2026-10-30', '09:00:00', '11:00:00', 5400, 'Budget'),
  entry('e3', '2026-10-30', undefined, undefined, 3600, 'Emails'),
  entry('e4', '2026-10-31', '22:30:00', '23:59:59', 5400, 'Late calls'),
  entry('other', '2026-10-30', '13:00:00', '14:00:00', 3600, 'Someone else', { profileId: 'p2' }),
];
const HEAD = ['Date', 'Start', 'End', 'Hours', 'Requested by', 'Project', 'Category', 'Description'];
const rowsOf = (...rows: CellValue[][]) => parseSheets([{ name: 'Timesheet', rows: [HEAD, ...rows] }])[0].rows;
const plan = (...rows: CellValue[][]) => planImport(rowsOf(...rows), entries, profile, 1);
const kinds = (p: ReturnType<typeof plan>) => p.items.map((i) => i.kind);

/** Exports an invoice, lets a test edit the workbook, and reads the file back as the app does. */
async function exported(edit?: (ts: ExcelJS.Worksheet) => void, templateId = 'tpl-daily') {
  const draft = generateInvoiceDraft(profile, entries, '2026-10-01', '2026-10-31', '2026-10-31', undefined, { templateId });
  const wb = buildInvoiceWorkbook(draft, { customFields: [] });
  edit?.(wb.getWorksheet('Timesheet')!);
  return { draft, sheets: parseSheets(await readWorkbook((await wb.xlsx.writeBuffer()) as ArrayBuffer)) };
}

describe('round trip with the exported Excel', () => {
  it('finds every entry of an untouched export already saved', async () => {
    const { sheets } = await exported();
    expect(sheets[0].name).toBe('Timesheet');
    expect(sheets[0].problems).toEqual([]);
    const result = planImport(sheets[0].rows, entries, profile);
    expect(result.items.map((i) => i.kind)).toEqual(['same', 'same', 'same', 'same']);
    expect(result.notInFile).toEqual([]);
  });

  it('adds only the missing entries, updates the invoice, and a second upload adds nothing', async () => {
    const { draft, sheets } = await exported((ts) => {
      const total = ts.rowCount;
      ts.insertRow(total, [new Date(Date.UTC(2026, 9, 31)), 9 / 24, 10.5 / 24, 1.5, 'Naima', 'NYC event (Nov 2)', 'other', 'Flights']);
    });
    const first = planImport(sheets[0].rows, entries, profile);
    const added = first.items.filter((i) => i.kind === 'new').map((i) => i.entry);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ date: '2026-10-31', start: '09:00:00', end: '10:30:00', seconds: 5400, requestedBy: 'Naima', category: 'Other', description: 'Flights' });
    expect(first.items.filter((i) => i.kind === 'same')).toHaveLength(4);

    const saved = [...entries, ...added];
    const next = refreshInvoiceDraft({ ...draft, notes: 'Keep me', dueDateOverride: '2026-12-15' }, profile, saved);
    expect(next.timesheet).toHaveLength(5);
    expect(next.lines.map((l) => l.description)).toContain('10/31/26 | Naima - NYC event (Nov 2) | 1.50 hours');
    expect(next).toMatchObject({ id: draft.id, invoiceNumber: draft.invoiceNumber, notes: 'Keep me', dueDateOverride: '2026-12-15' });

    expect(planImport(sheets[0].rows, saved, profile).items.every((i) => i.kind === 'same')).toBe(true);
  });

  it('keeps hand-edited line items when the timesheet is refreshed', async () => {
    const { draft } = await exported();
    const manual = { ...draft, linesManual: true, lines: [{ id: 'l', description: 'Mine', hours: 1, rate: 1 }] };
    expect(refreshInvoiceDraft(manual, profile, entries).lines).toEqual(manual.lines);
  });
});

describe('comparing rows with saved entries', () => {
  it('corrects the same entry instead of adding another', () => {
    const p = plan(['2026-10-29', '07:00:28', '12:11:19', 5.18, 'naima', '', 'Calendar', 'Event setup and teardown']);
    expect(kinds(p)).toEqual(['changed']);
    expect(p.items[0].changes).toEqual(['end', 'hours', 'description', 'category']);
    expect(p.items[0].entry).toMatchObject({ id: 'e1', seconds: 18651, requestedBy: 'Naima', project: 'NYC event (Nov 2)', category: 'Calendar' });
  });

  it('keeps a pause when only the end time is corrected', () => {
    const p = plan(['2026-10-30', '09:00', '12:00', 1.5, '', '', '', 'Budget']);
    expect(p.items[0].entry.seconds).toBe(9000); // 3 h minus the 30 minute pause
  });

  it('asks about rows that overlap or look like a saved entry', () => {
    const p = plan(['2026-10-29', '08:00', '09:00', 1, '', '', '', 'Call'], ['2026-10-30', '', '', 2, '', '', '', 'Emails']);
    expect(kinds(p)).toEqual(['review', 'review']);
    expect(p.items.map((i) => [i.notes[0], i.existing?.id])).toEqual([['overlap', 'e1'], ['similar', 'e3']]);
  });

  it('does not add a row repeated in the file, nor one already matched', () => {
    const added = ['2026-10-28', '09:00', '10:00', 1, '', '', '', 'New'];
    expect(kinds(plan(added, added))).toEqual(['new', 'repeated']);
    const saved = ['2026-10-29', '07:00:28', '11:11:19', 4.18, '', '', '', 'Event setup'];
    expect(kinds(plan(saved, saved))).toEqual(['same', 'repeated']);
  });

  it('lists saved entries the file leaves out, and ignores other profiles', () => {
    const p = plan(['2026-10-29', '07:00:28', '11:11:19', 4.18, '', '', '', 'Event setup'], ['2026-10-30', '13:00', '14:00', 1, '', '', '', 'Someone else']);
    expect(kinds(p)).toEqual(['same', 'new']);
    expect(p.notInFile.map((e) => e.id)).toEqual(['e3', 'e2']);
  });

  it('uses the hours in the file when they disagree with the times, and says so', () => {
    const [item] = plan(['2026-10-28', '09:00', '12:00', 2, '', '', '', 'Long lunch']).items;
    expect(item).toMatchObject({ kind: 'new', notes: ['hoursMismatch'] });
    expect(item.entry.seconds).toBe(7200);
  });

  it('fills custom fields by header', () => {
    const custom = { ...profile, customFields: [{ id: 'c1', name: 'Ubicación', type: 'text' as const, options: [], enabled: true }, { id: 'c2', name: 'Remote', type: 'checkbox' as const, options: [], enabled: true }] };
    const [sheet] = parseSheets([{ name: 'X', rows: [['Date', 'Hours', 'Ubicacion', 'Remote'], ['2026-10-28', 1, 'NYC', 'Yes']] }]);
    expect(planImport(sheet.rows, [], custom).items[0].entry.custom).toEqual({ c1: 'NYC', c2: true });
  });
});

describe('reading sheets', () => {
  it('reads Spanish headers below a title, skips totals and reports bad rows', () => {
    const [sheet] = parseSheets([
      { name: 'Horas', rows: [['Mis horas'], [], ['Fecha', 'Inicio', 'Fin', 'Horas', 'Descripción'], ['29/10/2026', '9:00 a. m.', '1:30 p. m.', '4,5', 'Total de gastos'], ['05/11/2026', '', '', '1h 30m', 'B'], ['sin fecha', '', '', 2, 'C'], ['06/11/2026', '22:00', '01:00', '', 'D'], ['Total', '', '', 6, '']] },
    ]);
    expect(sheet.rows).toMatchObject([
      { line: 4, date: '2026-10-29', start: '09:00:00', end: '13:30:00', hours: 4.5 },
      { line: 5, date: '2026-11-05', hours: 1.5 },
    ]);
    expect(sheet.problems.map((p) => [p.line, p.problem])).toEqual([[6, 'date'], [7, 'midnight']]);
  });

  it('prefers the timesheet over invoice lines with a date column', () => {
    const sheets = parseSheets([
      { name: 'Invoice', rows: [['Date', 'Description', 'Hours'], ['2026-10-29', 'A', 1], ['2026-10-30', 'B', 1]] },
      { name: 'Timesheet', rows: [HEAD, ['2026-10-29', '09:00', '10:00', 1]] },
    ]);
    expect(sheets.map((s) => s.name)).toEqual(['Timesheet', 'Invoice']);
    expect(parseSheets([{ name: 'Notes', rows: [['hello']] }])).toEqual([]);
  });

  it('reads dates, times and hours in the usual spellings', () => {
    expect(['10/29/26', '2026-10-29', 'Oct 29, 2026', '29 oct 2026', '29 de octubre de 2026', 46324].map((d) => parseDate(d, false))).toEqual(Array(6).fill('2026-10-29'));
    expect(parseDate('05/11/2026', true)).toBe('2026-11-05');
    expect(parseDate('2026-02-31', false)).toBeNull();
    expect(['7:00 PM', '19:00', '7pm', 19 / 24].map(parseTime)).toEqual(Array(4).fill('19:00:00'));
    expect(parseTime('12:15 am')).toBe('00:15:00');
    expect(parseTime('')).toBeUndefined();
    expect(parseTime('soon')).toBeNull();
    expect([1.5, '1.5', '1,5', '1:30', '1h 30m', '90 min', '1.5 h'].map(parseHours)).toEqual(Array(7).fill(1.5));
    expect(parseHours('abc')).toBeNull();
  });

  it('reads CSV with quotes and either separator', () => {
    expect(parseCsv('\uFEFFDate,Description\r\n2026-10-29,"Setup, ""day 1"""\r\n')).toEqual([['Date', 'Description'], ['2026-10-29', 'Setup, "day 1"'], ['']]);
    expect(parseCsv('Fecha;Horas\n29/10/2026;1,5')[1]).toEqual(['29/10/2026', '1,5']);
  });
});
