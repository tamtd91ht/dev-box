'use client';

// Hộp thoại xuất AGGREGATIONS ra .xlsx (tab Dữ liệu + tab Console).
//
// Luồng: chọn agg cần xuất → chọn cách trình bày (gộp ô theo nhóm cha / lặp lại giá trị) → bật/tắt, đổi tên cột →
// nhìn bản xem trước ngay bên dưới (đúng y như file sẽ ra, kể cả ô gộp) → Xuất. Tất cả agg đã chọn nằm chung MỘT
// sheet, mỗi agg một khối. Lựa chọn cột / tên cột / kiểu trình bày được nhớ theo index (localStorage, chỉ là tiện ích).
//
// Không chạy lại query nếu đã có aggs đầy đủ trong tay; chỉ khi bản đang hiển thị bị server cắt bớt (không parse
// được) mới gọi `loadFull` để lấy bản đầy đủ.

import { useEffect, useMemo, useState } from 'react';
import { flattenAggs, mergeRuns, type AggColumn, type AggTable } from '@/lib/esAggsFlatten';
import { buildAggsXlsx, type AggExportBlock } from '@/lib/esAggsXlsx';
import { downloadBlob, reportFilename } from '@/lib/mongoReport';
import { fmtCount } from '@/lib/es';

type Obj = Record<string, unknown>;

export interface AggsExportModalProps {
  /** index / đích — phụ đề file, khoá nhớ cấu hình. */
  target: string;
  /** aggregations đã có đầy đủ trong tay; null = bản đang hiển thị bị cắt, phải gọi loadFull. */
  aggs: Obj | null;
  /** Lấy aggs đầy đủ từ server (chạy lại query, size 0, không cắt). */
  loadFull?: () => Promise<Obj>;
  /** Chỉ chọn sẵn agg này (bấm ⬇ trên một card); bỏ trống = chọn tất cả. */
  only?: string;
  onClose: () => void;
  onDone: (rows: number, filename: string) => void;
}

interface ColPref { header?: string; off?: boolean }
interface Prefs { merge?: boolean; cols?: Record<string, Record<string, ColPref>> }

const PREF_KEY = (target: string) => `es-aggs-export:${target}`;
function loadPrefs(target: string): Prefs {
  try { return JSON.parse(localStorage.getItem(PREF_KEY(target)) ?? '{}') as Prefs; } catch { return {}; }
}
function savePrefs(target: string, p: Prefs) {
  try { localStorage.setItem(PREF_KEY(target), JSON.stringify(p)); } catch { /* không nhớ được thì thôi */ }
}

const PREVIEW_ROWS = 12;

const KIND_LABEL: Record<AggColumn['kind'], string> = { key: 'nhóm', count: 'doc_count', metric: 'chỉ số' };

function fmtCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isInteger(v) ? v.toLocaleString('en-US') : v.toLocaleString('en-US', { maximumFractionDigits: 4 });
  return String(v);
}

