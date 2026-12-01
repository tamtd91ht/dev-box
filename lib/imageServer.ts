// Tab Ảnh — tài liệu, phiên bản, chỉnh cơ bản, và hàng đợi job AI. Phía server.
//
// TÀI LIỆU = một ảnh đang sửa. Mỗi thao tác sinh ra một PHIÊN BẢN mới (PNG không
// mất dữ liệu) trong data/image-work/<id>/ — không bao giờ ghi đè phiên bản cũ,
// không đụng file gốc cho tới khi người dùng bấm Lưu. Undo/redo ở renderer chỉ
// là đổi con trỏ phiên bản.
//
// CAM KẾT "CHỈ SỬA CHỖ ĐƯỢC TÔ" được giữ ở ĐÂY chứ không tin engine:
//   1. công cụ có mask chỉ gửi cho engine một CỬA SỔ quanh mask (đỡ RAM: ảnh
//      24MP thành tensor float là ~300 MB mỗi bản sao);
//   2. kết quả về, pixel nằm ngoài (mask nở ra) được lấy lại từ ảnh gốc bằng
//      sharp — vòng uint8 → float → uint8 của engine có thể lệch 1 đơn vị;
//   3. cửa sổ dán đè vào ảnh gốc — ngoài cửa sổ không byte nào đổi.

import { promises as fs } from 'node:fs';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import sharp, { type Metadata, type Sharp } from 'sharp';
import {
  IMAGE_EXT_RE, MAX_PIXELS, MAX_UPLOAD_BYTES, TOOLS,
  type BasicOp, type DocView, type JobStatus, type JobView, type RunOptions, type ToolId, type VersionView,
} from './image';
import { ENGINE_DIR, ensureRunning, hardware, hold, packReady, toolState } from './imageEngine';
import { useQwen } from './imageWorkflows';
import { buildGraph, type Graph } from './imageWorkflows';
import { atomicWrite } from './officeFiles';

const WORK_DIR = path.join(process.cwd(), 'data', 'image-work');
const KEEP_DOC_MS = 7 * 24 * 3600_000;
const KEEP_JOB_MS = 15 * 60_000;
/** Công cụ nhìn-cả-ảnh (tách nền, chọn vật thể) chỉ cần ảnh cỡ này; mask ra phóng lại. */
const ANALYZE_MAX = 2048;
/** Sửa-cả-ảnh: gửi tối đa chừng này pixel (engine tự thu về ~1MP để vẽ). */
const EDIT_MAX_PIXELS = 16_000_000;

sharp.cache(false); // phiên bản là file lớn, đổi liên tục — cache của libvips chỉ tốn RAM

// ── Tài liệu ─────────────────────────────────────────────────────────────────

interface VersionMeta extends VersionView { file: string }
interface DocMeta { id: string; name: string; path: string; createdAt: number; versions: VersionMeta[] }

const docDir = (id: string) => path.join(WORK_DIR, id);
const ID_RE = /^[a-z0-9-]{8,64}$/;

async function loadDoc(id: unknown): Promise<DocMeta> {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new Error('doc không hợp lệ.');
  try {
    return JSON.parse(await fs.readFile(path.join(docDir(id), 'meta.json'), 'utf8')) as DocMeta;
  } catch {
    throw new Error('Không còn phiên làm việc này (đã quá 7 ngày hoặc bị xoá) — mở lại ảnh giúp.');
  }
}

// Ghi meta nối đuôi nhau theo từng tài liệu: job AI và chỉnh cơ bản có thể cùng
// thêm phiên bản, đọc-sửa-ghi chồng nhau là mất một phiên bản.
const metaLocks = new Map<string, Promise<unknown>>();
function withDoc<T>(id: string, fn: (doc: DocMeta) => Promise<T>): Promise<T> {
  const run = (metaLocks.get(id) ?? Promise.resolve()).catch(() => {}).then(async () => fn(await loadDoc(id)));
  metaLocks.set(id, run);
  void run.finally(() => { if (metaLocks.get(id) === run) metaLocks.delete(id); }).catch(() => {});
  return run;
}

const saveMeta = (doc: DocMeta) => fs.writeFile(path.join(docDir(doc.id), 'meta.json'), JSON.stringify(doc));

const view = (d: DocMeta): DocView => ({
  id: d.id, name: d.name, path: d.path,
  versions: d.versions.map(({ v, label, w, h, alpha }) => ({ v, label, w, h, alpha })),
});

/** Ghi một phiên bản mới từ buffer ảnh bất kỳ định dạng. */
async function addVersion(id: string, input: Buffer | Sharp, label: string): Promise<VersionView> {
  const img = Buffer.isBuffer(input) ? sharp(input, { limitInputPixels: MAX_PIXELS }) : input;
  // compressionLevel thấp: phiên bản trung gian cần ghi NHANH, không cần nhỏ.
  const { data, info } = await img.png({ compressionLevel: 2 }).toBuffer({ resolveWithObject: true });
  return withDoc(id, async (doc) => {
    const v = (doc.versions.at(-1)?.v ?? -1) + 1;
    const file = `v${v}.png`;
    await fs.writeFile(path.join(docDir(id), file), data);
    const ver: VersionMeta = { v, label, w: info.width, h: info.height, alpha: info.channels === 4, file };
    doc.versions.push(ver);
    await saveMeta(doc);
    return { v, label, w: ver.w, h: ver.h, alpha: ver.alpha };
  });
}

