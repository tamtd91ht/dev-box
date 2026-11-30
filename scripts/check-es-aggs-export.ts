// scripts/check-es-aggs-export.ts — kiểm phần trải aggregations thành bảng + file .xlsx (xuất aggs của tab Elastic).
//
//   npx tsx scripts/check-es-aggs-export.ts

import { flattenAggs, mergeRuns } from '../lib/esAggsFlatten';
import { buildAggsXlsx } from '../lib/esAggsXlsx';

let failures = 0;
const eq = (name: string, got: unknown, want: unknown): void => {
  if (JSON.stringify(got) === JSON.stringify(want)) console.log(`✓ ${name}`);
  else { failures += 1; console.error(`✗ ${name}\n    kỳ vọng ${JSON.stringify(want)}\n    nhận về  ${JSON.stringify(got)}`); }
};

const aggs = {
  by_status: {
    doc_count_error_upper_bound: 0, sum_other_doc_count: 12,
    buckets: [
      { key: 'ok', doc_count: 100, avg_ms: { value: 12.5 }, per_day: { buckets: [
        { key: 1, key_as_string: '2026-11-01', doc_count: 60, avg_ms: { value: 10 } },
        { key: 2, key_as_string: '2026-11-02', doc_count: 40, avg_ms: { value: 15.25 } },
      ] } },
      { key: 'fail', doc_count: 7, avg_ms: { value: 99 }, per_day: { buckets: [
        { key: 1, key_as_string: '2026-11-01', doc_count: 7, avg_ms: { value: 99 } },
      ] } },
    ],
  },
  total: { value: 12345.678 },
  amount_stats: { count: 3, min: 1, max: 9, avg: 5, sum: 15 },
  pct: { values: { '50.0': 3, '95.0': 8.5 } },
  only_vn: { doc_count: 50, by_city: { buckets: [{ key: 'HN', doc_count: 30 }, { key: 'HCM', doc_count: 20 }] } },
};

const t = Object.fromEntries(flattenAggs(aggs).map((x) => [x.name, x]));
const bs = t.by_status;
eq('bucket lồng: cha trước con, tên trùng dùng đường dẫn', bs.columns.map((c) => c.header),
  ['by_status', 'by_status · doc_count', 'by_status › avg_ms', 'per_day', 'per_day · doc_count', 'by_status › per_day › avg_ms']);
eq('mỗi bucket lá một dòng', bs.rows.length, 3);
eq('key_as_string được ưu tiên', bs.rows.map((r) => r.cells['by_status › per_day#key']), ['2026-11-01', '2026-11-02', '2026-11-01']);
eq('gộp ô cột cấp 1 theo bucket cha', mergeRuns(bs.rows, 1), [[0, 1]]);
eq('cột cấp lá không gộp', mergeRuns(bs.rows, 2), []);
eq('ghi chú sum_other_doc_count', bs.notes.length, 1);
eq('metric một giá trị', t.total.rows[0].cells.total, 12345.678);
eq('stats gốc: cột không lặp tên agg', t.amount_stats.columns.map((c) => c.header), ['count', 'min', 'max', 'avg', 'sum']);
eq('percentiles gốc', t.pct.columns.map((c) => c.header), ['p50.0', 'p95.0']);
eq('agg bọc (filter): doc_count ở cấp 0, gộp suốt', mergeRuns(t.only_vn.rows, 0), [[0, 1]]);
eq('bucket rỗng → không dòng nào', flattenAggs({ e: { buckets: [] } })[0].rows.length, 0);

void (async () => {
  const blocks = Object.values(t).map((table) => ({ table, columns: table.columns.map((c) => ({ id: c.id, header: c.header })) }));
  const blob = await buildAggsXlsx({ title: 'x', target: 'idx', merge: true }, blocks);
  eq('dựng được .xlsx', blob.size > 1000, true);
  if (failures) { console.error(`\n${failures} ca hỏng`); process.exit(1); }
  console.log('\nTất cả ca đều qua.');
})();