export default function AggsExportModal({ target, aggs: initial, loadFull, only, onClose, onDone }: AggsExportModalProps) {
  const [aggs, setAggs] = useState<Obj | null>(initial);
  const [loading, setLoading] = useState(!initial && !!loadFull);
  const [error, setError] = useState<string | null>(initial || loadFull ? null : 'Không đọc được kết quả aggregations.');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (initial || !loadFull) return;
    let alive = true;
    loadFull()
      .then((a) => { if (alive) setAggs(a); })
      .catch((e) => { if (alive) setError((e as Error).message); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
    // Chỉ lấy một lần lúc mở: chỗ gọi truyền closure mới mỗi lần render, theo deps thì mỗi lần cha vẽ lại là chạy
    // lại query.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const tables = useMemo<AggTable[]>(() => (aggs ? flattenAggs(aggs) : []), [aggs]);

  const [prefs, setPrefs] = useState<Prefs>(() => loadPrefs(target));
  const merge = prefs.merge ?? true;
  const [title, setTitle] = useState(() => (only ? `${only} — ${target}` : `Thống kê ${target}`));
  const [picked, setPicked] = useState<Set<string> | null>(null);
  // Khi bảng có rồi mới biết tên agg: chọn sẵn `only` (nếu có) hoặc tất cả.
  const sel = useMemo(
    () => picked ?? new Set(tables.filter((t) => !only || t.name === only).map((t) => t.name)),
    [picked, tables, only],
  );
  const [openCols, setOpenCols] = useState<string | null>(null);

  const updatePrefs = (fn: (p: Prefs) => Prefs) => {
    setPrefs((p) => { const n = fn(p); savePrefs(target, n); return n; });
  };
  const colPref = (agg: string, id: string): ColPref => prefs.cols?.[agg]?.[id] ?? {};
  const setColPref = (agg: string, id: string, patch: ColPref) => updatePrefs((p) => ({
    ...p,
    cols: { ...p.cols, [agg]: { ...p.cols?.[agg], [id]: { ...p.cols?.[agg]?.[id], ...patch } } },
  }));

  const blocks = useMemo<AggExportBlock[]>(() => tables
    .filter((t) => sel.has(t.name))
    .map((t) => ({
      table: t,
      columns: t.columns
        .filter((c) => !(prefs.cols?.[t.name]?.[c.id]?.off))
        .map((c) => ({ id: c.id, header: prefs.cols?.[t.name]?.[c.id]?.header?.trim() || c.header })),
    })), [tables, sel, prefs]);

  const totalRows = blocks.reduce((n, b) => n + b.table.rows.length, 0);
  const emptyBlock = blocks.find((b) => b.columns.length === 0);
  const canExport = !busy && !loading && blocks.length > 0 && !emptyBlock && !!title.trim();

  const togglePick = (name: string) => {
    const next = new Set(sel);
    if (next.has(name)) next.delete(name); else next.add(name);
    setPicked(next);
  };

  const doExport = async () => {
    setBusy(true); setError(null);
    try {
      const blob = await buildAggsXlsx({ title: title.trim(), target, merge }, blocks);
      const filename = reportFilename(title);
      downloadBlob(blob, filename);
      onDone(totalRows, filename);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={busy ? undefined : onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}
        style={{ width: 'min(900px, 96vw)', maxHeight: '92vh', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="status-line">
          <h3 style={{ margin: 0, flex: 1 }}>Σ Xuất aggregations — {target}</h3>
          <button className="ghost sm" onClick={onClose} disabled={busy}>✕</button>
        </div>

        {loading && <p className="xhint"><span className="spinner" aria-hidden /> Kết quả aggs đang hiển thị bị cắt bớt — đang lấy bản đầy đủ…</p>}

        {!loading && aggs && (
          <>
            <label className="mongo-field">
              <span>Tiêu đề (dòng đầu sheet + tên file)</span>
              <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} disabled={busy} />
            </label>

            <div className="mongo-field">
              <span>Aggregation cần xuất — tất cả nằm chung một sheet, mỗi agg một khối</span>
              <div className="xrow">
                {tables.map((t) => (
                  <label key={t.name} className="xchk aggx-pick">
                    <input type="checkbox" checked={sel.has(t.name)} disabled={busy} onChange={() => togglePick(t.name)} />
                    Σ {t.name} <span className="badge">{fmtCount(t.rows.length)} dòng</span>
                  </label>
                ))}
              </div>
            </div>

            <div className="mongo-field">
              <span>Trình bày</span>
              <div className="aggx-seg" role="radiogroup">
                <button type="button" className={merge ? 'on' : ''} role="radio" aria-checked={merge}
                  onClick={() => updatePrefs((p) => ({ ...p, merge: true }))}>
                  <strong>Gộp ô theo nhóm cha</strong><small>dễ đọc, như bảng phân cấp</small>
                </button>
                <button type="button" className={!merge ? 'on' : ''} role="radio" aria-checked={!merge}
                  onClick={() => updatePrefs((p) => ({ ...p, merge: false }))}>
                  <strong>Lặp giá trị mỗi dòng</strong><small>tiện lọc, sort, pivot</small>
                </button>
              </div>
            </div>

            {blocks.map(({ table, columns }) => {
              const isOpen = openCols === table.name;
              return (
                <div key={table.name} className="aggx-block">
                  <div className="aggx-block-head">
                    <strong>Σ {table.name}</strong>
                    <span className="badge">{columns.length}/{table.columns.length} cột · {fmtCount(table.rows.length)} dòng</span>
                    <span style={{ flex: 1 }} />
                    <button className="ghost sm" onClick={() => setOpenCols(isOpen ? null : table.name)}>
                      {isOpen ? '▾' : '▸'} Chọn &amp; đổi tên cột
                    </button>
                  </div>

                  {isOpen && (
                    <div className="aggx-cols">
                      {table.columns.map((c) => {
                        const p = colPref(table.name, c.id);
                        return (
                          <div key={c.id} className="aggx-col" style={{ paddingLeft: 6 + Math.max(0, c.level - 1) * 14 }}>
                            <input type="checkbox" checked={!p.off} disabled={busy}
                              title={p.off ? 'Đưa cột vào file' : 'Bỏ cột khỏi file'}
                              onChange={(e) => setColPref(table.name, c.id, { off: !e.target.checked })} />
                            <input className="input" value={p.header ?? c.header} disabled={busy || p.off}
                              placeholder={c.header}
                              onChange={(e) => setColPref(table.name, c.id, { header: e.target.value })} />
                            <span className={`aggx-kind ${c.kind}`}>{KIND_LABEL[c.kind]}{c.level > 0 ? ` · cấp ${c.level}` : ''}</span>
                          </div>
                        );
                      })}
                      <div className="xrow" style={{ justifyContent: 'flex-end' }}>
                        <button className="ghost sm" disabled={busy} onClick={() => updatePrefs((p) => ({ ...p, cols: { ...p.cols, [table.name]: {} } }))}>
                          ↺ Về mặc định
                        </button>
                      </div>
                    </div>
                  )}

                  <Preview table={table} columns={columns} merge={merge} />
                  {table.notes.map((n) => <p key={n} className="xhint">ⓘ {n}</p>)}
                </div>
              );
            })}

            {blocks.length === 0 && <p className="xhint">Chọn ít nhất một aggregation để xuất.</p>}
            {emptyBlock && <span className="xerr">Σ {emptyBlock.table.name}: đã bỏ hết cột — giữ lại ít nhất một cột.</span>}
          </>
        )}

        {error && <span className="xerr">{error}</span>}

        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', alignItems: 'center' }}>
          {!loading && aggs && <span className="xhint" style={{ marginRight: 'auto' }}>{blocks.length} agg · {fmtCount(totalRows)} dòng · 1 sheet</span>}
          <button className="ghost sm" onClick={onClose} disabled={busy}>Huỷ</button>
          <button className="sm" disabled={!canExport} onClick={() => void doExport()}>
            {busy ? <span className="spinner" aria-hidden /> : '⬇'} Xuất .xlsx
          </button>
        </div>
      </div>
    </div>
  );
}

/** Xem trước vài dòng đầu — gộp ô bằng rowSpan y như file Excel sẽ ra. */
function Preview({ table, columns, merge }: { table: AggTable; columns: AggExportBlock['columns']; merge: boolean }) {
  const rows = table.rows.slice(0, PREVIEW_ROWS);
  const info = columns.map((c) => table.columns.find((tc) => tc.id === c.id)!);

  // span[ci][ri]: >1 = ô đầu của vùng gộp, 0 = ô bị gộp (không vẽ), undefined = ô thường.
  const spans = useMemo(() => info.map((c) => {
    const s: number[] = [];
    if (!merge || !c) return s;
    for (const [a, b] of mergeRuns(rows, c.level)) {
      s[a] = b - a + 1;
      for (let i = a + 1; i <= b; i++) s[i] = 0;
    }
    return s;
  }), [info, rows, merge]);

  if (!columns.length) return null;
  return (
    <div className="aggx-preview">
      <table className="es-table aggx-table">
        <thead>
          <tr>{columns.map((c) => <th key={c.id}>{c.header}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r, ri) => (
            <tr key={ri}>
              {columns.map((c, ci) => {
                const span = spans[ci][ri];
                if (span === 0) return null;
                const v = r.cells[c.id];
                return (
                  <td key={c.id} rowSpan={span && span > 1 ? span : undefined}
                    className={span && span > 1 ? 'merged' : undefined}
                    style={{ textAlign: typeof v === 'number' ? 'right' : 'left' }}>
                    {fmtCell(v)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {table.rows.length > PREVIEW_ROWS && (
        <p className="xhint" style={{ padding: '4px 8px' }}>Xem trước {PREVIEW_ROWS}/{fmtCount(table.rows.length)} dòng — file sẽ có đủ.</p>
      )}
      {table.rows.length === 0 && <p className="xhint" style={{ padding: '4px 8px' }}>Không có bucket nào.</p>}
    </div>
  );
}
