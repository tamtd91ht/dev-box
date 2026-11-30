// Dựng file .xlsx cho aggregations: MỘT sheet, mỗi agg cấp ngoài cùng là một khối (tiêu đề khối · hàng tiêu đề cột ·
// dữ liệu), các khối cách nhau một dòng trống. Bật "gộp ô" thì ô của cột cấp cha được merge theo bucket cha — đọc
// như một bảng phân cấp; tắt thì lặp lại giá trị trên từng dòng — tiện lọc / pivot.
// Kiểu dáng (màu, font, khổ in) theo buildReportXlsx của lib/mongoReport để các file xuất trông như một bộ.

import { mergeRuns, type AggTable } from './esAggsFlatten';

export interface AggExportBlock {
  table: AggTable;
  /** Cột được chọn, theo thứ tự hiển thị, kèm tên cột đã sửa. */
  columns: Array<{ id: string; header: string }>;
}

export interface AggXlsxMeta {
  title: string;
  /** index / đích — dòng phụ đề. */
  target: string;
  merge: boolean;
}

const C_TITLE_FONT = 'FF1F3A4D';
const C_SUB_FONT = 'FF6B7A86';
const C_HEADER_FILL = 'FF1F6F8B';
const C_HEADER_FONT = 'FFFFFFFF';
const C_BLOCK_FONT = 'FF1F6F8B';
const C_BAND_FILL = 'FFF3F7F9';
const C_BORDER = 'FFD5DEE2';
const C_NOTE_FONT = 'FF8A6D3B';

const NUMFMT_INT = '#,##0';
const NUMFMT_DEC = '#,##0.00##';

/** Tổng số dòng dữ liệu sẽ ghi (hiện ở hộp thoại). */
export function aggRowCount(blocks: AggExportBlock[]): number {
  return blocks.reduce((n, b) => n + b.table.rows.length, 0);
}

