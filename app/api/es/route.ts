// /api/es — single dispatch route for all Elasticsearch operations (READ-ONLY).
//
//   POST { action, ... }  where action is one of:
//     'test'    { host, port, tls? }            → { ok, result: EsTestResult }   (no saved connection)
//     'ping'    { connectionId }                → { ok, result: { latencyMs } }
//     'health'  { connectionId }                → { ok, result: EsHealthResult }
//     'indices' { connectionId }                → { ok, result: EsIndexInfo[] }
//     'nodes'   { connectionId }                → { ok, result: EsNodeInfo[] }   (heap/disk/cpu/load)
//     'mapping' { connectionId, index }         → { ok, result: { json, truncated } }
//     'search'  { connectionId, index, body? | (query?, aggs?, source?, sort?, size?), from? } → { ok, result: EsSearchResult }
//               (body = nguyên body _search kiểu Dev Tools — ưu tiên nếu có)
//     'scroll'  { connectionId, index, mode: 'start'|'next'|'clear', … } → { ok, result: EsScrollPage }
//               (đường phân trang của XUẤT BÁO CÁO — xem scrollStart ở esClient)
//     'count'   { connectionId, index, query? | body? } → { ok, result: { count, tookMs } }
//     'console' { connectionId, method, path, body? } → { ok, result: EsConsoleResult }
//     'diagnose' { connectionId, hotThreads? }  → { ok, result: EsDiagnosis }   (toàn GET đọc thống kê; heap/shard/CPU/đĩa/truy vấn chậm —
//               lib/esDiagnose; hot_threads chỉ khi hotThreads=true)
//     'longRunning' { connectionId, minSec } → { ok, result: LongRunningResult }  (task / pending task ≥ minSec giây, ≥ 1; chỉ GET — lib/esLongRunning)
//
// There is NO write action — the tool cannot index/delete/change settings.
// 'console' passes a raw REST call through, but only after esClient vets it
// (GET/HEAD/POST only, deny-list of state-changing endpoints, POST restricted
// to read endpoints) — so the read-only guarantee still holds.
// Every search is server-bounded (size ≤200, result window, 15s timeout,
// scripting keys rejected). Gated by ES_TOOL_ENABLED (403 when off).

import { NextResponse, type NextRequest } from 'next/server';
import { diagnoseEs } from '@/lib/esDiagnose';
import { esLongRunning } from '@/lib/esLongRunning';
import {
  ES_ENABLED,
  testConnection,
  clusterHealth,
  listIndices,
  listNodes,
  getMapping,
  search,
  scrollStart,
  scrollNext,
  scrollClear,
  count,
  consoleRequest,
} from '@/lib/esClient';
import { getConnection, buildUnsavedConnection } from '@/lib/esConnections';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  if (!ES_ENABLED) {
    return NextResponse.json(
      { ok: false, error: 'Elasticsearch tool is disabled. Set ES_TOOL_ENABLED=true (local dev only).' },
      { status: 403 },
    );
  }

  const body = await req.json().catch(() => null);
  const action = body?.action as string | undefined;
  if (!action) {
    return NextResponse.json({ ok: false, error: 'Missing action' }, { status: 400 });
  }

  if (action === 'test') {
    try {
      const conn = buildUnsavedConnection(body ?? {});
      const result = await testConnection(conn);
      return NextResponse.json({ ok: true, result });
    } catch (err) {
      return NextResponse.json(
        { ok: false, error: (err as Error).message || 'Connection test failed', detail: String(err) },
        { status: 502 },
      );
    }
  }

  const connectionId = body?.connectionId as string | undefined;
  if (!connectionId) {
    return NextResponse.json({ ok: false, error: 'Missing connectionId' }, { status: 400 });
  }
  const conn = await getConnection(connectionId);
  if (!conn) {
    return NextResponse.json({ ok: false, error: `Unknown connection: ${connectionId}` }, { status: 404 });
  }

  try {
    let result: unknown;
    switch (action) {
      case 'ping': {
        const r = await testConnection(conn);
        result = { latencyMs: r.latencyMs };
        break;
      }
      case 'health':
        result = await clusterHealth(conn);
        break;
      case 'indices':
        result = await listIndices(conn);
        break;
      case 'nodes':
        result = await listNodes(conn);
        break;
      case 'longRunning': // task chạy / pending task chờ master ≥ N giây — _tasks + _cluster/pending_tasks, chỉ GET
        result = await esLongRunning(conn, body.minSec);
        break;
      case 'diagnose': // vì sao cụm có vấn đề (Monitor → Phân tích) — chỉ GET
        result = await diagnoseEs(conn, { hotThreads: body.hotThreads === true });
        break;
      case 'mapping':
        result = await getMapping(conn, String(body.index ?? ''));
        break;
      case 'search':
        result = await search(conn, String(body.index ?? ''), {
          body: body.body,
          query: body.query,
          aggs: body.aggs,
          source: body.source,
          sort: body.sort,
          size: body.size,
          from: body.from,
          searchAfter: body.searchAfter,
          aggsFull: body.aggsFull,
        });
        break;
      case 'scroll': {
        // Ba nhịp của một vòng xuất: mở scroll (start) → lấy tiếp (next) →
        // đóng (clear). Con trỏ do client giữ, server không nhớ phiên nào cả.
        const mode = String(body.mode ?? 'start');
        if (mode === 'next') result = await scrollNext(conn, body.scrollId);
        else if (mode === 'clear') { await scrollClear(conn, body.scrollId); result = { ok: true }; }
        else {
          result = await scrollStart(conn, String(body.index ?? ''), {
            body: body.body,
            query: body.query,
            sort: body.sort,
            source: body.source,
            size: body.size,
          });
        }
        break;
      }
      case 'count':
        result = await count(conn, String(body.index ?? ''), { query: body.query, body: body.body });
        break;
      case 'console':
        // Lệnh REST thô từ tab Console — ghi được. Lệnh xoá/đổi trạng thái đòi
        // `confirmed: true`; consoleRequest tự từ chối nếu thiếu (xem esClient).
        result = await consoleRequest(conn, {
          method: body.method,
          path: body.path,
          body: body.body,
          confirmed: body.confirmed,
        });
        break;
      default:
        return NextResponse.json({ ok: false, error: `Unknown action: ${action}` }, { status: 400 });
    }
    return NextResponse.json({ ok: true, result });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: (err as Error).message || 'Elasticsearch operation failed', detail: String(err) },
      { status: 502 },
    );
  }
}
