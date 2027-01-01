import ExcelJS from 'exceljs';
import type { CellValue, SheetData } from './sheet';
import { parseCsv } from './sheet';

/* Opens an .xlsx or .csv file and returns its cells as plain values. Loaded only when a file is chosen. */

function plain(value: ExcelJS.CellValue): CellValue {
  if (value === null || value === undefined || typeof value !== 'object' || value instanceof Date) return value as CellValue;
  if ('richText' in value) return value.richText.map((part) => part.text).join('');
  if ('text' in value) return plain(value.text as ExcelJS.CellValue);
  // Formulas: the saved result. Some tools write formulas without one, which reads as empty.
  if ('result' in value) return plain(value.result as ExcelJS.CellValue);
  return null;
}

export async function readWorkbook(buffer: ArrayBuffer): Promise<SheetData[]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  return wb.worksheets.map((ws) => {
    const rows: CellValue[][] = [];
    ws.eachRow((row, n) => {
      const cells: CellValue[] = [];
      row.eachCell((cell, c) => {
        // Merged cells repeat the first one's value: only the first counts.
        cells[c - 1] = cell.isMerged && cell.master !== cell ? null : plain(cell.value);
      });
      rows[n - 1] = cells;
    });
    return { name: ws.name, rows: Array.from(rows, (r) => r ?? []) };
  });
}

export async function readFile(file: File): Promise<SheetData[]> {
  if (/\.csv$/i.test(file.name)) return [{ name: file.name, rows: parseCsv(await file.text()) }];
  return readWorkbook(await file.arrayBuffer());
}