export async function buildAggsXlsx(meta: AggXlsxMeta, blocks: AggExportBlock[]): Promise<Blob> {
  const ExcelJS = (await import('exceljs')).default ?? (await import('exceljs'));
  const wb = new ExcelJS.Workbook();
  wb.creator = 'OMI DevBox';
  wb.created = new Date();
  const single = blocks.length === 1;
  // Đông cứng hàng tiêu đề chỉ có nghĩa khi sheet có đúng một khối (hàng tiêu đề nằm ở dòng 4).
  const ws = wb.addWorksheet('Aggregations', single ? { views: [{ state: 'frozen', ySplit: 4 }] } : undefined);

  const nCols = Math.max(1, ...blocks.map((b) => b.columns.length));
  const border = {
    top: { style: 'thin' as const, color: { argb: C_BORDER } },
    left: { style: 'thin' as const, color: { argb: C_BORDER } },
    bottom: { style: 'thin' as const, color: { argb: C_BORDER } },
    right: { style: 'thin' as const, color: { argb: C_BORDER } },
  };
  const widths: number[] = Array.from({ length: nCols }, () => 10);
  const track = (i: number, len: number) => { widths[i] = Math.min(50, Math.max(widths[i], len + 2)); };

  // Dòng 1 — tiêu đề, dòng 2 — phụ đề.
  ws.mergeCells(1, 1, 1, nCols);
  const titleCell = ws.getCell(1, 1);
  titleCell.value = meta.title;
  titleCell.font = { name: 'Calibri', size: 16, bold: true, color: { argb: C_TITLE_FONT } };
  ws.getRow(1).height = 26;

  ws.mergeCells(2, 1, 2, nCols);
  const now = new Date();
  const two = (x: number) => String(x).padStart(2, '0');
  const stamp = `${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())} ${two(now.getDate())}/${two(now.getMonth() + 1)}/${now.getFullYear()}`;
  const sub = ws.getCell(2, 1);
  sub.value = `${meta.target}   ·   ${blocks.length} aggregation   ·   ${aggRowCount(blocks)} dòng   ·   xuất lúc ${stamp}`;
  sub.font = { name: 'Calibri', size: 10, italic: true, color: { argb: C_SUB_FONT } };

  let r = 3;
  let firstHeaderRow = 0;
  let lastDataRow = 0;
  for (const block of blocks) {
    const { table, columns } = block;
    const width = Math.max(columns.length, 1);
    const colInfo = columns.map((c) => table.columns.find((tc) => tc.id === c.id)!);

    // Tiêu đề khối — chỉ khi có nhiều khối (một khối thì tiêu đề sheet đã đủ).
    if (!single) {
      r += 1; // dòng trống ngăn khối
      ws.mergeCells(r, 1, r, width);
      const bc = ws.getCell(r, 1);
      bc.value = `Σ ${table.name}`;
      bc.font = { name: 'Calibri', size: 12, bold: true, color: { argb: C_BLOCK_FONT } };
      ws.getRow(r).height = 20;
      r += 1;
    } else {
      r += 1;
    }

    // Hàng tiêu đề cột.
    const header = ws.getRow(r);
    columns.forEach((c, i) => {
      const cell = header.getCell(i + 1);
      cell.value = c.header;
      cell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: C_HEADER_FONT } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C_HEADER_FILL } };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      cell.border = border;
      track(i, c.header.length + 2);
    });
    header.height = 20;
    if (!firstHeaderRow) firstHeaderRow = r;
    r += 1;

    // Dải màu xen kẽ theo bucket CẤP 1 (không theo từng dòng) — khớp với vùng gộp ô.
    const top = table.levels > 1 ? 1 : 0;
    let band = 0;
    const startRow = r;
    table.rows.forEach((row, ri) => {
      if (ri > 0 && row.groups[top] !== table.rows[ri - 1].groups[top]) band ^= 1;
      const xr = ws.getRow(r + ri);
      columns.forEach((c, i) => {
        const cell = xr.getCell(i + 1);
        const v = row.cells[c.id];
        if (typeof v === 'number') {
          cell.value = v;
          cell.numFmt = Number.isInteger(v) ? NUMFMT_INT : NUMFMT_DEC;
          cell.alignment = { vertical: 'middle', horizontal: 'right' };
        } else if (typeof v === 'boolean') {
          cell.value = v ? 'true' : 'false';
          cell.alignment = { vertical: 'middle', horizontal: 'center' };
        } else {
          cell.value = v === null || v === undefined ? '' : String(v);
          cell.alignment = { vertical: 'middle', horizontal: 'left' };
        }
        cell.font = { name: 'Calibri', size: 10.5 };
        cell.border = border;
        if (band) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C_BAND_FILL } };
        track(i, typeof v === 'number' ? v.toLocaleString('en-US').length : String(v ?? '').length);
      });
    });

    if (meta.merge) {
      colInfo.forEach((c, i) => {
        if (!c) return;
        // Cột ở cấp sâu nhất mỗi dòng là một bucket riêng — mergeRuns tự không trả đoạn nào.
        for (const [a, b] of mergeRuns(table.rows, c.level)) {
          ws.mergeCells(startRow + a, i + 1, startRow + b, i + 1);
          const cell = ws.getCell(startRow + a, i + 1);
          cell.alignment = { ...(cell.alignment ?? {}), vertical: 'top' };
        }
      });
    }

    r += table.rows.length;
    if (table.rows.length) lastDataRow = r - 1;
    if (!table.rows.length) {
      ws.getCell(r, 1).value = '(không có bucket nào)';
      ws.getCell(r, 1).font = { name: 'Calibri', size: 10, italic: true, color: { argb: C_SUB_FONT } };
      r += 1;
    }
    for (const note of table.notes) {
      ws.mergeCells(r, 1, r, width);
      const nc = ws.getCell(r, 1);
      nc.value = `ⓘ ${note}`;
      nc.font = { name: 'Calibri', size: 10, italic: true, color: { argb: C_NOTE_FONT } };
      r += 1;
    }
  }

  widths.forEach((w, i) => { ws.getColumn(i + 1).width = Math.round(w * 10) / 10; });
  ws.pageSetup = {
    paperSize: 9,
    orientation: nCols > 6 ? 'landscape' : 'portrait',
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
  };
  // Lọc (auto-filter) chỉ một vùng / sheet và không chạy qua ô đã gộp → chỉ bật khi một khối, không gộp.
  if (single && !meta.merge && firstHeaderRow && lastDataRow) {
    ws.autoFilter = { from: { row: firstHeaderRow, column: 1 }, to: { row: lastDataRow, column: blocks[0].columns.length } };
  }

  const buf = await wb.xlsx.writeBuffer();
  return new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}
