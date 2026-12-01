// Engine chỉnh ảnh (ComfyUI) — vòng đời tiến trình + model. Phía server.
//
// NGUYÊN TẮC: engine KHÔNG chạy cùng app. Nó chỉ được spawn khi một công cụ AI
// của tab Ảnh thực sự được bấm (ensureRunning), và tự tắt sau IDLE_STOP_MS
// không có việc — torch + model chiếm vài GB RAM, máy 16 GB đang mở Zalo không
// gánh nổi một engine nằm chờ.
//
// HAI MÁY, MỘT CODE: lúc cài (scripts/image-engine-setup.cjs) máy tự dò GPU và
// ghi vào data/comfyui/.devbox-engine.json. Có NVIDIA → torch CUDA; không →
// `--cpu`. File trạng thái đó là nguồn sự thật cho `device` ở mọi chỗ khác.
//
// Tiến trình con sống qua HMR của `next dev` nhờ giữ trong globalThis; còn khi
// CẢ server khởi động lại thì nhận lại (adopt) engine cũ qua file .devbox-run
// thay vì bỏ mồ côi một python 3 GB rồi spawn thêm cái nữa.

import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  MODELS, PACKS, TOOLS, packBytes, packModels,
  type Device, type EnginePhase, type EngineView, type GpuInfo, type ModelKey, type PackDef, type PackId, type PackView, type ToolId,
} from './image';

const ROOT = process.cwd();
export const ENGINE_DIR = path.join(ROOT, 'data', 'comfyui');
const WIN = process.platform === 'win32';
const PY = WIN ? path.join(ENGINE_DIR, '.venv', 'Scripts', 'python.exe') : path.join(ENGINE_DIR, '.venv', 'bin', 'python');
const STATE_FILE = path.join(ENGINE_DIR, '.devbox-engine.json');
const RUN_FILE = path.join(ENGINE_DIR, '.devbox-run.json');
const PATHS_YAML = path.join(ENGINE_DIR, '.devbox-paths.yaml');
const SETUP = path.join(ROOT, 'scripts', 'image-engine-setup.cjs');
const NODES_BASE = path.join(ROOT, 'comfy');

const IDLE_STOP_MS = Math.max(1, Number(process.env.IMAGE_ENGINE_IDLE_MIN) || 10) * 60_000;
/** Rảnh chừng này thì bảo engine nhả model khỏi RAM (vẫn chạy, bật lại nhanh). */
const IDLE_FREE_MS = 90_000;
const START_TIMEOUT_MS = 300_000;
const LOG_KEEP = 200;

interface Download { pack: PackId; done: number; total: number; file: string; bytesPerSec: number; abort: AbortController }

interface Store {
  child: ChildProcess | null;
  /** pid của engine đang dùng — kể cả engine nhận lại, khi đó child = null. */
  pid: number;
  port: number;
  phase: EnginePhase;
  error: string | null;
  log: string[];
  starting: Promise<string> | null;
  installer: ChildProcess | null;
  busy: number;
  lastUse: number;
  freed: boolean;
  timer: NodeJS.Timeout | null;
  downloads: Map<PackId, Download>;
  packErrors: Map<PackId, string>;
  gpu: GpuInfo | null | undefined;
}

const g = globalThis as typeof globalThis & { __imageEngine?: Store };
const store = (): Store => (g.__imageEngine ??= {
  child: null, pid: 0, port: 0, phase: 'stopped', error: null, log: [], starting: null, installer: null,
  busy: 0, lastUse: 0, freed: true, timer: null, downloads: new Map(), packErrors: new Map(), gpu: undefined,
});

function pushLog(text: string): void {
  const s = store();
  // eslint-disable-next-line no-control-regex
  for (const raw of text.split(/\r?\n|\r/)) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, '').trimEnd();
    if (line.trim()) s.log.push(line);
  }
  if (s.log.length > LOG_KEEP) s.log.splice(0, s.log.length - LOG_KEEP);
}

// ── Cài đặt + phần cứng ──────────────────────────────────────────────────────

interface EngineState {
  tag: string; torch: Device; gpu: GpuInfo | null; installedAt: string;
  /** Bản torch đã cài ('cu126' | 'cu130' | 'cpu') — state cũ không có. */
  torchIndex?: string;
  /** Vì sao máy có card mà trình cài phải lùi về CPU (không bản CUDA nào chạy được). */
  torchNote?: string | null;
}