async function sweepDocs(): Promise<void> {
  const now = Date.now();
  for (const name of await fs.readdir(WORK_DIR).catch(() => [] as string[])) {
    const dir = path.join(WORK_DIR, name);
    const st = await fs.stat(path.join(dir, 'meta.json')).catch(() => null);
    // Tính theo lần sửa cuối (meta.json được ghi mỗi phiên bản), không phải lúc mở.
    if (st && now - st.mtimeMs > KEEP_DOC_MS) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function createDoc(buf: Buffer, name: string, srcPath: string): Promise<DocView> {
  if (buf.length > MAX_UPLOAD_BYTES) throw new Error(`Ảnh nặng quá ${Math.round(MAX_UPLOAD_BYTES / 1e6)} MB.`);
  let meta: Metadata;
  try {
    meta = await sharp(buf, { limitInputPixels: false }).metadata();
  } catch {
    throw new Error('Không đọc được file này như một ảnh.');
  }
  // autoOrient đổi chỗ rộng ↔ cao với ảnh chụp dọc; số pixel thì như nhau.
  if ((meta.width ?? 0) * (meta.height ?? 0) > MAX_PIXELS) {
    throw new Error(`Ảnh ${meta.width}×${meta.height} lớn quá ${MAX_PIXELS / 1e6} MP — thu nhỏ trước rồi mở lại.`);
  }
  void sweepDocs();
  const id = randomUUID();
  await fs.mkdir(docDir(id), { recursive: true });
  await saveMeta({ id, name, path: srcPath, createdAt: Date.now(), versions: [] });
  // .rotate() không tham số = xoay theo EXIF rồi bỏ thẻ; ảnh động chỉ lấy khung đầu.
  await addVersion(id, sharp(buf, { limitInputPixels: MAX_PIXELS, pages: 1 }).rotate().toColourspace('srgb'), 'Ảnh gốc');
  return view(await loadDoc(id));
}

export async function docOpen(p: unknown): Promise<DocView> {
  if (typeof p !== 'string' || !p.trim()) throw new Error('Thiếu đường dẫn ảnh.');
  const abs = path.resolve(p.trim());
  if (!IMAGE_EXT_RE.test(abs)) throw new Error('Chỉ mở được ảnh png / jpg / webp / bmp / tiff / gif / avif.');
  const st = await fs.stat(abs).catch(() => null);
  if (!st?.isFile()) throw new Error(`Không thấy file: ${abs}`);
  if (st.size > MAX_UPLOAD_BYTES) throw new Error(`Ảnh nặng quá ${Math.round(MAX_UPLOAD_BYTES / 1e6)} MB.`);
  return createDoc(await fs.readFile(abs), path.basename(abs), abs);
}

export const docUpload = (buf: Buffer, name: string): Promise<DocView> =>
  createDoc(buf, (name || 'anh-dan.png').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 120), '');

export const docGet = async (id: unknown): Promise<DocView> => view(await loadDoc(id));

async function versionOf(id: unknown, v: unknown): Promise<{ doc: DocMeta; ver: VersionMeta; file: string }> {
  const doc = await loadDoc(id);
  const ver = doc.versions.find((x) => x.v === Number(v));
  if (!ver) throw new Error('Không có phiên bản này.');
  return { doc, ver, file: path.join(docDir(doc.id), ver.file) };
}

// ── Chỉnh cơ bản (sharp, không cần engine) ───────────────────────────────────

const num = (v: unknown, lo: number, hi: number, name: string): number => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < lo || n > hi) throw new Error(`${name}: cần số trong khoảng ${lo}..${hi}.`);
  return n;
};
const pct = (v: unknown): number => (v === undefined || v === null ? 0 : num(v, -100, 100, 'adjust'));

