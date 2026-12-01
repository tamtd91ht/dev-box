// Tab Ảnh — gọi /api/image từ renderer.

import { apiFetch } from './apiFetch';
import type { AutoStep, BasicOp, DocView, EngineView, JobView, RunOptions, ToolId, VersionView } from './image';

interface Envelope<T> { ok?: boolean; result?: T; error?: string; exists?: boolean; path?: string }

async function post<T>(body: Record<string, unknown>, timeoutMs = 60_000): Promise<T> {
  const r = await apiFetch('/api/image', { method: 'POST', body: JSON.stringify(body), timeoutMs });
  const j = (await r.json().catch(() => ({}))) as Envelope<T>;
  if (!j.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j.result as T;
}

export const imageApi = {
  status: () => post<EngineView>({ action: 'status' }, 15_000),
  engine: (what: 'install' | 'start' | 'stop') => post<EngineView>({ action: `engine.${what}` }),
  pack: (what: 'download' | 'cancel', id: string) => post<EngineView>({ action: `pack.${what}`, id }),
  open: (path: string) => post<DocView>({ action: 'doc.open', path }, 120_000),
  basic: (doc: string, v: number, op: BasicOp) => post<VersionView>({ action: 'basic', doc, v, op }, 120_000),
  run: (doc: string, v: number, tool: ToolId, extra: { mask?: string; prompt?: string; options?: RunOptions }) =>
    post<{ id: string }>({ action: 'run', doc, v, tool, ...extra }, 120_000),
  /** "Làm giúp": chạy chuỗi bước trợ lý đã lập trong một job (poll như `run`). */
  auto: (doc: string, v: number, steps: AutoStep[], ref?: { doc: string; v: number } | null) =>
    post<{ id: string }>({ action: 'auto', doc, v, steps, ref: ref ?? undefined }, 120_000),
  poll: (id: string) => post<JobView>({ action: 'run.poll', id }, 30_000),
  cancel: (id: string) => post<void>({ action: 'run.cancel', id }, 15_000),

  /** Lưu; file đích đã có mà chưa cho ghi đè → trả { exists } thay vì ném lỗi. */
  async save(doc: string, v: number, path: string | null, overwrite: boolean): Promise<{ path: string; bytes?: number; exists?: boolean }> {
    const r = await apiFetch('/api/image', {
      method: 'POST', timeoutMs: 180_000,
      body: JSON.stringify({ action: 'doc.save', doc, v, path: path ?? undefined, overwrite }),
    });
    const j = (await r.json().catch(() => ({}))) as Envelope<{ path: string; bytes: number }>;
    if (j.ok && j.result) return j.result;
    if (j.exists && j.path) return { path: j.path, exists: true };
    throw new Error(j.error || `HTTP ${r.status}`);
  },

  /** Ảnh dán / kéo từ nơi không có đường dẫn — multipart, không qua cầu apiFetch. */
  async upload(file: Blob, name: string): Promise<DocView> {
    const form = new FormData();
    form.append('file', file, name);
    const r = await fetch('/api/image', { method: 'POST', body: form, signal: AbortSignal.timeout(120_000) });
    const j = (await r.json().catch(() => ({}))) as Envelope<DocView>;
    if (!j.ok || !j.result) throw new Error(j.error || `HTTP ${r.status}`);
    return j.result;
  },
};

export const versionUrl = (doc: string, v: number): string => `/api/image?doc=${doc}&v=${v}`;
export const previewUrl = (doc: string, v: number, max: number, op?: BasicOp): string =>
  `/api/image?doc=${doc}&v=${v}&max=${max}${op ? `&op=${encodeURIComponent(JSON.stringify(op))}` : ''}`;
/** Bản có kẻ lưới toạ độ — chỉ để gửi trợ lý đọc vị trí. */
export const gridUrl = (doc: string, v: number, max: number): string => `/api/image?doc=${doc}&v=${v}&max=${max}&grid=1`;
export const jobPreviewUrl = (job: string, n: number): string => `/api/image?job=${job}&preview=${n}`;
export const jobMaskUrl = (job: string): string => `/api/image?job=${job}&mask=1`;