function readState(): EngineState | null {
  try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')) as EngineState; } catch { return null; }
}

export const isInstalled = (): boolean => !!readState() && existsSync(PY) && existsSync(path.join(ENGINE_DIR, 'main.py'));

/** GPU NVIDIA của máy (card nhiều VRAM nhất) — hỏi nvidia-smi một lần rồi nhớ. */
function detectGpu(): GpuInfo | null {
  const s = store();
  if (s.gpu !== undefined) return s.gpu;
  try {
    const r = spawnSync('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
      { windowsHide: true, timeout: 15_000, encoding: 'utf8' });
    const cards = r.status === 0
      ? r.stdout.split(/\r?\n/).map((l) => l.split(',').map((x) => x.trim())).filter((p) => p.length >= 2 && Number(p[1]) > 0)
        .map(([name, mb]) => ({ name, vramMb: Number(mb) }))
      : [];
    s.gpu = cards.sort((a, b) => b.vramMb - a.vramMb)[0] ?? null;
  } catch { s.gpu = null; }
  return s.gpu;
}

/** Thiết bị engine THỰC SỰ dùng: theo bản torch đã cài, không theo "máy có card". */
export function hardware(): { device: Device; gpu: GpuInfo | null } {
  const gpu = detectGpu();
  const st = readState();
  const device: Device = st ? (st.torch === 'cuda' && gpu ? 'cuda' : 'cpu') : gpu ? 'cuda' : 'cpu';
  return { device, gpu };
}