/** Áp một thao tác cơ bản lên pipeline sharp; trả kèm nhãn cho lịch sử. */
function applyBasic(img: Sharp, op: BasicOp, w: number, h: number): { img: Sharp; label: string } {
  switch (op.type) {
    case 'crop': {
      const left = Math.round(num(op.x, 0, w - 1, 'x'));
      const top = Math.round(num(op.y, 0, h - 1, 'y'));
      const width = Math.round(num(op.w, 1, w - left, 'w'));
      const height = Math.round(num(op.h, 1, h - top, 'h'));
      return { img: img.extract({ left, top, width, height }), label: `Cắt ${width}×${height}` };
    }
    case 'rotate': {
      const deg = num(op.deg, -360, 360, 'deg');
      // Góc lẻ: góc ảnh hở ra → nền trong suốt chứ không tô đen.
      return { img: img.rotate(deg, { background: { r: 0, g: 0, b: 0, alpha: 0 } }), label: `Xoay ${deg}°` };
    }
    case 'flip':
      return op.axis === 'v' ? { img: img.flip(), label: 'Lật dọc' } : { img: img.flop(), label: 'Lật ngang' };
    case 'resize': {
      const width = Math.round(num(op.w, 1, 16384, 'w'));
      const height = Math.round(num(op.h, 1, 16384, 'h'));
      if (width * height > MAX_PIXELS) throw new Error(`Cỡ ${width}×${height} vượt ${MAX_PIXELS / 1e6} MP.`);
      return { img: img.resize(width, height, { fit: 'fill', kernel: 'lanczos3' }), label: `Đổi cỡ ${width}×${height}` };
    }
    case 'adjust': {
      const b = pct(op.brightness), c = pct(op.contrast), s = pct(op.saturation), t = pct(op.warmth), sh = pct(op.sharpen);
      let out = img;
      if (b || s) out = out.modulate({ brightness: 1 + b / 200, saturation: 1 + s / 100 });
      if (c) {
        // Co giãn quanh xám giữa (128): kéo tương phản mà không đổi độ sáng trung bình.
        const a = c >= 0 ? 1 + c / 100 : 1 + c / 200;
        out = out.linear(a, 128 * (1 - a));
      }
      // Ấm/lạnh: đổi cán cân đỏ ↔ lam, giữ lục.
      if (t) out = out.recomb([[1 + t / 500, 0, 0], [0, 1, 0], [0, 0, 1 - t / 500]]);
      if (sh > 0) out = out.sharpen({ sigma: 0.6 + sh / 60 });
      else if (sh < 0) out = out.blur(0.3 + -sh / 12);
      return { img: out, label: 'Chỉnh màu' };
    }
    default:
      throw new Error('Thao tác không hỗ trợ.');
  }
}

function parseOp(op: unknown): BasicOp {
  if (!op || typeof op !== 'object' || typeof (op as { type?: unknown }).type !== 'string') throw new Error('Thiếu thao tác.');
  return op as BasicOp;
}

export async function basicApply(id: unknown, v: unknown, opIn: unknown): Promise<VersionView> {
  const op = parseOp(opIn);
  const { doc, ver, file } = await versionOf(id, v);
  const { img, label } = applyBasic(sharp(file, { limitInputPixels: MAX_PIXELS }), op, ver.w, ver.h);
  return addVersion(doc.id, img, label);
}

/** Ảnh để hiển thị: phiên bản nguyên bản, hoặc bản xem trước (thu nhỏ + áp `op`). */
export async function versionImage(id: unknown, v: unknown, opts: { max?: number; op?: string | null }): Promise<{ data: Buffer; type: string }> {
  const { ver, file } = await versionOf(id, v);
  if (!opts.max && !opts.op) return { data: await fs.readFile(file), type: 'image/png' };
  let img = sharp(file, { limitInputPixels: MAX_PIXELS });
  let w = ver.w, h = ver.h;
  const max = Math.min(4096, Math.max(64, Number(opts.max) || 1600));
  if (Math.max(w, h) > max) {
    const k = max / Math.max(w, h);
    w = Math.max(1, Math.round(w * k)); h = Math.max(1, Math.round(h * k));
    // Thu nhỏ TRƯỚC rồi mới áp op: xem trước kéo thanh trượt phải ra trong vài chục ms.
    img = sharp(await img.resize(w, h, { fit: 'fill' }).png({ compressionLevel: 1 }).toBuffer());
  }
  if (opts.op) {
    const op = parseOp(JSON.parse(opts.op));
    // Xem trước chỉ dành cho chỉnh màu — cắt/xoay đổi hình học, renderer tự vẽ khung.
    if (op.type !== 'adjust') throw new Error('Chỉ xem trước được chỉnh màu.');
    img = applyBasic(img, op, w, h).img;
  }
  return ver.alpha
    ? { data: await img.png({ compressionLevel: 1 }).toBuffer(), type: 'image/png' }
    : { data: await img.jpeg({ quality: 88 }).toBuffer(), type: 'image/jpeg' };
}

// ── Lưu ra file ──────────────────────────────────────────────────────────────

export async function docSave(id: unknown, v: unknown, target: unknown, overwrite: unknown): Promise<{ path: string; bytes: number }> {
  const { doc, ver, file } = await versionOf(id, v);
  const want = typeof target === 'string' && target.trim() ? target.trim() : doc.path;
  if (!want || !path.isAbsolute(want)) throw new Error('Ảnh này chưa có đường dẫn — chọn nơi lưu.');
  const dest = path.resolve(want);
  const ext = path.extname(dest).toLowerCase();
  if (existsSync(dest) && overwrite !== true) throw new Error(`EXISTS:${dest}`);
  const img = sharp(file, { limitInputPixels: MAX_PIXELS });
  let data: Buffer;
  if (ext === '.jpg' || ext === '.jpeg') {
    // JPEG không có trong suốt → lót trắng (không thì vùng trong suốt ra đen).
    data = await (ver.alpha ? img.flatten({ background: '#ffffff' }) : img).jpeg({ quality: 93, chromaSubsampling: '4:4:4', mozjpeg: true }).toBuffer();
  } else if (ext === '.webp') data = await img.webp({ quality: 92 }).toBuffer();
  else if (ext === '.png') data = await img.png({ compressionLevel: 9 }).toBuffer();
  else if (ext === '.avif') data = await img.avif({ quality: 70 }).toBuffer();
  else if (ext === '.tif' || ext === '.tiff') data = await img.tiff({ compression: 'lzw' }).toBuffer();
  else throw new Error('Lưu được dạng .png / .jpg / .webp / .avif / .tiff — đổi đuôi file giúp.');
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await atomicWrite(dest, data);
  if (!doc.path) await withDoc(doc.id, async (d) => { d.path = dest; d.name = path.basename(dest); await saveMeta(d); });
  return { path: dest, bytes: data.length };
}

