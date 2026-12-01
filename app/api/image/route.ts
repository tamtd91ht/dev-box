// /api/image — tab Ảnh (lib/imageServer.ts + lib/imageEngine.ts).
//
// Ảnh (renderer đặt thẳng vào <img src>):
//   GET ?doc=<id>&v=<n>                     → phiên bản nguyên bản (PNG)
//   GET ?doc=<id>&v=<n>&max=1600[&op=<json>] → bản xem trước (thu nhỏ, áp chỉnh màu `op`)
//   GET ?doc=<id>&v=<n>&max=1024&grid=1     → bản có kẻ lưới toạ độ 0.1 (gửi trợ lý)
//   GET ?job=<id>&preview=<n>               → ảnh xem trước của job đang chạy
//   GET ?job=<id>&mask=1                    → mask do công cụ "chọn vật thể" trả về
//
// Tài liệu:
//   POST multipart { file }                 → { ok, result: DocView }   (dán / kéo từ trình duyệt)
//   POST { action:'doc.open', path }        → { ok, result: DocView }   (file trên đĩa)
//   POST { action:'doc.get', doc }          → { ok, result: DocView }
//   POST { action:'doc.save', doc, v, path?, overwrite? } → { ok, result: { path, bytes } }
//        file đích đã có mà chưa overwrite:true → { ok:false, exists:true, path }
//   POST { action:'basic', doc, v, op }     → { ok, result: VersionView }   (sharp, không cần engine)
//
// Công cụ AI — job + poll (chạy lâu hơn hạn của cầu apiFetch):
//   POST { action:'run', doc, v, tool, mask?, prompt?, options? } → { ok, result: { id } }
//   POST { action:'auto', doc, v, steps, ref? } → { ok, result: { id } }   (ref = { doc, v } ảnh kèm)   ("Làm giúp": chuỗi bước
//        trợ lý lập — server tự tìm vùng rồi chạy lần lượt; poll như job thường)
//   POST { action:'run.poll', id }          → { ok, result: JobView }
//   POST { action:'run.cancel', id }        → { ok }
//
// Engine:
//   POST { action:'status' }                → { ok, result: EngineView }
//   POST { action:'engine.install' | 'engine.start' | 'engine.stop' } → { ok, result: EngineView }
//   POST { action:'pack.download' | 'pack.cancel', id } → { ok, result: EngineView }

import { NextResponse, type NextRequest } from 'next/server';
import { engineView, ensureRunning, installStart, packCancel, packDownload, stopEngine } from '@/lib/imageEngine';
import {
  basicApply, docGet, docOpen, docSave, docUpload, runAutoStart, runCancel, runMask, runPoll, runPreview, runStart, versionImage,
} from '@/lib/imageServer';

export const runtime = 'nodejs';

const image = (data: Buffer, type: string, cache: string) => new Response(new Uint8Array(data), {
  headers: { 'content-type': type, 'content-length': String(data.length), 'cache-control': cache, 'x-content-type-options': 'nosniff' },
});

export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  try {
    const job = q.get('job');
    if (job) {
      if (q.get('mask')) return image(await runMask(job), 'image/png', 'no-store');
      const p = runPreview(job);
      return p ? image(p.data, p.type, 'no-store') : new Response(null, { status: 204 });
    }
    const max = q.get('max');
    const op = q.get('op');
    const img = await versionImage(q.get('doc'), q.get('v'), { max: max ? Number(max) : undefined, op, grid: q.get('grid') === '1' });
    // Phiên bản không bao giờ bị ghi đè (mỗi thao tác một số v mới) → cache mạnh.
    return image(img.data, img.type, 'private, max-age=31536000, immutable');
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 400 });
  }
}

export async function POST(req: NextRequest) {
  try {
    if ((req.headers.get('content-type') ?? '').startsWith('multipart/form-data')) {
      const f = (await req.formData()).get('file');
      if (!f || typeof f === 'string') throw new Error('Thiếu file.');
      return NextResponse.json({ ok: true, result: await docUpload(Buffer.from(await f.arrayBuffer()), f.name) });
    }
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    const action = String(body?.action ?? '');
    switch (action) {
      case 'status':
        return NextResponse.json({ ok: true, result: engineView() });
      case 'engine.install':
        installStart();
        return NextResponse.json({ ok: true, result: engineView() });
      case 'engine.start':
        // Không chờ: khởi động mất nửa phút, renderer theo dõi qua 'status'.
        void ensureRunning().catch(() => {});
        return NextResponse.json({ ok: true, result: engineView() });
      case 'engine.stop':
        await stopEngine();
        return NextResponse.json({ ok: true, result: engineView() });
      case 'pack.download':
        packDownload(body?.id);
        return NextResponse.json({ ok: true, result: engineView() });
      case 'pack.cancel':
        packCancel(body?.id);
        return NextResponse.json({ ok: true, result: engineView() });
      case 'doc.open':
        return NextResponse.json({ ok: true, result: await docOpen(body?.path) });
      case 'doc.get':
        return NextResponse.json({ ok: true, result: await docGet(body?.doc) });
      case 'doc.save':
        try {
          return NextResponse.json({ ok: true, result: await docSave(body?.doc, body?.v, body?.path, body?.overwrite) });
        } catch (e) {
          const m = (e as Error).message;
          if (m.startsWith('EXISTS:')) return NextResponse.json({ ok: false, exists: true, path: m.slice(7), error: 'File đã tồn tại.' });
          throw e;
        }
      case 'basic':
        return NextResponse.json({ ok: true, result: await basicApply(body?.doc, body?.v, body?.op) });
      case 'run':
        return NextResponse.json({ ok: true, result: await runStart(body ?? {}) });
      case 'auto':
        return NextResponse.json({ ok: true, result: await runAutoStart(body ?? {}) });
      case 'run.poll':
        return NextResponse.json({ ok: true, result: runPoll(body?.id) });
      case 'run.cancel':
        runCancel(body?.id);
        return NextResponse.json({ ok: true });
      default:
        return NextResponse.json({ ok: false, error: `action không hỗ trợ: "${action}"` }, { status: 400 });
    }
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 400 });
  }
}