export function installStart(): void {
  const s = store();
  if (s.installer) return;
  if (s.child || s.pid) throw new Error('Engine đang chạy — dừng engine trước khi cài lại.');
  s.log = [];
  s.error = null;
  s.phase = 'installing';
  // Server desktop chạy bằng Electron-làm-Node → tiến trình con cũng phải mang
  // ELECTRON_RUN_AS_NODE, không thì nó mở thêm một cửa sổ app.
  const child = spawn(process.execPath, [SETUP], {
    cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  s.installer = child;
  child.stdout?.on('data', (d: Buffer) => pushLog(d.toString('utf8')));
  child.stderr?.on('data', (d: Buffer) => pushLog(d.toString('utf8')));
  const end = (err: string | null) => {
    if (s.installer !== child) return;
    s.installer = null;
    s.gpu = undefined; // dò lại: có thể vừa cắm card / cài driver
    s.error = err;
    s.phase = err ? 'error' : 'stopped';
  };
  child.on('error', (e) => end(`Không chạy được trình cài đặt: ${e.message}`));
  child.on('exit', (code) => end(code === 0 ? null : 'Cài engine thất bại — xem log bên dưới.'));
}

// ── Model ────────────────────────────────────────────────────────────────────

const modelPath = (k: ModelKey): string => path.join(ENGINE_DIR, 'models', MODELS[k].dir, MODELS[k].file);

/** Có file VÀ đúng dung lượng — file tải dở nằm ở .part nên không lẫn vào đây. */
function haveModel(k: ModelKey): boolean {
  try { return statSync(modelPath(k)).size === MODELS[k].bytes; } catch { return false; }
}

export const packReady = (id: PackId): boolean => packModels(PACKS.find((p) => p.id === id)!, hardware().device).every(haveModel);

function packLock(p: PackDef): string | null {
  if (!p.minVramMb) return null;
  const { device, gpu } = hardware();
  if (!gpu) return 'Cần GPU NVIDIA — máy này không có, engine chạy bằng CPU.';
  if (device !== 'cuda') {
    // Trình cài đã thử CUDA và thua → "Cài lại" ngay không giúp gì, phải cập nhật driver trước.
    return readState()?.torchNote
      ? 'GPU của máy không chạy được torch CUDA (thường do driver NVIDIA cũ) — engine đang dùng CPU. Cập nhật driver rồi bấm "Cài lại".'
      : 'Máy có GPU nhưng engine đang cài bản CPU — bấm "Cài lại engine".';
  }
  if (gpu.vramMb < p.minVramMb) {
    return `Cần GPU từ ${Math.round(p.minVramMb / 1000)} GB VRAM — ${gpu.name} có ${(gpu.vramMb / 1024).toFixed(0)} GB.`
      + (p.id === 'edit' ? ' Trên máy này hãy gõ yêu cầu vào ô Trợ lý rồi bấm "Làm giúp": trợ lý lập các bước và tự chạy bằng các công cụ nhỏ.' : '');
  }
  return null;
}

async function downloadOne(k: ModelKey, dl: Download): Promise<void> {
  const def = MODELS[k];
  const dest = modelPath(k);
  if (haveModel(k)) { dl.done += def.bytes; return; }
  mkdirSync(path.dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  let have = 0;
  try { have = statSync(part).size; } catch { /* chưa tải lần nào */ }
  if (have > def.bytes) { rmSync(part, { force: true }); have = 0; }
  dl.file = def.label;
  const base = dl.done;
  if (have < def.bytes) {
    const res = await fetch(def.url, {
      signal: dl.abort.signal, redirect: 'follow',
      headers: { 'user-agent': 'devbox-image', ...(have ? { range: `bytes=${have}-` } : {}) },
    });
    // Xin tải tiếp mà máy chủ trả 200 (không hỗ trợ Range) → tải lại từ đầu.
    if (have && res.status === 200) have = 0;
    else if (!res.ok) throw new Error(`${def.file}: máy chủ trả HTTP ${res.status}`);
    if (!res.body) throw new Error(`${def.file}: phản hồi rỗng`);
    let got = have;
    let mark = Date.now();
    let markBytes = got;
    const src = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream<Uint8Array>);
    src.on('data', (c: Buffer) => {
      got += c.length;
      dl.done = base + got;
      const now = Date.now();
      if (now - mark >= 1000) { dl.bytesPerSec = ((got - markBytes) * 1000) / (now - mark); mark = now; markBytes = got; }
    });
    await pipeline(src, createWriteStream(part, { flags: have ? 'a' : 'w' }));
  }
  const size = statSync(part).size;
  if (size !== def.bytes) {
    rmSync(part, { force: true });
    throw new Error(`${def.file}: tải về ${size} byte, cần ${def.bytes} — file trên máy chủ đã đổi?`);
  }
  renameSync(part, dest);
  dl.done = base + def.bytes;
}

export function packDownload(id: unknown): void {
  const pack = PACKS.find((p) => p.id === id);
  if (!pack) throw new Error(`pack: ${PACKS.map((p) => p.id).join(' | ')}`);
  if (!isInstalled()) throw new Error('Cài engine trước đã.');
  const lock = packLock(pack);
  if (lock) throw new Error(lock);
  const s = store();
  if (s.downloads.has(pack.id) || packReady(pack.id)) return;
  const { device } = hardware();
  const dl: Download = { pack: pack.id, done: 0, total: packBytes(pack, device), file: '', bytesPerSec: 0, abort: new AbortController() };
  s.downloads.set(pack.id, dl);
  s.packErrors.delete(pack.id);
  void (async () => {
    try {
      for (const k of packModels(pack, device)) await downloadOne(k, dl);
    } catch (e) {
      if (!dl.abort.signal.aborted) {
        const msg = (e as Error).message;
        s.packErrors.set(pack.id, /fetch failed|ENOTFOUND|ECONNRESET|ETIMEDOUT|terminated/i.test(msg)
          ? `Mất kết nối khi tải (${msg}) — bấm tải lại để tải tiếp từ chỗ dừng.` : msg);
      }
    } finally {
      s.downloads.delete(pack.id);
    }
  })();
}

/** Tạm dừng — phần đã tải nằm ở .part, lần sau tải tiếp. */
export function packCancel(id: unknown): void {
  store().downloads.get(id as PackId)?.abort.abort();
}

// ── Tiến trình engine ────────────────────────────────────────────────────────

const base = (): string => `http://127.0.0.1:${store().port}`;

async function alive(port: number, timeoutMs = 2500): Promise<boolean> {
  if (!port) return false;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/system_stats`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return false;
    const j = await r.json() as { system?: { comfyui_version?: string } };
    return !!j.system?.comfyui_version;
  } catch { return false; }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

function killTree(pid: number): Promise<void> {
  if (!pid) return Promise.resolve();
  return new Promise((resolve) => {
    if (WIN) execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    else { try { process.kill(pid, 'SIGTERM'); } catch { /* đã chết */ } resolve(); }
  });
}

function armIdleTimer(): void {
  const s = store();
  if (s.timer) return;
  s.timer = setInterval(() => {
    if (s.phase !== 'running' || s.busy > 0) return;
    const idle = Date.now() - s.lastUse;
    if (idle > IDLE_STOP_MS) {
      pushLog(`Engine rảnh ${Math.round(idle / 60_000)} phút — tự tắt để trả RAM.`);
      void stopEngine();
    } else if (idle > IDLE_FREE_MS && !s.freed) {
      s.freed = true;
      void fetch(`${base()}/free`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ unload_models: true, free_memory: true }), signal: AbortSignal.timeout(10_000),
      }).catch(() => { /* engine vừa tắt */ });
    }
  }, 20_000);
  s.timer.unref?.();
}

async function start(): Promise<string> {
  const s = store();
  if (!isInstalled()) throw new Error('Chưa cài engine chỉnh ảnh — bấm "Cài engine" trong tab Ảnh.');
  if (s.installer) throw new Error('Đang cài engine — chờ xong đã.');

  // Engine của lần chạy server trước còn sống → dùng lại.
  try {
    const prev = JSON.parse(readFileSync(RUN_FILE, 'utf8')) as { pid: number; port: number };
    if (await alive(prev.port)) {
      s.pid = prev.pid; s.port = prev.port; s.child = null; s.phase = 'running'; s.error = null;
      s.lastUse = Date.now(); s.freed = false;
      pushLog(`Dùng lại engine đang chạy (cổng ${prev.port}).`);
      armIdleTimer();
      return base();
    }
  } catch { /* không có file / engine cũ đã chết */ }

  s.phase = 'starting';
  s.error = null;
  s.log = [];
  const port = await freePort();
  // Node của DevBox nằm trong repo; ComfyUI nạp qua file paths này (không copy).
  writeFileSync(PATHS_YAML, `devbox:\n  base_path: ${JSON.stringify(NODES_BASE.replace(/\\/g, '/'))}\n  custom_nodes: custom_nodes\n`);
  const { device } = hardware();
  const args = [
    'main.py', '--listen', '127.0.0.1', '--port', String(port), '--disable-auto-launch',
    // Node API trả phí: không dùng, bỏ đi cho khởi động nhanh + không gọi ra ngoài.
    '--disable-partner-nodes',
    '--preview-method', 'latent2rgb',
    '--extra-model-paths-config', PATHS_YAML,
    ...(device === 'cpu' ? ['--cpu'] : []),
  ];
  // Ảnh upload của các lượt chạy trước (server chết giữa chừng thì chưa kịp dọn).
  rmSync(path.join(ENGINE_DIR, 'input', 'devbox'), { recursive: true, force: true });
  pushLog(`Khởi động engine (${device === 'cuda' ? 'GPU' : 'CPU'}, cổng ${port})…`);
  const child = spawn(PY, args, {
    cwd: ENGINE_DIR, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', ELECTRON_RUN_AS_NODE: undefined },
  });
  s.child = child; s.pid = child.pid ?? 0; s.port = port;
  // Ưu tiên THẤP hơn app: torch dùng hết mọi nhân, để ưu tiên thường thì server
  // Next (và cả giao diện) bị bỏ đói — poll tiến độ quá hạn, app giật. Hạ ưu
  // tiên không làm engine chậm đi khi máy rảnh, chỉ nhường khi app cần CPU.
  try { if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* không hạ được thì thôi */ }
  child.stdout?.on('data', (d: Buffer) => pushLog(d.toString('utf8')));
  child.stderr?.on('data', (d: Buffer) => pushLog(d.toString('utf8')));
  let exited: string | null = null;
  child.on('error', (e) => { exited = e.message; });
  child.on('exit', (code, signal) => {
    exited = signal ? `tín hiệu ${signal}` : `mã ${code}`;
    if (s.child !== child) return;
    s.child = null; s.pid = 0; s.port = 0;
    rmSync(RUN_FILE, { force: true });
    if (s.phase === 'running' || s.phase === 'starting') {
      // Tự tắt khi rảnh đi qua stopEngine() (đã đặt phase trước) — tới đây là chết ngoài ý muốn.
      s.phase = 'error';
      s.error = `Engine dừng đột ngột (${exited}) — thường là hết RAM. Xem log.`;
    }
  });

  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (exited !== null) throw new Error(`Engine không khởi động được (${exited}). ${s.log.slice(-3).join(' · ')}`);
    if (await alive(port, 1500)) {
      writeFileSync(RUN_FILE, JSON.stringify({ pid: s.pid, port }));
      s.phase = 'running'; s.lastUse = Date.now(); s.freed = false;
      armIdleTimer();
      return base();
    }
    await new Promise((r) => setTimeout(r, 700));
  }
  await killTree(s.pid);
  throw new Error(`Engine không trả lời sau ${START_TIMEOUT_MS / 1000}s.`);
}

/** URL gốc của engine, bật nó lên nếu chưa chạy. */
export async function ensureRunning(): Promise<string> {
  const s = store();
  if (s.phase === 'running' && await alive(s.port)) { s.lastUse = Date.now(); return base(); }
  s.starting ??= start().catch((e: Error) => {
    s.phase = 'error';
    s.error = e.message;
    throw e;
  }).finally(() => { s.starting = null; });
  return s.starting;
}

export async function stopEngine(): Promise<void> {
  const s = store();
  const pid = s.pid;
  s.phase = 'stopped'; s.error = null;
  s.child = null; s.pid = 0; s.port = 0;
  rmSync(RUN_FILE, { force: true });
  await killTree(pid);
}

/** Đánh dấu một việc đang dùng engine — chặn tự-tắt giữa chừng. Gọi hàm trả về khi xong. */
export function hold(): () => void {
  const s = store();
  s.busy += 1; s.freed = false; s.lastUse = Date.now();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    s.busy = Math.max(0, s.busy - 1);
    s.lastUse = Date.now();
  };
}

// ── Trạng thái cho renderer ──────────────────────────────────────────────────

function packViews(): PackView[] {
  const s = store();
  const { device } = hardware();
  return PACKS.map((p) => {
    const dl = s.downloads.get(p.id);
    const models = packModels(p, device);
    return {
      id: p.id, label: p.label, desc: p.desc, bytes: packBytes(p, device), ready: models.every(haveModel), locked: packLock(p),
      download: dl ? { done: dl.done, total: dl.total, file: dl.file, bytesPerSec: dl.bytesPerSec } : null,
      error: s.packErrors.get(p.id) ?? null,
      models: models.map((k) => ({ label: MODELS[k].label, bytes: MODELS[k].bytes, license: MODELS[k].license, have: haveModel(k) })),
    };
  });
}

/** Công cụ dùng được chưa, và nếu chưa thì vì sao. */
export function toolState(id: ToolId, packs = packViews()): { ready: boolean; reason: string | null } {
  if (!isInstalled()) return { ready: false, reason: 'Chưa cài engine.' };
  const tool = TOOLS.find((t) => t.id === id);
  const packId: PackId = tool ? tool.pack : 'select';
  const pack = packs.find((p) => p.id === packId)!;
  const edit = packs.find((p) => p.id === 'edit')!;
  // "Vẽ lại vùng chọn" chạy được bằng Qwen khi máy có gói đó, khỏi cần gói SD 1.5.
  if (id === 'inpaint' && edit.ready && !edit.locked) return { ready: true, reason: null };
  if (pack.locked) return { ready: false, reason: pack.locked };
  if (!pack.ready) return { ready: false, reason: `Cần tải gói "${pack.label}" (${(pack.bytes / 1e9).toFixed(1)} GB).` };
  return { ready: true, reason: null };
}

export function engineView(): EngineView {
  const s = store();
  const st = readState();
  const { device, gpu } = hardware();
  const packs = packViews();
  const installed = isInstalled();
  const phase: EnginePhase = s.installer ? 'installing' : !installed ? (s.phase === 'error' ? 'error' : 'absent') : s.phase;
  return {
    phase, error: s.error, device, gpu, tag: st?.tag ?? null, log: s.log.slice(-60), packs,
    tools: ([...TOOLS.map((t) => t.id), 'select'] as ToolId[]).map((id) => ({ id, ...toolState(id, packs) })),
    busy: s.busy > 0, idleStopMin: Math.round(IDLE_STOP_MS / 60_000),
  };
}