// ── Job AI ───────────────────────────────────────────────────────────────────

interface Job {
  id: string;
  doc: string;
  v: number;
  tool: ToolId;
  prompt: string;
  options: RunOptions;
  mask: Buffer | null;
  status: JobStatus;
  stage: string;
  progress: number | null;
  preview: number;
  previewBuf: Buffer | null;
  previewType: string;
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  version: VersionView | null;
  maskOut: string | null;
  promptId: string | null;
  cancel: boolean;
  base: string | null;
}

interface JobStore { jobs: Map<string, Job>; tail: Promise<void>; lastFamily?: string }
const g = globalThis as typeof globalThis & { __imageJobs?: JobStore };
const jobs = (): JobStore => (g.__imageJobs ??= { jobs: new Map(), tail: Promise.resolve() });

function needJob(id: unknown): Job {
  const job = typeof id === 'string' ? jobs().jobs.get(id) : undefined;
  if (!job) throw new Error('Không còn lượt chạy này (server vừa khởi động lại?) — chạy lại giúp.');
  return job;
}

const jobView = (j: Job): JobView => ({
  id: j.id, status: j.status, stage: j.stage, progress: j.progress, preview: j.preview, error: j.error,
  seconds: Math.round(((j.endedAt ?? Date.now()) - (j.startedAt ?? j.createdAt)) / 1000),
  version: j.version, mask: !!j.maskOut,
});

function finish(job: Job, status: JobStatus, error: string | null): void {
  if (job.endedAt) return;
  job.status = status; job.error = error; job.endedAt = Date.now();
  job.mask = null; job.previewBuf = null;
}

