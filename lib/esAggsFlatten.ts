// Trải `aggregations` của Elasticsearch thành BẢNG để xuất Excel (dùng chung tab Dữ liệu + tab Console).
//
// Mỗi agg cấp ngoài cùng → một bảng (một khối trong sheet). Bucket lồng nhau trải thành dòng, mỗi cấp bucket là
// một "level" có cột key + doc_count + các metric của chính bucket đó; agg con dạng bucket sinh cấp sâu hơn:
//
//   terms(status) › date_histogram(day) › avg(amount)
//   → status | status·doc_count | day | day·doc_count | amount
//
// Mỗi dòng mang `groups[level]` = id của bucket cha ở cấp đó (id duy nhất toàn bảng). Hai dòng liền nhau có cùng
// groups[L] là con của CÙNG một bucket cấp L → ô của các cột cấp L gộp (merge) được. Cấp 0 là gốc của agg (agg bọc
// filter/nested/global và metric đứng ngay dưới nó).
//
// Các dạng xử lý:
//   · bucket agg (buckets là mảng, hoặc object có tên kiểu filters/range keyed) → cấp mới
//   · metric một giá trị (`value`)                 → một cột
//   · percentiles (`values` object)                 → mỗi phân vị một cột
//   · stats/extended_stats (toàn scalar)            → mỗi chỉ số một cột `name.min`…
//   · agg bọc một bucket (filter/nested/global…)   → cột doc_count + trải tiếp agg con ở CÙNG cấp
//   · top_hits / thứ không nhận ra                  → JSON gọn trong một ô (không đánh rơi dữ liệu)

export type AggColKind = 'key' | 'count' | 'metric';

export interface AggColumn {
  /** Khoá duy nhất trong bảng (đường dẫn agg). */
  id: string;
  /** Tên cột mặc định. */
  header: string;
  kind: AggColKind;
  /** Cấp của giá trị này — quyết định gộp ô theo bucket cha nào. */
  level: number;
}

export interface AggRow {
  cells: Record<string, unknown>;
  /** groups[L] = id bucket cấp L chứa dòng này; undefined = dòng không thuộc cấp đó (nhánh nông hơn). */
  groups: (number | undefined)[];
}

export interface AggTable {
  /** Tên agg cấp ngoài cùng. */
  name: string;
  columns: AggColumn[];
  rows: AggRow[];
  /** Số cấp (kể cả cấp 0). */
  levels: number;
  /** Ghi chú cần biết khi đọc số (vd. sum_other_doc_count của terms). */
  notes: string[];
}

type Obj = Record<string, unknown>;

/** Key "hạ tầng" của một bucket — không phải agg con. */
const META_KEYS = new Set([
  'key', 'key_as_string', 'doc_count', 'doc_count_error_upper_bound', 'sum_other_doc_count',
  'from', 'from_as_string', 'to', 'to_as_string', 'meta', 'bg_count', 'score',
]);

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

function toBuckets(node: Obj): Obj[] | null {
  const b = node.buckets;
  if (Array.isArray(b)) return b.filter(isObj);
  if (isObj(b)) return Object.entries(b).map(([key, v]) => ({ key, ...(isObj(v) ? v : {}) }));
  return null;
}

/** Giá trị key của bucket: chuỗi đã định dạng (ngày…) nếu có, không thì key gốc (giữ số là số). */
function bucketKey(b: Obj): unknown {
  if (typeof b.key_as_string === 'string') return b.key_as_string;
  if (b.key !== undefined) return b.key;
  const from = b.from_as_string ?? b.from;
  const to = b.to_as_string ?? b.to;
  return `${from ?? '*'} → ${to ?? '*'}`; // range không keyed
}

function metricValue(node: Obj): unknown {
  // value_as_string chỉ có khi field là ngày hoặc agg có `format` — lúc đó chuỗi mới là thứ người đọc muốn.
  if (typeof node.value_as_string === 'string') return node.value_as_string;
  return node.value ?? null;
}

const compactJson = (v: unknown): string => {
  const s = JSON.stringify(v);
  return s.length > 30_000 ? `${s.slice(0, 30_000)}…` : s; // trần ô Excel ~32k ký tự
};

