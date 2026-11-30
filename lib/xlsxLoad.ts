// Nạp .xlsx bằng ExcelJS, chịu được file mà ExcelJS 4.4 tự làm vỡ.
//
// Lỗi gốc: "Cannot read properties of undefined (reading 'anchors')" —
// worksheet-xform.reconcile của ExcelJS lấy `<drawing r:id>` của sheet, so tên
// file drawing bằng regex rồi tra `options.drawings[tên]` mà không kiểm tra.
// Nhiều file có ghi chú (note/comment) do Excel/WPS/Google Sheets xuất ra để
// `<drawing>` trỏ tới file ExcelJS không nạp vào bảng drawings (vmlDrawing*.vml,
// tên có `_`/`-`, đường dẫn tuyệt đối, hoặc file thiếu hẳn) → undefined.anchors.
//
// Cách xử lý: thử nạp bình thường trước (không đổi gì với file lành). Chỉ khi
// gặp đúng lỗi này mới mở zip, gỡ các `<drawing .../>` mà ExcelJS không phân giải
// được, rồi nạp lại. Ghi chú nằm ở `<legacyDrawing>` + comments*.xml nên vẫn giữ;
// chỉ mất phần drawing vốn đã không đọc được.

import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { promises as fs } from 'fs';

/** Tên drawing ExcelJS chịu nạp: xl/drawings/<chữ+số>.xml (xem exceljs/lib/xlsx/xlsx.js). */
const LOADABLE_DRAWING = /^xl\/drawings\/[a-zA-Z0-9]+\.xml$/;

function isAnchorsBug(e: unknown): boolean {
  return /reading 'anchors'|anchors.*undefined|undefined.*anchors/i.test(String((e as Error)?.message ?? e));
}

/** Ghép đường dẫn rels (tương đối với thư mục của sheet) thành tên entry trong zip. */
function resolveTarget(sheetDir: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  const parts = sheetDir.split('/').filter(Boolean);
  for (const seg of target.split('/')) {
    if (seg === '..') parts.pop();
    else if (seg && seg !== '.') parts.push(seg);
  }
  return parts.join('/');
}

/** Gỡ các <drawing r:id> mà ExcelJS không phân giải được. Trả buffer mới (hoặc null nếu không có gì để gỡ). */
async function stripBrokenDrawings(buf: Buffer): Promise<Buffer | null> {
  const zip = await JSZip.loadAsync(buf);
  const entries = new Set(Object.keys(zip.files));
  let changed = false;

  for (const name of Object.keys(zip.files)) {
    const m = name.match(/^xl\/worksheets\/([^/]+)\.xml$/);
    if (!m) continue;
    const sheetXml = await zip.file(name)!.async('string');
    if (!/<(?:\w+:)?drawing\b/.test(sheetXml)) continue;

    const relsName = `xl/worksheets/_rels/${m[1]}.xml.rels`;
    const relsXml = entries.has(relsName) ? await zip.file(relsName)!.async('string') : '';
    const targets = new Map<string, string>();
    for (const rel of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
      const id = rel[0].match(/\bId="([^"]+)"/)?.[1];
      const target = rel[0].match(/\bTarget="([^"]+)"/)?.[1];
      if (id && target) targets.set(id, resolveTarget('xl/worksheets', target));
    }

    const next = sheetXml.replace(/<(?:\w+:)?drawing\b[^>]*?(?:\/>|>[\s\S]*?<\/(?:\w+:)?drawing>)/g, (tag) => {
      const rid = tag.match(/\br:id="([^"]+)"|\b\w+:id="([^"]+)"/);
      const id = rid?.[1] ?? rid?.[2];
      const entry = id ? targets.get(id) : undefined;
      if (entry && LOADABLE_DRAWING.test(entry) && entries.has(entry)) return tag;
      changed = true;
      return '';
    });
    if (next !== sheetXml) zip.file(name, next);
  }

  if (!changed) return null;
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/** Thay cho `wb.xlsx.load(buf)` — tự gỡ drawing hỏng nếu ExcelJS vỡ vì 'anchors'. */
export async function loadXlsx(wb: ExcelJS.Workbook, buf: Buffer | ArrayBuffer | Uint8Array): Promise<ExcelJS.Workbook> {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf as ArrayBuffer);
  try {
    await wb.xlsx.load(b as unknown as ArrayBuffer);
    return wb;
  } catch (e) {
    if (!isAnchorsBug(e)) throw e;
    const fixed = await stripBrokenDrawings(b);
    if (!fixed) throw e;
    const fresh = new ExcelJS.Workbook();
    await fresh.xlsx.load(fixed as unknown as ArrayBuffer);
    // Chép kết quả sang workbook người gọi đang giữ (gọi lại trên `wb` đã nạp dở sẽ dính sheet thừa).
    wb.model = fresh.model;
    return wb;
  }
}

/** Thay cho `wb.xlsx.readFile(path)`. */
export async function readXlsxFile(wb: ExcelJS.Workbook, abs: string): Promise<ExcelJS.Workbook> {
  return loadXlsx(wb, await fs.readFile(abs));
}