/** data URL / base64 PNG từ renderer → Buffer. */
function decodeMask(raw: unknown): Buffer {
  if (typeof raw !== 'string' || !raw) throw new Error('Thiếu vùng tô.');
  const b64 = raw.startsWith('data:') ? raw.slice(raw.indexOf(',') + 1) : raw;
  if (b64.length > 24_000_000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw new Error('Vùng tô không hợp lệ.');
  return Buffer.from(b64, 'base64');
}

export async function runStart(body: Record<string, unknown>): Promise<{ id: string }> {
  const tool = body.tool as ToolId;
  const def = TOOLS.find((t) => t.id === tool);
  if (!def && tool !== 'select') throw new Error(`tool: ${[...TOOLS.map((t) => t.id), 'select'].join(' | ')}`);
  const { doc, ver } = await versionOf(body.doc, body.v);
  const state = toolState(tool);
  if (!state.ready) throw new Error(state.reason ?? 'Công cụ chưa sẵn sàng.');
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim().slice(0, 2000) : '';
  const options = (body.options && typeof body.options === 'object' ? body.options : {}) as RunOptions;
  let mask: Buffer | null = null;
  if (def?.mask === 'required' || (def?.mask === 'optional' && body.mask)) mask = decodeMask(body.mask);
  if (def?.prompt === 'required' && !prompt) throw new Error('Hãy mô tả điều muốn có.');
  if (tool === 'select' && !options.points?.length && !options.text?.trim()) throw new Error('Bấm vào vật thể hoặc gõ tên nó.');
  if (tool === 'upscale') {
    const k = options.scale === 4 ? 4 : 2;
    if (ver.w * k * ver.h * k > MAX_PIXELS) throw new Error(`Phóng ×${k} ra ${ver.w * k}×${ver.h * k} — vượt ${MAX_PIXELS / 1e6} MP. Thu nhỏ hoặc cắt bớt trước.`);
  }

  const s = jobs();
  const now = Date.now();
  for (const [id, j] of s.jobs) if (j.endedAt && now - j.endedAt > KEEP_JOB_MS) s.jobs.delete(id);
  const job: Job = {
    id: `img_${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`,
    doc: doc.id, v: ver.v, tool, prompt, options, mask, status: 'queued', stage: 'Chờ lượt', progress: null,
    preview: 0, previewBuf: null, previewType: 'image/jpeg', error: null, createdAt: now, startedAt: null, endedAt: null,
    version: null, maskOut: null, promptId: null, cancel: false, base: null,
  };
  s.jobs.set(job.id, job);
  // Mỗi lúc một job: engine chỉ có một CPU/GPU, chạy song song chỉ tổ tranh RAM.
  s.tail = s.tail.then(() => execute(job)).catch(() => {});
  return { id: job.id };
}

export const runPoll = (id: unknown): JobView => jobView(needJob(id));

export function runPreview(id: unknown): { data: Buffer; type: string } | null {
  const j = needJob(id);
  return j.previewBuf ? { data: j.previewBuf, type: j.previewType } : null;
}

export async function runMask(id: unknown): Promise<Buffer> {
  const j = needJob(id);
  if (!j.maskOut) throw new Error('Lượt này không có vùng chọn.');
  return fs.readFile(j.maskOut);
}

export function runCancel(id: unknown): void {
  const job = needJob(id);
  if (job.endedAt) return;
  job.cancel = true;
  // Đang chờ lượt, hoặc đang chờ engine khởi động (nửa phút): chưa có gì chạy
  // trong engine để ngắt → báo huỷ NGAY, execute() thấy cờ cancel sẽ tự dừng.
  if (job.status === 'queued' || job.status === 'starting') { finish(job, 'cancelled', null); return; }
  if (job.base) void fetch(`${job.base}/interrupt`, { method: 'POST', signal: AbortSignal.timeout(5000) }).catch(() => {});
}

// ── Nói chuyện với engine ────────────────────────────────────────────────────

/** File đã upload cho job `tag` nằm ở input/devbox của engine — xoá khi job xong
 *  (engine không tự dọn thư mục input; để lại là phình dần theo từng lượt chạy). */
async function dropUploads(tag: string): Promise<void> {
  const dir = path.join(ENGINE_DIR, 'input', 'devbox');
  for (const f of await fs.readdir(dir).catch(() => [] as string[])) {
    if (f.startsWith(tag)) await fs.rm(path.join(dir, f), { force: true }).catch(() => {});
  }
}

async function upload(base: string, data: Buffer, name: string): Promise<string> {
  const form = new FormData();
  form.append('image', new Blob([new Uint8Array(data)], { type: 'image/png' }), name);
  form.append('subfolder', 'devbox');
  form.append('overwrite', 'true');
  const r = await fetch(`${base}/upload/image`, { method: 'POST', body: form, signal: AbortSignal.timeout(120_000) });
  if (!r.ok) throw new Error(`Gửi ảnh cho engine thất bại (HTTP ${r.status}).`);
  const j = await r.json() as { name: string; subfolder?: string };
  return j.subfolder ? `${j.subfolder}/${j.name}` : j.name;
}

interface WsMsg { type: string; data?: Record<string, unknown> }

/** Gửi graph, theo dõi tới khi xong, trả buffer ảnh ở node `out`. */
async function runGraph(job: Job, base: string, graph: Graph): Promise<Buffer> {
  const clientId = job.id;
  let done = false;
  let settle: (e: Error | null) => void = () => {};
  const finished = new Promise<void>((resolve, reject) => {
    settle = (e) => { if (done) return; done = true; if (e) reject(e); else resolve(); };
  });
  finished.catch(() => {}); // lỗi được ném lại ở `await finished` bên dưới

  // Tin nhắn có thể tới TRƯỚC khi ta biết prompt_id (graph toàn node đã cache
  // chạy xong trong vài ms) → giữ lại, biết id rồi mới xử lý.
  const early: WsMsg[] = [];
  const handle = (m: WsMsg): void => {
    const d = m.data ?? {};
    if (d.prompt_id && d.prompt_id !== job.promptId) return;
    if (m.type === 'executing') {
      if (d.node === null) { settle(null); return; }
      const label = graph.stages[String(d.node)];
      if (label) { job.stage = label; job.progress = null; }
    } else if (m.type === 'progress') {
      const value = Number(d.value), max = Number(d.max);
      if (max > 0) job.progress = Math.min(1, value / max);
    } else if (m.type === 'execution_success') settle(null);
    else if (m.type === 'execution_interrupted') settle(new Error('__cancelled'));
    else if (m.type === 'execution_error') settle(new Error(String(d.exception_message ?? 'Engine báo lỗi khi chạy.').trim()));
  };

  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws?clientId=${clientId}`);
  ws.binaryType = 'arraybuffer';
  ws.addEventListener('message', (ev: MessageEvent) => {
    if (typeof ev.data !== 'string') {
      // Khung nhị phân: [loại u32][định dạng u32][ảnh] — loại 1 = ảnh xem trước.
      const buf = Buffer.from(ev.data as ArrayBuffer);
      if (buf.length > 8 && buf.readUInt32BE(0) === 1) {
        job.previewType = buf.readUInt32BE(4) === 2 ? 'image/png' : 'image/jpeg';
        job.previewBuf = buf.subarray(8);
        job.preview += 1;
      }
      return;
    }
    let m: WsMsg;
    try { m = JSON.parse(ev.data) as WsMsg; } catch { return; }
    if (job.promptId) handle(m); else early.push(m);
  });

  let poll: NodeJS.Timeout | null = null;
  try {
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error('Không mở được kênh tiến độ tới engine.')), { once: true });
    });
    const r = await fetch(`${base}/prompt`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: graph.prompt, client_id: clientId }), signal: AbortSignal.timeout(60_000),
    });
    const j = await r.json().catch(() => ({})) as { prompt_id?: string; error?: { message?: string }; node_errors?: Record<string, { errors?: { message?: string; details?: string }[]; class_type?: string }> };
    if (!r.ok || !j.prompt_id) {
      const first = Object.values(j.node_errors ?? {})[0];
      const detail = first?.errors?.[0] ? `${first.class_type}: ${first.errors[0].message} ${first.errors[0].details ?? ''}` : '';
      throw new Error(`Engine từ chối workflow — ${j.error?.message ?? `HTTP ${r.status}`}${detail ? ` (${detail.trim()})` : ''}`);
    }
    job.promptId = j.prompt_id;
    early.forEach(handle);
    if (job.cancel) void fetch(`${base}/interrupt`, { method: 'POST' }).catch(() => {});

    // Kênh WS chỉ để lấy tiến độ. Chuyện XONG hay CHƯA thì hỏi thêm /history
    // định kỳ: WS đứt giữa chừng (engine bận nạp model 20 GB…) không được làm
    // job treo, và engine chết hẳn (hết RAM) phải thành lỗi đọc được.
    let misses = 0;
    poll = setInterval(() => {
      void (async () => {
        try {
          const h = await fetch(`${base}/history/${job.promptId}`, { signal: AbortSignal.timeout(8000) });
          misses = 0;
          const hist = await h.json() as Record<string, { status?: { completed?: boolean; status_str?: string; messages?: [string, { exception_message?: string }][] } }>;
          const st = hist[job.promptId!]?.status;
          if (st?.completed) settle(null);
          else if (st?.status_str === 'error') {
            const err = st.messages?.find((x) => x[0] === 'execution_error')?.[1]?.exception_message;
            settle(new Error((err ?? 'Engine báo lỗi khi chạy.').trim()));
          }
        } catch {
          if (++misses >= 4) settle(new Error('Engine dừng giữa chừng — thường là hết RAM. Thử vùng nhỏ hơn hoặc đóng bớt ứng dụng.'));
        }
      })();
    }, 2500);
    await finished;

    const h = await fetch(`${base}/history/${job.promptId}`, { signal: AbortSignal.timeout(20_000) });
    const hist = await h.json() as Record<string, { outputs?: Record<string, { images?: { filename: string; subfolder: string; type: string }[] }> }>;
    const img = hist[job.promptId]?.outputs?.[graph.out]?.images?.[0];
    if (!img) throw new Error('Engine chạy xong nhưng không trả ảnh.');
    const q = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder, type: img.type });
    const res = await fetch(`${base}/view?${q}`, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`Không lấy được ảnh kết quả (HTTP ${res.status}).`);
    return Buffer.from(await res.arrayBuffer());
  } finally {
    if (poll) clearInterval(poll);
    try { ws.close(); } catch { /* đã đóng */ }
  }
}

const OOM_RE = /out of memory|not enough memory|bad allocation|DefaultCPUAllocator|CUDA out|Allocation on device/i;

/** runGraph + MỘT lần thử lại khi hết bộ nhớ: bảo engine nhả hết model đang giữ
 *  (của công cụ chạy trước đó) rồi chạy lại — trên máy ít RAM, lượt đầu sau khi
 *  đổi công cụ hay chết đúng kiểu này trong khi lượt hai thì qua. */
async function runGraphSafe(job: Job, base: string, graph: Graph): Promise<Buffer> {
  try {
    return await runGraph(job, base, graph);
  } catch (e) {
    if (job.cancel || !OOM_RE.test((e as Error).message)) throw e;
    job.stage = 'Thiếu bộ nhớ — giải phóng rồi thử lại';
    job.progress = null; job.promptId = null;
    await fetch(`${base}/free`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unload_models: true, free_memory: true }), signal: AbortSignal.timeout(15_000),
    }).catch(() => {});
    await new Promise((r) => setTimeout(r, 4000));
    return runGraph(job, base, graph);
  }
}

// ── Chuẩn bị vùng làm việc cho công cụ có mask ───────────────────────────────

interface Region { left: number; top: number; width: number; height: number }

/** Mask của renderer (cỡ bất kỳ) → 1 kênh 0/255 đúng cỡ ảnh, kèm bbox vùng tô. */
async function normalizeMask(mask: Buffer, w: number, h: number): Promise<{ raw: Buffer; box: Region }> {
  const raw = await sharp(mask, { limitInputPixels: MAX_PIXELS })
    .resize(w, h, { fit: 'fill', kernel: 'linear' }).flatten({ background: '#000000' }).greyscale().threshold(96).raw().toBuffer()
    .catch(() => { throw new Error('Vùng tô không đọc được.'); });
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let hit = false;
    for (let x = 0; x < w; x++) {
      if (raw[row + x]) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        hit = true;
      }
    }
    if (hit) { if (y < y0) y0 = y; y1 = y; }
  }
  if (x1 < 0) throw new Error('Chưa tô vùng nào — tô lên chỗ cần sửa trước.');
  return { raw, box: { left: x0, top: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 } };
}

/** Cửa sổ gửi cho engine: bbox mask nới rộng đủ cho mức ngữ cảnh lớn nhất của node cắt. */
function workWindow(box: Region, w: number, h: number): Region {
  const pad = Math.round(Math.max(box.width, box.height) * 1.25) + 160;
  const left = Math.max(0, box.left - pad);
  const top = Math.max(0, box.top - pad);
  const right = Math.min(w, box.left + box.width + pad);
  const bottom = Math.min(h, box.top + box.height + pad);
  return { left, top, width: right - left, height: bottom - top };
}

// LƯU Ý sharp: buffer raw 1 kênh đi qua pipeline sẽ ra 3 KÊNH (tự đổi sang sRGB)
// trừ khi chốt `.toColourspace('b-w')` trước `.raw()`. Mọi chỗ lấy mask/alpha
// thô bên dưới đều phải có bước đó, không thì buffer dài gấp ba và lệch hết.
const gray = (raw: Buffer, width: number, height: number) => sharp(raw, { raw: { width, height, channels: 1 } });

/** Nở mask nhị phân 1 kênh thêm `r` pixel (hình vuông) — hai lượt trượt, O(n). */
function dilate(src: Buffer, w: number, h: number, r: number): Buffer {
  const tmp = Buffer.alloc(w * h);
  const out = Buffer.alloc(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let until = -1; // cột cuối cùng còn nằm trong tầm của một pixel trắng đã gặp
    for (let x = 0; x < w; x++) {
      if (!src[row + x]) continue;
      const from = Math.max(until + 1, x - r);
      until = Math.min(w - 1, x + r);
      tmp.fill(255, row + from, row + until + 1);
    }
  }
  for (let x = 0; x < w; x++) {
    let until = -1;
    for (let y = 0; y < h; y++) {
      if (!tmp[y * w + x]) continue;
      const from = Math.max(until + 1, y - r);
      until = Math.min(h - 1, y + r);
      for (let k = from; k <= until; k++) out[k * w + x] = 255;
    }
  }
  return out;
}

const rawPng = (raw: Buffer, width: number, height: number, channels: 1 | 3 | 4) =>
  sharp(raw, { raw: { width, height, channels } }).png({ compressionLevel: 1 }).toBuffer();

async function execute(job: Job): Promise<void> {
  if (job.endedAt) return; // đã huỷ lúc còn xếp hàng
  const release = hold();
  job.startedAt = Date.now();
  job.status = 'starting';
  job.stage = 'Khởi động engine (lần đầu mất chừng nửa phút)…';
  try {
    const { ver, file } = await versionOf(job.doc, job.v);
    const base = await ensureRunning();
    job.base = base;
    const { device, gpu } = hardware();
    const hasEditPack = packReady('edit');
    // Trên CPU, "VRAM" của engine chính là RAM máy và nó tưởng còn rất nhiều,
    // nên giữ nguyên model của công cụ trước khi nạp model công cụ sau → hết
    // RAM. Đổi sang họ model khác thì bảo nó nhả hết TRƯỚC khi chạy.
    const family = job.tool === 'remove' ? 'lama' : job.tool === 'cutout' ? 'birefnet' : job.tool === 'upscale' ? `esrgan-${job.options.quality ?? 'best'}`
      : job.tool === 'select' ? 'sam' : job.tool === 'edit' || useQwen({ device, hasEditPack }) ? 'qwen' : 'sd15';
    const js = jobs();
    if (device === 'cpu' && js.lastFamily && js.lastFamily !== family) {
      job.stage = 'Giải phóng model của công cụ trước';
      await fetch(`${base}/free`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ unload_models: true, free_memory: true }), signal: AbortSignal.timeout(15_000),
      }).catch(() => {});
    }
    js.lastFamily = family;
    if (job.cancel) throw new Error('__cancelled');
    job.status = 'running';
    job.stage = 'Chuẩn bị ảnh';

    const src = sharp(file, { limitInputPixels: MAX_PIXELS });
    // Bóc RGB ra buffer thô MỘT lần rồi dựng mọi pipeline từ đó. Không dùng
    // `src.removeAlpha().joinChannel(...)` trong cùng pipeline: sharp chạy các
    // bước theo thứ tự cố định của nó (removeAlpha SAU joinChannel) → mất alpha.
    const rgbRaw = await src.clone().removeAlpha().raw().toBuffer();
    const rgb = () => sharp(rgbRaw, { raw: { width: ver.w, height: ver.h, channels: 3 } });
    const alpha = ver.alpha ? await src.clone().extractChannel('alpha').toColourspace('b-w').raw().toBuffer() : null;
    const common = { tool: job.tool, prompt: job.prompt, options: job.options, device, vramMb: gpu?.vramMb ?? 0, hasEditPack };
    const tag = job.id;
    let result: Sharp;

    if (job.mask) {
      // ── công cụ có mask: chỉ gửi cửa sổ quanh vùng tô ──
      const { raw: maskRaw, box } = await normalizeMask(job.mask, ver.w, ver.h);
      const win = workWindow(box, ver.w, ver.h);
      const winMask = await gray(maskRaw, ver.w, ver.h).extract(win).toColourspace('b-w').raw().toBuffer();
      const winRgb = await rgb().extract(win).raw().toBuffer();
      const [imgName, maskName] = await Promise.all([
        upload(base, await rawPng(winRgb, win.width, win.height, 3), `${tag}-i.png`),
        upload(base, await rawPng(winMask, win.width, win.height, 1), `${tag}-m.png`),
      ]);
      const out = await runGraphSafe(job, base, buildGraph({ ...common, image: imgName, mask: maskName }));
      job.stage = 'Ghép vào ảnh gốc';
      const outRaw = await sharp(out).removeAlpha().resize(win.width, win.height, { fit: 'fill' }).raw().toBuffer();
      // Vùng ĐƯỢC PHÉP đổi = mask nở ra đủ phủ viền mềm của node dán (≤ 30px ở
      // cỡ 512, tỉ lệ theo cỡ cửa sổ). Ngoài vùng đó lấy lại pixel gốc.
      const reach = Math.ceil(30 * Math.max(1, Math.max(win.width, win.height) / 512)) + 4;
      const allow = dilate(winMask, win.width, win.height, reach);
      const merged = Buffer.from(winRgb);
      for (let p = 0, q = 0; p < allow.length; p++, q += 3) {
        if (allow[p]) { merged[q] = outRaw[q]; merged[q + 1] = outRaw[q + 1]; merged[q + 2] = outRaw[q + 2]; }
      }
      const patch = await rawPng(merged, win.width, win.height, 3);
      result = sharp(await rgb().composite([{ input: patch, left: win.left, top: win.top }]).png({ compressionLevel: 1 }).toBuffer());
      if (alpha) result = result.joinChannel(alpha, { raw: { width: ver.w, height: ver.h, channels: 1 } });
    } else if (job.tool === 'cutout' || job.tool === 'select') {
      // ── công cụ trả mask: phân tích trên ảnh thu nhỏ, mask phóng lại cỡ gốc ──
      const k = Math.min(1, ANALYZE_MAX / Math.max(ver.w, ver.h));
      const small = await rgb().resize(Math.round(ver.w * k), Math.round(ver.h * k), { fit: 'fill' }).png({ compressionLevel: 1 }).toBuffer();
      const options = job.tool === 'select'
        ? { ...job.options, points: (job.options.points ?? []).map((p) => ({ ...p, x: p.x * k, y: p.y * k })) }
        : job.options;
      const out = await runGraphSafe(job, base, buildGraph({ ...common, options, image: await upload(base, small, `${tag}-i.png`) }));
      job.stage = 'Hoàn thiện';
      const m = sharp(out).removeAlpha().greyscale().resize(ver.w, ver.h, { fit: 'fill', kernel: 'cubic' });
      if (job.tool === 'select') {
        const maskFile = path.join(docDir(job.doc), `mask-${job.id}.png`);
        await fs.writeFile(maskFile, await m.threshold(128).png().toBuffer());
        job.maskOut = maskFile;
        finish(job, 'done', null);
        return;
      }
      const matte = await m.toColourspace('b-w').raw().toBuffer();
      const cut = rgb().joinChannel(matte, { raw: { width: ver.w, height: ver.h, channels: 1 } });
      const bg = job.options.background ?? 'transparent';
      if (bg === 'transparent') result = cut;
      else if (bg === 'blur') {
        const blurred = await rgb().blur(Math.max(6, Math.round(Math.max(ver.w, ver.h) / 90))).png({ compressionLevel: 1 }).toBuffer();
        result = sharp(blurred).composite([{ input: await cut.png({ compressionLevel: 1 }).toBuffer() }]);
      } else {
        const color = bg === 'white' ? '#ffffff' : bg === 'black' ? '#000000' : /^#[0-9a-f]{6}$/i.test(bg) ? bg : '#ffffff';
        result = sharp(await cut.png({ compressionLevel: 1 }).toBuffer()).flatten({ background: color });
      }
    } else {
      // ── công cụ cả-ảnh: làm nét, sửa theo câu lệnh ──
      let input = rgb();
      if (job.tool === 'edit' && ver.w * ver.h > EDIT_MAX_PIXELS) {
        const k = Math.sqrt(EDIT_MAX_PIXELS / (ver.w * ver.h));
        input = input.resize(Math.round(ver.w * k), Math.round(ver.h * k), { fit: 'fill' });
      }
      const name = await upload(base, await input.png({ compressionLevel: 1 }).toBuffer(), `${tag}-i.png`);
      const out = await runGraphSafe(job, base, buildGraph({ ...common, image: name }));
      job.stage = 'Hoàn thiện';
      result = sharp(out).removeAlpha();
      if (alpha) {
        const meta = await sharp(out).metadata();
        const a = await gray(alpha, ver.w, ver.h).resize(meta.width, meta.height, { fit: 'fill' }).toColourspace('b-w').raw().toBuffer();
        result = result.joinChannel(a, { raw: { width: meta.width!, height: meta.height!, channels: 1 } });
      }
    }

    const def = TOOLS.find((t) => t.id === job.tool);
    const label = `${def?.label ?? job.tool}${job.prompt ? ` — ${job.prompt.slice(0, 40)}` : ''}`;
    job.version = await addVersion(job.doc, result, label);
    finish(job, 'done', null);
  } catch (e) {
    const msg = (e as Error).message || 'Lỗi không rõ';
    if (msg === '__cancelled' || job.cancel) finish(job, 'cancelled', null);
    else if (OOM_RE.test(msg)) {
      finish(job, 'error', 'Hết bộ nhớ khi xử lý — thử tô vùng nhỏ hơn, thu nhỏ ảnh, hoặc đóng bớt ứng dụng rồi chạy lại.');
    } else finish(job, 'error', msg);
  } finally {
    release();
    void dropUploads(job.id);
  }
}

/** Đường dẫn file meta — cho script kiểm tra. */
export const _workDir = (): string => WORK_DIR;
export const _readVersion = async (id: string, v: number): Promise<Buffer> => readFileSync((await versionOf(id, v)).file);
