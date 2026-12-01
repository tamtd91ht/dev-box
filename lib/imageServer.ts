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
import sharp, { type Metadata, type OverlayOptions, type Sharp } from 'sharp';
import {
  AUTO_LABELS, AUTO_MAX_STEPS, IMAGE_EXT_RE, MAX_PIXELS, MAX_UPLOAD_BYTES, TOOLS, gpuTier,
  type AutoStep, type BasicOp, type DocView, type JobStatus, type JobView, type RunOptions, type ToolId, type VersionView,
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
export async function versionImage(id: unknown, v: unknown, opts: { max?: number; op?: string | null; grid?: boolean }): Promise<{ data: Buffer; type: string }> {
  const { ver, file } = await versionOf(id, v);
  if (!opts.max && !opts.op && !opts.grid) return { data: await fs.readFile(file), type: 'image/png' };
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
  if (opts.grid) {
    // Bản CÓ KẺ LƯỚI TOẠ ĐỘ cho trợ lý: model nhìn ảnh ước lượng toạ độ rất lệch
    // (đã đo: đặt người lơ lửng giữa tán cây thay vì trên bờ kè); có vạch 0.1 ghi
    // số sẵn thì nó ĐỌC toạ độ thay vì đoán. Lưới chỉ có ở bản gửi trợ lý.
    const fs2 = Math.max(11, Math.round(Math.min(w, h) / 42));
    const txt = (x: number, y: number, s: string) =>
      `<text x="${x}" y="${y}" font-family="Arial, sans-serif" font-size="${fs2}" font-weight="700" fill="#fff" stroke="#000" stroke-width="${Math.max(2, fs2 / 5)}" paint-order="stroke">${s}</text>`;
    let svg = '';
    for (let i = 1; i < 10; i++) {
      const x = Math.round((w * i) / 10), y = Math.round((h * i) / 10), major = i === 5 ? 0.9 : 0.6;
      svg += `<line x1="${x}" y1="0" x2="${x}" y2="${h}" stroke="#000" stroke-width="3" opacity="0.35"/><line x1="${x}" y1="0" x2="${x}" y2="${h}" stroke="#fff" stroke-width="1" opacity="${major}"/>`;
      svg += `<line x1="0" y1="${y}" x2="${w}" y2="${y}" stroke="#000" stroke-width="3" opacity="0.35"/><line x1="0" y1="${y}" x2="${w}" y2="${y}" stroke="#fff" stroke-width="1" opacity="${major}"/>`;
      svg += txt(x + 3, fs2 + 2, `x=.${i}`) + txt(3, y - 4, `y=.${i}`);
    }
    const overlay = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${svg}</svg>`);
    return { data: await img.flatten({ background: '#ffffff' }).composite([{ input: overlay, left: 0, top: 0 }]).jpeg({ quality: 88 }).toBuffer(), type: 'image/jpeg' };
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
  /** "Làm giúp": chuỗi bước trợ lý đã lập — chạy lần lượt trong MỘT job. */
  auto: AutoStep[] | null;
  /** "Làm giúp": ảnh kèm (người / nền muốn ghép vào) — một tài liệu khác. */
  ref: { doc: string; v: number } | null;
  /** Mọi phiên bản job này tạo ra, theo thứ tự (job thường: một; auto: mỗi bước một). */
  versions: VersionView[];
  /** Ghi chú cho người dùng khi job xong (auto: vùng nào đã chọn bằng cách nào…). */
  note: string | null;
  /** auto: "Bước 2/3 · Xoá vật thể" — ghép trước `stage` khi trả về renderer. */
  stagePrefix: string;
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
  id: j.id, status: j.status, stage: j.stagePrefix ? `${j.stagePrefix} · ${j.stage}` : j.stage, progress: j.progress, preview: j.preview, error: j.error,
  seconds: Math.round(((j.endedAt ?? Date.now()) - (j.startedAt ?? j.createdAt)) / 1000),
  version: j.version, mask: !!j.maskOut, versions: j.versions, note: j.note,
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

  return enqueue({ doc: doc.id, v: ver.v, tool, prompt, options, mask, auto: null, ref: null });
}

function enqueue(init: Pick<Job, 'doc' | 'v' | 'tool' | 'prompt' | 'options' | 'mask' | 'auto' | 'ref'>): { id: string } {
  const s = jobs();
  const now = Date.now();
  for (const [id, j] of s.jobs) if (j.endedAt && now - j.endedAt > KEEP_JOB_MS) s.jobs.delete(id);
  const job: Job = {
    id: `img_${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`,
    ...init, status: 'queued', stage: 'Chờ lượt', progress: null,
    preview: 0, previewBuf: null, previewType: 'image/jpeg', error: null, createdAt: now, startedAt: null, endedAt: null,
    version: null, maskOut: null, promptId: null, cancel: false, base: null, versions: [], note: null, stagePrefix: '',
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

    // Tin "xong" trên WS có thể tới TRƯỚC khi engine ghi kết quả vào /history
    // (đã gặp trên GTX 1050: job báo "không trả ảnh" dù ảnh ra đủ) — hỏi lại vài lượt.
    type Hist = Record<string, { outputs?: Record<string, { images?: { filename: string; subfolder: string; type: string }[] }> }>;
    let img: { filename: string; subfolder: string; type: string } | undefined;
    for (let i = 0; i < 12 && !img; i++) {
      if (i) await new Promise((r) => setTimeout(r, 500));
      const h = await fetch(`${base}/history/${job.promptId}`, { signal: AbortSignal.timeout(20_000) });
      img = (await h.json() as Hist)[job.promptId]?.outputs?.[graph.out]?.images?.[0];
    }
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

/** Tầng máy phải bảo engine nhả model công cụ trước khi nạp model công cụ sau:
 *  CPU (engine tưởng RAM còn nhiều) và GPU nhỏ (không đủ chỗ cho hai model). */
const FREE_ON_SWITCH = new Set(['cpu', 'small']);

const OOM_RE =/out of memory|not enough memory|bad allocation|DefaultCPUAllocator|CUDA out|Allocation on device/i;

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

/** Một lượt chạy một công cụ trên một phiên bản. Job thường có đúng một task;
 *  job "Làm giúp" chạy nhiều task nối nhau (chọn vật thể → xoá → …). */
interface Task {
  tool: ToolId; v: number; mask: Buffer | null; prompt: string; options: RunOptions; tag: string;
  /** Chạy trên tài liệu khác job.doc (ảnh kèm của "Làm giúp"). */
  doc?: string;
  /** cutout: chỉ trả matte chủ thể (0..255, cỡ ảnh), không tạo phiên bản. */
  matteOnly?: boolean;
}

/** Chạy `t` trong engine. Trả phiên bản mới — hoặc, với 'select', mask 0/255 cỡ ảnh. */
async function runTask(job: Job, base: string, t: Task): Promise<{ version: VersionView | null; mask: Buffer | null }> {
  {
    const { ver, file } = await versionOf(t.doc ?? job.doc, t.v);
    const { device, gpu } = hardware();
    const hasEditPack = packReady('edit');
    // Trên CPU, "VRAM" của engine chính là RAM máy và nó tưởng còn rất nhiều,
    // nên giữ nguyên model của công cụ trước khi nạp model công cụ sau → hết
    // RAM. Đổi sang họ model khác thì bảo nó nhả hết TRƯỚC khi chạy.
    const family = t.tool === 'remove' ? 'lama' : t.tool === 'cutout' ? 'birefnet' : t.tool === 'upscale' ? `esrgan-${t.options.quality ?? 'best'}`
      : t.tool === 'select' ? 'sam' : t.tool === 'edit' || useQwen({ device, hasEditPack }) ? 'qwen' : 'sd15';
    const js = jobs();
    if (FREE_ON_SWITCH.has(gpuTier(device, gpu?.vramMb ?? 0)) && js.lastFamily && js.lastFamily !== family) {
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
    const common = { tool: t.tool, prompt: t.prompt, options: t.options, device, vramMb: gpu?.vramMb ?? 0, hasEditPack };
    const tag = t.tag;
    let result: Sharp;

    if (t.mask) {
      // ── công cụ có mask: chỉ gửi cửa sổ quanh vùng tô ──
      const { raw: maskRaw, box } = await normalizeMask(t.mask, ver.w, ver.h);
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
    } else if (t.tool === 'cutout' || t.tool === 'select') {
      // ── công cụ trả mask: phân tích trên ảnh thu nhỏ, mask phóng lại cỡ gốc ──
      const k = Math.min(1, ANALYZE_MAX / Math.max(ver.w, ver.h));
      const small = await rgb().resize(Math.round(ver.w * k), Math.round(ver.h * k), { fit: 'fill' }).png({ compressionLevel: 1 }).toBuffer();
      const options = t.tool === 'select'
        ? { ...t.options, points: (t.options.points ?? []).map((p) => ({ ...p, x: p.x * k, y: p.y * k })) }
        : t.options;
      const out = await runGraphSafe(job, base, buildGraph({ ...common, options, image: await upload(base, small, `${tag}-i.png`) }));
      job.stage = 'Hoàn thiện';
      const m = sharp(out).removeAlpha().greyscale().resize(ver.w, ver.h, { fit: 'fill', kernel: 'cubic' });
      if (t.tool === 'select') return { version: null, mask: await m.threshold(128).toColourspace('b-w').raw().toBuffer() };
      const matte = await m.toColourspace('b-w').raw().toBuffer();
      if (t.matteOnly) return { version: null, mask: matte };
      const cut = rgb().joinChannel(matte, { raw: { width: ver.w, height: ver.h, channels: 1 } });
      const bg = t.options.background ?? 'transparent';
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
      if (t.tool === 'edit' && ver.w * ver.h > EDIT_MAX_PIXELS) {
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

    const def = TOOLS.find((x) => x.id === t.tool);
    const label = `${def?.label ?? t.tool}${t.prompt ? ` — ${t.prompt.slice(0, 40)}` : ''}`;
    return { version: await addVersion(job.doc, result, label), mask: null };
  }
}

async function execute(job: Job): Promise<void> {
  if (job.endedAt) return; // đã huỷ lúc còn xếp hàng
  const release = hold();
  job.startedAt = Date.now();
  job.status = 'starting';
  try {
    if (job.auto) {
      await executeAuto(job);
    } else {
      job.stage = 'Khởi động engine (lần đầu mất chừng nửa phút)…';
      const base = await ensureRunning();
      job.base = base;
      const r = await runTask(job, base, { tool: job.tool, v: job.v, mask: job.mask, prompt: job.prompt, options: job.options, tag: job.id });
      if (r.mask) {
        const { ver } = await versionOf(job.doc, job.v);
        const maskFile = path.join(docDir(job.doc), `mask-${job.id}.png`);
        await fs.writeFile(maskFile, await gray(r.mask, ver.w, ver.h).png().toBuffer());
        job.maskOut = maskFile;
      } else if (r.version) {
        job.version = r.version;
        job.versions = [r.version];
      }
    }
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

// ── "Làm giúp": chạy chuỗi bước trợ lý đã lập ────────────────────────────────

const unit = (v: unknown, lo: number, hi: number): number | null => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : null;
};

/** Kế hoạch từ trợ lý là DỮ LIỆU KHÔNG TIN ĐƯỢC (model viết ra) — lọc từng trường. */
function parseSteps(raw: unknown): AutoStep[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('Kế hoạch trống.');
  if (raw.length > AUTO_MAX_STEPS) throw new Error(`Kế hoạch quá dài (tối đa ${AUTO_MAX_STEPS} bước).`);
  const tools = new Set(['remove', 'inpaint', 'harmonize', 'cutout', 'upscale', 'adjust', 'insert', 'background']);
  return raw.map((r, i) => {
    const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
    if (!tools.has(String(o.tool))) throw new Error(`Bước ${i + 1}: công cụ "${String(o.tool)}" không chạy tự động được.`);
    const step: AutoStep = { tool: o.tool as AutoStep['tool'] };
    // Tên vật thể đi vào prompt của SAM — chỉ ASCII in được, ngắn.
    if (typeof o.target === 'string') step.target = o.target.replace(/[^\x20-\x7e]/g, ' ').trim().slice(0, 80) || undefined;
    if (Array.isArray(o.point) && o.point.length === 2) {
      const [x, y] = [unit(o.point[0], 0, 1), unit(o.point[1], 0, 1)];
      if (x !== null && y !== null) step.point = [x, y];
    }
    step.single = o.single === true;
    if (Array.isArray(o.box) && o.box.length === 4) {
      const b = o.box.map((v) => unit(v, 0, 1));
      if (b.every((v) => v !== null)) {
        const [x0, y0, x1, y1] = b as number[];
        if (x1 - x0 >= 0.01 && y1 - y0 >= 0.01) step.box = [x0, y0, x1, y1];
      }
    }
    if (step.tool === 'remove' && Array.isArray(o.extra)) {
      const boxes = o.extra.slice(0, 3).map((b) => (Array.isArray(b) && b.length === 4 ? b.map((v) => unit(v, 0, 1)) : null))
        .filter((b): b is number[] => !!b && b.every((v) => v !== null) && b[2] - b[0] >= 0.005 && b[3] - b[1] >= 0.005);
      if (boxes.length) step.extra = boxes as [number, number, number, number][];
    }
    if (typeof o.prompt === 'string') step.prompt = o.prompt.replace(/[^\x20-\x7e]/g, ' ').trim().slice(0, 1500);
    const st = unit(o.strength, 0.15, 0.75);
    if (st !== null) step.strength = st;
    if (o.adjust && typeof o.adjust === 'object') {
      const a = o.adjust as Record<string, unknown>;
      const pick = (k: string) => Math.round(unit(a[k], -100, 100) ?? 0);
      step.adjust = { brightness: pick('brightness'), contrast: pick('contrast'), saturation: pick('saturation'), warmth: pick('warmth'), sharpen: pick('sharpen') };
    }
    if (typeof o.background === 'string' && /^(transparent|white|black|blur|#[0-9a-f]{6})$/i.test(o.background)) step.background = o.background;
    if (o.scale === 4) step.scale = 4;
    step.flip = o.flip === true;
    step.shadow = o.shadow === true;
    if (o.source === 'attached') step.source = 'attached';
    if (typeof o.label === 'string') step.label = o.label.trim().slice(0, 120);
    const needsRegion = step.tool === 'remove' || step.tool === 'inpaint' || step.tool === 'harmonize';
    if (needsRegion && !step.target && !step.point && !step.box) throw new Error(`Bước ${i + 1}: không biết sửa ở vùng nào.`);
    if (step.tool === 'inpaint' && !step.prompt) throw new Error(`Bước ${i + 1}: thiếu mô tả thứ cần vẽ.`);
    if (step.tool === 'insert' && !step.box) throw new Error(`Bước ${i + 1}: không biết ghép vào chỗ nào.`);
    if (step.tool === 'background' && !step.prompt && step.source !== 'attached') throw new Error(`Bước ${i + 1}: thiếu mô tả nền mới.`);
    if (step.tool === 'adjust' && !Object.values(step.adjust ?? {}).some((v) => v)) throw new Error(`Bước ${i + 1}: chỉnh màu mà không đổi gì.`);
    return step;
  });
}

export async function runAutoStart(body: Record<string, unknown>): Promise<{ id: string }> {
  const steps = parseSteps(body.steps);
  const { doc, ver } = await versionOf(body.doc, body.v);
  // Ảnh kèm: một tài liệu khác (đã upload qua docUpload) — kiểm nó có thật.
  let ref: Job['ref'] = null;
  const r = body.ref as { doc?: unknown; v?: unknown } | undefined;
  if (r && typeof r === 'object') {
    const x = await versionOf(r.doc, r.v ?? 0);
    ref = { doc: x.doc.id, v: x.ver.v };
  }
  const need = new Set<ToolId>();
  for (const [i, s] of steps.entries()) {
    if ((s.tool === 'insert' || s.source === 'attached') && !ref) throw new Error(`Bước ${i + 1} cần ảnh kèm — bấm "Ảnh kèm" trong ô Trợ lý để đưa ảnh vào.`);
    if (s.tool === 'insert') need.add('cutout');
    else if (s.tool === 'background') { need.add('cutout'); if (s.source !== 'attached') need.add('inpaint'); }
    else if (s.tool !== 'adjust') need.add(s.tool);
    if ((s.target || s.point) && (s.tool === 'remove' || s.tool === 'inpaint' || s.tool === 'harmonize')) need.add('select');
  }
  for (const id of need) {
    const st = toolState(id);
    // Thiếu "chọn vật thể" mà bước có sẵn khung chữ nhật thì vẫn chạy được.
    if (!st.ready && !(id === 'select' && steps.every((s) => s.box || (!s.target && !s.point)))) {
      throw new Error(`${id === 'select' ? 'Chọn vật thể' : TOOLS.find((t) => t.id === id)?.label ?? id}: ${st.reason ?? 'chưa sẵn sàng'}`);
    }
  }
  return enqueue({ doc: doc.id, v: ver.v, tool: 'select', prompt: '', options: {}, mask: null, auto: steps, ref });
}

/** Tỉ lệ pixel trắng của mask 0/255. */
const coverage = (m: Buffer): number => { let n = 0; for (let i = 0; i < m.length; i++) if (m[i]) n++; return n / m.length; };

/** Vùng sửa cho một bước: SAM theo tên → theo điểm → khung chữ nhật. Trả mask PNG + cách đã chọn. */
async function autoRegion(job: Job, getBase: () => Promise<string>, step: AutoStep, v: number, tag: string): Promise<{ mask: Buffer; how: string }> {
  const { ver } = await versionOf(job.doc, v);
  const tries: { how: string; options: RunOptions }[] = [];
  const byText = step.target ? { how: `tìm "${step.target}"`, options: { text: step.target } } : null;
  const byPoint = step.point ? { how: 'chọn theo điểm trợ lý chỉ', options: { points: [{ x: step.point[0] * ver.w, y: step.point[1] * ver.h }] } } : null;
  // Nhiều vật cùng loại mà chỉ sửa một: điểm trước (tên sẽ chọn TẤT CẢ).
  for (const t of step.single ? [byPoint, byText] : [byText, byPoint]) if (t) tries.push(t);
  if (tries.length && toolState('select').ready) {
    const base = await getBase();
    for (const [i, t] of tries.entries()) {
      if (job.cancel) throw new Error('__cancelled');
      job.stage = `Tìm vùng cần sửa (${t.how})`;
      job.progress = null;
      const r = await runTask(job, base, { tool: 'select', v, mask: null, prompt: '', options: t.options, tag: `${tag}r${i}` });
      const cov = r.mask ? coverage(r.mask) : 0;
      // Rỗng = không tìm thấy; phủ gần hết ảnh = SAM chọn nhầm cả khung hình.
      if (!r.mask || cov < 0.0004 || cov > 0.85) continue;
      // Nới mask theo cỡ vật thể: viền / bóng sát vật mà sót thì xoá để lại "ma",
      // vẽ lại thì lộ đường cắt. SAM bám sát mép nên phải nới tay.
      const side = Math.sqrt(cov * ver.w * ver.h);
      const grow = Math.round(Math.min(48, Math.max(6, side * (step.tool === 'remove' ? 0.08 : 0.05))));
      const grown = dilate(r.mask, ver.w, ver.h, grow);
      // Bóng đổ / phản chiếu không thuộc vật thể nên SAM không chọn — trợ lý khoanh riêng, gộp vào.
      for (const [x0, y0, x1, y1] of step.extra ?? []) {
        const ex0 = Math.floor(x0 * ver.w), ex1 = Math.min(ver.w, Math.ceil(x1 * ver.w));
        for (let y = Math.floor(y0 * ver.h), yEnd = Math.min(ver.h, Math.ceil(y1 * ver.h)); y < yEnd; y++) grown.fill(255, y * ver.w + ex0, y * ver.w + ex1);
      }
      return { mask: await gray(grown, ver.w, ver.h).png({ compressionLevel: 1 }).toBuffer(), how: `${t.how}${step.extra?.length ? ' + vùng bóng trợ lý khoanh' : ''}` };
    }
  }
  if (step.box) {
    const [x0, y0, x1, y1] = step.box;
    const left = Math.round(x0 * ver.w), top = Math.round(y0 * ver.h);
    const width = Math.max(8, Math.round((x1 - x0) * ver.w)), height = Math.max(8, Math.round((y1 - y0) * ver.h));
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${ver.w}" height="${ver.h}"><rect width="100%" height="100%" fill="black"/><rect x="${left}" y="${top}" width="${width}" height="${height}" rx="${Math.round(Math.min(width, height) * 0.12)}" fill="white"/></svg>`;
    return { mask: await sharp(Buffer.from(svg)).png({ compressionLevel: 1 }).toBuffer(), how: 'khung trợ lý khoanh' };
  }
  throw new Error(`Không xác định được vùng "${step.target ?? step.label ?? step.tool}" trong ảnh — hãy tự tô vùng đó rồi chạy công cụ ${TOOLS.find((t) => t.id === step.tool)?.label ?? step.tool}.`);
}

// ── Ghép chủ thể từ ảnh kèm / thay nền ───────────────────────────────────────

type GetBase = () => Promise<string>;

/** Co mask nhị phân `r` pixel = nở phần NỀN rồi đảo lại. */
function erode(src: Buffer, w: number, h: number, r: number): Buffer {
  const inv = Buffer.alloc(src.length);
  for (let i = 0; i < src.length; i++) inv[i] = src[i] ? 0 : 255;
  const grown = dilate(inv, w, h, r);
  for (let i = 0; i < grown.length; i++) grown[i] = grown[i] ? 0 : 255;
  return grown;
}

/** Matte mềm (0..255, cỡ ảnh) của chủ thể chính trong một phiên bản — BiRefNet. */
async function subjectMatte(job: Job, getBase: GetBase, docId: string, v: number, tag: string): Promise<Buffer> {
  const r = await runTask(job, await getBase(), { tool: 'cutout', doc: docId, v, mask: null, prompt: '', options: {}, tag, matteOnly: true });
  if (!r.mask) throw new Error('Không tách được chủ thể.');
  return r.mask;
}

/** Dải hẹp dọc theo mép chủ thể (0/255) — vùng duy nhất bước "hoà mép" được vẽ
 *  lại. KHÔNG vẽ lại bên trong chủ thể: SD 1.5 sẽ đổi mặt người. */
function edgeBand(bin: Buffer, w: number, h: number, r: number): Buffer {
  const outer = dilate(bin, w, h, r);
  const inner = erode(bin, w, h, r);
  for (let i = 0; i < outer.length; i++) if (inner[i]) outer[i] = 0;
  return outer;
}

/** Hoà mép chủ thể vừa ghép với cảnh (vẽ lại nhẹ trên dải mép). Thiếu gói model vẽ thì bỏ qua. */
async function blendEdge(job: Job, getBase: GetBase, v: number, bin: Buffer, w: number, h: number, prompt: string, tag: string): Promise<VersionView | null> {
  if (!toolState('harmonize').ready) return null;
  let on = 0;
  for (let i = 0; i < bin.length; i++) if (bin[i]) on++;
  // Chủ thể nhỏ (người đứng xa): dải mép chỉ vài pixel, vẽ lại không thêm gì mà
  // còn dễ làm méo — đã đo trên ảnh thật, trước / sau gần như y hệt, tốn ~35 s.
  if (Math.sqrt(on) < 160) return null;
  const r = Math.round(Math.min(12, Math.max(3, Math.sqrt(on) * 0.012)));
  job.stage = 'Hoà mép với cảnh';
  job.progress = null;
  const mask = await gray(edgeBand(bin, w, h, r), w, h).png({ compressionLevel: 1 }).toBuffer();
  return (await runTask(job, await getBase(), { tool: 'harmonize', v, mask, prompt, options: { strength: 0.3 }, tag })).version;
}

/** "insert": tách chủ thể khỏi ảnh kèm, đặt vào khung trợ lý chỉ (giữ tỉ lệ, canh
 *  đáy-giữa), khớp tông nhẹ theo vùng xung quanh, thêm bóng tiếp đất nếu cần. */
async function autoInsert(job: Job, getBase: GetBase, step: AutoStep, v: number, tag: string): Promise<{ version: VersionView; bin: Buffer; w: number; h: number }> {
  const ref = job.ref!;
  const { ver, file } = await versionOf(job.doc, v);
  const { ver: rv, file: rfile } = await versionOf(ref.doc, ref.v);
  job.stage = 'Tách chủ thể khỏi ảnh kèm';
  const matte = await subjectMatte(job, getBase, ref.doc, ref.v, `${tag}m`);
  let sx0 = rv.w, sy0 = rv.h, sx1 = -1, sy1 = -1, on = 0;
  for (let y = 0; y < rv.h; y++) for (let x = 0; x < rv.w; x++) {
    if (matte[y * rv.w + x] > 128) { on++; if (x < sx0) sx0 = x; if (x > sx1) sx1 = x; if (y < sy0) sy0 = y; if (y > sy1) sy1 = y; }
  }
  if (sx1 < 0 || on / (rv.w * rv.h) < 0.002) throw new Error('Không tách được chủ thể trong ảnh kèm — thử ảnh có chủ thể rõ hơn.');
  const sw = sx1 - sx0 + 1, sh = sy1 - sy0 + 1;

  job.stage = 'Đặt chủ thể vào ảnh';
  const [bx0, by0, bx1, by1] = step.box!;
  const bw = (bx1 - bx0) * ver.w, bh = (by1 - by0) * ver.h;
  const scale = Math.min(bw / sw, bh / sh, ver.w / sw, ver.h / sh);
  const nw = Math.max(2, Math.round(sw * scale)), nh = Math.max(2, Math.round(sh * scale));
  const left = Math.min(ver.w - nw, Math.max(0, Math.round((bx0 + bx1) / 2 * ver.w - nw / 2)));
  const top = Math.min(ver.h - nh, Math.max(0, Math.round(by1 * ver.h - nh)));
  const region = { left: sx0, top: sy0, width: sw, height: sh };
  let rgbS = sharp(rfile, { limitInputPixels: MAX_PIXELS }).removeAlpha().extract(region).resize(nw, nh, { fit: 'fill', kernel: 'lanczos3' });
  let aS = gray(matte, rv.w, rv.h).extract(region).resize(nw, nh, { fit: 'fill' });
  if (step.flip) { rgbS = rgbS.flop(); aS = aS.flop(); }
  const rgb = await rgbS.raw().toBuffer();
  const a = await aS.toColourspace('b-w').raw().toBuffer();
  // Cắt bỏ phần alpha loãng ngoài rìa: đó là nền CŨ của ảnh kèm dính theo (viền sáng / tối).
  for (let i = 0; i < a.length; i++) a[i] = Math.min(255, Math.max(0, Math.round((a[i] - 30) * 255 / 195)));

  // Khớp tông NHẸ theo vùng quanh chỗ đặt: người chụp trong nhà ghép vào cảnh nắng
  // mà giữ nguyên màu thì lộ ngay. Chỉ dời một phần (mũ 0,35) và có kẹp.
  const base = await sharp(file, { limitInputPixels: MAX_PIXELS }).removeAlpha().raw().toBuffer();
  const px = Math.round(nw * 0.5), py = Math.round(nh * 0.25);
  const ax0 = Math.max(0, left - px), ax1 = Math.min(ver.w, left + nw + px), ay0 = Math.max(0, top - py), ay1 = Math.min(ver.h, top + nh + py);
  const tm = [0, 0, 0]; let tn = 0;
  for (let y = ay0; y < ay1; y += 2) for (let x = ax0; x < ax1; x += 2) { const i = (y * ver.w + x) * 3; tm[0] += base[i]; tm[1] += base[i + 1]; tm[2] += base[i + 2]; tn++; }
  const sm = [0, 0, 0]; let sn = 0;
  for (let p = 0, q = 0; p < a.length; p++, q += 3) { const wgt = a[p]; if (wgt) { sm[0] += rgb[q] * wgt; sm[1] += rgb[q + 1] * wgt; sm[2] += rgb[q + 2] * wgt; sn += wgt; } }
  if (tn && sn) {
    const gain = [0, 1, 2].map((c) => Math.pow(Math.min(1.4, Math.max(0.7, (tm[c] / tn) / Math.max(1, sm[c] / sn))), 0.35));
    for (let q = 0; q < rgb.length; q += 3) for (let c = 0; c < 3; c++) rgb[q + c] = Math.min(255, Math.round(rgb[q + c] * gain[c]));
  }

  const rgba = Buffer.alloc(nw * nh * 4);
  for (let p = 0, q = 0, o = 0; p < a.length; p++, q += 3, o += 4) { rgba[o] = rgb[q]; rgba[o + 1] = rgb[q + 1]; rgba[o + 2] = rgb[q + 2]; rgba[o + 3] = a[p]; }
  const layers: OverlayOptions[] = [];
  if (step.shadow) {
    const rx = Math.round(nw * 0.42), ry = Math.max(3, Math.round(nw * 0.07)), blur = Math.max(2, Math.round(ry * 0.6));
    const cx = left + nw / 2, cy = Math.min(ver.h - ry, top + nh - ry * 0.4);
    layers.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${ver.w}" height="${ver.h}"><defs><filter id="b" x="-50%" y="-200%" width="200%" height="500%"><feGaussianBlur stdDeviation="${blur}"/></filter></defs><ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="#000" opacity="0.38" filter="url(#b)"/></svg>`), left: 0, top: 0 });
  }
  layers.push({ input: await rawPng(rgba, nw, nh, 4), left, top });
  let out = sharp(await sharp(base, { raw: { width: ver.w, height: ver.h, channels: 3 } }).composite(layers).png({ compressionLevel: 1 }).toBuffer());
  if (ver.alpha) {
    const alpha = await sharp(file, { limitInputPixels: MAX_PIXELS }).extractChannel('alpha').toColourspace('b-w').raw().toBuffer();
    out = out.joinChannel(alpha, { raw: { width: ver.w, height: ver.h, channels: 1 } });
  }
  const bin = Buffer.alloc(ver.w * ver.h);
  for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) if (a[y * nw + x] > 128) bin[(top + y) * ver.w + left + x] = 255;
  return { version: await addVersion(job.doc, out, 'Ghép chủ thể từ ảnh kèm'), bin, w: ver.w, h: ver.h };
}

/** "background": giữ chủ thể, thay nền — bằng ảnh kèm, hoặc vẽ theo mô tả. */
async function autoBackground(job: Job, getBase: GetBase, step: AutoStep, v: number, tag: string): Promise<{ version: VersionView; bin: Buffer | null; w: number; h: number }> {
  const { ver, file } = await versionOf(job.doc, v);
  job.stage = 'Tách chủ thể khỏi nền';
  const matte = await subjectMatte(job, getBase, job.doc, v, `${tag}m`);
  const bin = Buffer.alloc(matte.length);
  let on = 0;
  for (let i = 0; i < matte.length; i++) if (matte[i] > 128) { bin[i] = 255; on++; }
  const cov = on / matte.length;
  if (cov < 0.003) throw new Error('Không thấy chủ thể nào để giữ lại — ảnh này thay nền tự động không được.');
  if (cov > 0.97) throw new Error('Chủ thể chiếm gần hết ảnh, không còn nền để thay.');

  if (step.source === 'attached') {
    const ref = job.ref!;
    const { file: rfile } = await versionOf(ref.doc, ref.v);
    job.stage = 'Đặt chủ thể lên nền mới';
    const a = Buffer.from(matte);
    for (let i = 0; i < a.length; i++) a[i] = Math.min(255, Math.max(0, Math.round((a[i] - 30) * 255 / 195)));
    const subject = await sharp(file, { limitInputPixels: MAX_PIXELS }).removeAlpha()
      .joinChannel(a, { raw: { width: ver.w, height: ver.h, channels: 1 } }).png({ compressionLevel: 1 }).toBuffer();
    const bg = await sharp(rfile, { limitInputPixels: MAX_PIXELS }).removeAlpha().resize(ver.w, ver.h, { fit: 'cover' }).png({ compressionLevel: 1 }).toBuffer();
    const out = sharp(await sharp(bg).composite([{ input: subject, left: 0, top: 0 }]).png({ compressionLevel: 1 }).toBuffer());
    return { version: await addVersion(job.doc, out, 'Thay nền bằng ảnh kèm'), bin, w: ver.w, h: ver.h };
  }
  // Vẽ nền mới: vùng vẽ = mọi thứ NGOÀI chủ thể. Co chủ thể vài pixel để model vẽ
  // đè lên viền nền cũ còn dính quanh tóc / vai (không thì lộ quầng).
  const keep = erode(bin, ver.w, ver.h, Math.max(2, Math.round(Math.sqrt(on) * 0.006)));
  const bgMask = Buffer.alloc(keep.length);
  for (let i = 0; i < keep.length; i++) bgMask[i] = keep[i] ? 0 : 255;
  const mask = await gray(bgMask, ver.w, ver.h).png({ compressionLevel: 1 }).toBuffer();
  const r = await runTask(job, await getBase(), { tool: 'inpaint', v, mask, prompt: step.prompt ?? '', options: {}, tag });
  if (!r.version) throw new Error('Không vẽ được nền mới.');
  return { version: r.version, bin: null, w: ver.w, h: ver.h };
}

async function executeAuto(job: Job): Promise<void> {
  const steps = job.auto!;
  const getBase = async (): Promise<string> => {
    if (!job.base) {
      job.stage = 'Khởi động engine (lần đầu mất chừng nửa phút)…';
      job.base = await ensureRunning();
    }
    return job.base;
  };
  const notes: string[] = [];
  let v = job.v;
  for (const [i, step] of steps.entries()) {
    if (job.cancel) throw new Error('__cancelled');
    const def = TOOLS.find((t) => t.id === step.tool);
    const name = def?.label ?? AUTO_LABELS[step.tool] ?? step.tool;
    job.stagePrefix = `Bước ${i + 1}/${steps.length} · ${name}`;
    job.status = 'running';
    job.progress = null;
    const tag = `${job.id}-s${i}`;
    let version: VersionView | null;
    try {
      if (step.tool === 'adjust') {
        job.stage = 'Áp chỉnh màu';
        version = await basicApply(job.doc, v, { type: 'adjust', ...step.adjust });
      } else if (step.tool === 'insert' || step.tool === 'background') {
        const r = step.tool === 'insert' ? await autoInsert(job, getBase, step, v, tag) : await autoBackground(job, getBase, step, v, tag);
        version = r.version;
        if (r.bin) {
          // Bản ghép thô là một phiên bản riêng: hoà mép mà xấu đi thì lùi lại một bước là xong.
          job.versions.push(version);
          job.version = version;
          const blended = await blendEdge(job, getBase, version.v, r.bin, r.w, r.h, step.prompt ?? '', `${tag}e`).catch((e: Error) => {
            if (e.message === '__cancelled') throw e;
            notes.push(`${name}: chưa hoà được mép (${e.message})`);
            return null;
          });
          if (blended) { v = version.v; version = blended; } else { job.versions.pop(); }
        }
      } else if (step.tool === 'cutout' || step.tool === 'upscale') {
        const options: RunOptions = step.tool === 'cutout' ? { background: step.background ?? 'transparent' }
          : { scale: step.scale ?? 2, quality: hardware().device === 'cuda' ? 'best' : 'fast' };
        version = (await runTask(job, await getBase(), { tool: step.tool, v, mask: null, prompt: '', options, tag })).version;
      } else {
        const region = await autoRegion(job, getBase, step, v, tag);
        notes.push(`${def?.label ?? step.tool}: ${region.how}`);
        const options: RunOptions = step.tool === 'harmonize' ? { strength: step.strength ?? 0.4 } : {};
        version = (await runTask(job, await getBase(), { tool: step.tool, v, mask: region.mask, prompt: step.prompt ?? '', options, tag })).version;
      }
    } catch (e) {
      // Bước sau hỏng: các bước trước ĐÃ thành phiên bản — giữ lại, báo rõ dừng ở đâu.
      if ((e as Error).message === '__cancelled' || job.cancel || job.versions.length === 0) throw e;
      job.note = `Dừng ở bước ${i + 1}/${steps.length} (${name}): ${(e as Error).message}`;
      job.stagePrefix = '';
      return;
    }
    if (!version) throw new Error('Bước không trả về ảnh.');
    job.versions.push(version);
    job.version = version;
    v = version.v;
  }
  job.stagePrefix = '';
  job.note = notes.length ? notes.join(' · ') : null;
}

/** Đường dẫn file meta — cho script kiểm tra. */
export const _workDir = (): string => WORK_DIR;
export const _readVersion = async (id: string, v: number): Promise<Buffer> => readFileSync((await versionOf(id, v)).file);