export function flattenAggs(aggs: Obj): AggTable[] {
  return Object.entries(aggs).filter(([, v]) => isObj(v)).map(([name, node]) => flattenOne(name, node as Obj));
}

function flattenOne(name: string, node: Obj): AggTable {
  const cols = new Map<string, AggColumn>();
  const notes: string[] = [];
  let gid = 0;
  let maxLevel = 0;

  const addCol = (id: string, header: string, kind: AggColKind, level: number) => {
    if (!cols.has(id)) cols.set(id, { id, header, kind, level });
    if (level > maxLevel) maxLevel = level;
  };

  interface Part { local: Obj; branches: AggRow[][] }

  /** Đưa một agg con `k` (của container ở cấp `level`) vào phần `part`. */
  function handleAgg(k: string, v: Obj, level: number, idPrefix: string, labelPrefix: string, part: Part) {
    const id = idPrefix + k;
    const label = labelPrefix + k;
    // Chỉ số con của chính agg cấp ngoài cùng (stats/percentiles đứng một mình): tên khối đã là `Σ name` rồi, cột
    // chỉ cần `count`/`p50.0` — khỏi lặp `amount_stats.count`.
    const isRoot = level === 0 && idPrefix === '' && labelPrefix === '';
    const subLabel = (sub: string) => (isRoot ? sub : `${label}.${sub}`);

    const buckets = toBuckets(v);
    if (buckets) {
      part.branches.push(bucketRows(v, buckets, level + 1, id, label));
      return;
    }
    if ('value' in v) {
      addCol(id, label, 'metric', level);
      part.local[id] = metricValue(v);
      return;
    }
    if (isObj(v.values)) { // percentiles / percentile_ranks
      for (const [p, val] of Object.entries(v.values)) {
        if (p.endsWith('_as_string')) continue;
        const pid = `${id}.${p}`;
        addCol(pid, isRoot ? `p${p}` : `${label} p${p}`, 'metric', level);
        part.local[pid] = v.values[`${p}_as_string`] ?? val;
      }
      return;
    }
    if (isObj(v.hits)) { // top_hits
      addCol(id, label, 'metric', level);
      const hits = Array.isArray(v.hits.hits) ? v.hits.hits : [];
      part.local[id] = compactJson(hits.map((h) => (isObj(h) ? (h._source ?? h) : h)));
      return;
    }

    const isWrapper = typeof v.doc_count === 'number';
    const entries = Object.entries(v).filter(([sk]) => sk !== 'meta');
    if (isWrapper) {
      // filter/nested/global/reverse_nested/sampler: một bucket duy nhất → không sinh cấp mới.
      addCol(`${id}#count`, `${label} · doc_count`, 'count', level);
      part.local[`${id}#count`] = v.doc_count;
      const inner = expandChildren(v, level, `${id} › `, `${label} › `);
      Object.assign(part.local, inner.local);
      part.branches.push(...inner.branches);
      return;
    }

    let any = false;
    for (const [sk, sv] of entries) {
      if (sk.endsWith('_as_string')) continue; // đã lấy ở dưới, cạnh giá trị số
      if (isObj(sv)) { handleAgg(sk, sv, level, `${id}.`, isRoot ? '' : `${label}.`, part); any = true; continue; }
      const sid = `${id}.${sk}`;
      addCol(sid, subLabel(sk), 'metric', level);
      const str = v[`${sk}_as_string`];
      part.local[sid] = typeof str === 'string' ? str : (Array.isArray(sv) ? compactJson(sv) : sv);
      any = true;
    }
    if (!any) {
      addCol(id, label, 'metric', level);
      part.local[id] = compactJson(v);
    }
  }

  /** Trải các agg con của một container (gốc hoặc một bucket) ở cấp `level`. */
  function expandChildren(obj: Obj, level: number, idPrefix: string, labelPrefix: string): Part {
    const part: Part = { local: {}, branches: [] };
    for (const [k, v] of Object.entries(obj)) {
      if (META_KEYS.has(k) || !isObj(v)) continue;
      handleAgg(k, v, level, idPrefix, labelPrefix, part);
    }
    return part;
  }

  /** Ghép phần local (giá trị cấp này) với các nhánh con thành dòng; đánh dấu groups[level] = g. */
  function partRows(part: Part, level: number, g: number): AggRow[] {
    const nonEmpty = part.branches.filter((b) => b.length > 0);
    // Agg bucket không có bucket nào và cấp này cũng chẳng có giá trị riêng → không có dòng (thay vì một dòng trống).
    // Bucket cha thì luôn có key ở `local` nên vẫn giữ dòng của nó dù agg con rỗng.
    if (!nonEmpty.length && part.branches.length && !Object.keys(part.local).length) return [];
    const base: AggRow[] = nonEmpty.length
      ? nonEmpty.flat()
      : [{ cells: {}, groups: [] }];
    return base.map((r) => {
      const groups = r.groups.slice();
      groups[level] = g;
      return { cells: { ...part.local, ...r.cells }, groups };
    });
  }

  function bucketRows(node: Obj, buckets: Obj[], level: number, id: string, label: string): AggRow[] {
    addCol(`${id}#key`, label, 'key', level);
    const hasCount = buckets.some((b) => typeof b.doc_count === 'number');
    if (hasCount) addCol(`${id}#count`, `${label} · doc_count`, 'count', level);
    const other = node.sum_other_doc_count;
    if (typeof other === 'number' && other > 0) {
      notes.push(`${label}: còn ${other.toLocaleString('en-US')} document thuộc các nhóm ngoài top (sum_other_doc_count)`);
    }
    const out: AggRow[] = [];
    for (const b of buckets) {
      const g = ++gid;
      const part = expandChildren(b, level, `${id} › `, '');
      part.local = { [`${id}#key`]: bucketKey(b), ...(hasCount ? { [`${id}#count`]: b.doc_count ?? null } : {}), ...part.local };
      out.push(...partRows(part, level, g));
    }
    return out;
  }

  const rootPart: Part = { local: {}, branches: [] };
  handleAgg(name, node, 0, '', '', rootPart);
  const rows = partRows(rootPart, 0, ++gid);

  // Cột theo cấp (cha trước con), trong cùng cấp: key → doc_count → metric — thứ tự đọc tự nhiên, và là điều kiện
  // để ô gộp của cột cha nằm bên trái cột con.
  const order: Record<AggColKind, number> = { key: 0, count: 1, metric: 2 };
  const columns = [...cols.values()]
    .map((c, i) => ({ c, i }))
    .sort((a, b) => a.c.level - b.c.level || order[a.c.kind] - order[b.c.kind] || a.i - b.i)
    .map(({ c }) => c);

  // Trùng tên cột (cùng một metric `avg_ms` ở cấp cha và cấp con) → dùng đường dẫn đầy đủ cho các cột trùng.
  const seen = new Map<string, number>();
  for (const c of columns) seen.set(c.header, (seen.get(c.header) ?? 0) + 1);
  for (const c of columns) {
    if ((seen.get(c.header) ?? 0) > 1) c.header = c.id.replace(/#key$/, '').replace(/#count$/, ' · doc_count');
  }

  return { name, columns, rows, levels: maxLevel + 1, notes };
}

/**
 * Các đoạn gộp ô của một cột: [dòng đầu, dòng cuối] (chỉ số trong `rows`, cả hai đầu) với các đoạn dài ≥ 2.
 * Cột cấp L gộp các dòng liền nhau cùng groups[L].
 */
export function mergeRuns(rows: AggRow[], level: number): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  let start = 0;
  for (let i = 1; i <= rows.length; i++) {
    const same = i < rows.length
      && rows[i].groups[level] !== undefined
      && rows[i].groups[level] === rows[start].groups[level];
    if (same) continue;
    if (i - 1 > start) runs.push([start, i - 1]);
    start = i;
  }
  return runs;
}

/** Lấy `aggregations` từ response _search đầy đủ (tab Console); null nếu không có. */
export function aggsOfResponse(json: string): Obj | null {
  try {
    const v: unknown = JSON.parse(json);
    return isObj(v) && isObj(v.aggregations) && Object.keys(v.aggregations).length ? v.aggregations : null;
  } catch {
    return null;
  }
}
