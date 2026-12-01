#!/usr/bin/env node
// Cài engine chỉnh ảnh (ComfyUI) cho tab Ảnh — chạy được từ CLI (`npm run
// image:setup`) lẫn từ nút "Cài engine" trong app (lib/imageEngine.ts spawn file
// này và đọc log từng dòng).
//
// Làm gì, theo thứ tự — bước nào xong rồi thì bỏ qua, nên chạy lại là an toàn:
//   1. clone ComfyUI đúng tag đã ghim vào data/comfyui (đã gitignore)
//   2. tạo venv Python 3.12 bằng uv (uv tự tải Python — máy không cần cài sẵn)
//   3. cài torch THEO PHẦN CỨNG: có GPU NVIDIA → bản CUDA hợp đời card (cu126
//      cho GTX 10 trở về trước, cu130 cho RTX 20+), chạy thử một phép tính CUDA
//      thật, hỏng thì thử bản còn lại rồi mới lùi về CPU; không có card → CPU
//   4. cài requirements của ComfyUI
//   5. ghi data/comfyui/.devbox-engine.json (tag, torch, torchIndex, lý do nếu
//      phải lùi về CPU, thời điểm)
//
// Model KHÔNG tải ở đây — tab Ảnh tải từng gói khi người dùng bấm (có tiến độ,
// tạm dừng được). Xem lib/imageModels.ts.
//
// CHỈ dùng module có sẵn của Node: file này chạy trước khi có gì khác, và chạy
// cả bằng Electron-làm-Node.

const { spawnSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');

// GHIM PHIÊN BẢN. Workflow trong lib/imageWorkflows.ts gọi node theo tên — lên
// tag mới phải chạy `npm run check:image` (đối chiếu /object_info) rồi mới đổi.
const COMFY_TAG = 'v0.46.4';
const COMFY_REPO = 'https://github.com/comfy-org/comfyui';
const PYTHON = '3.12';
// Index torch theo README của ComfyUI ở tag trên: cu130 CHỈ cho RTX 20 trở lên,
// GTX 10 và cũ hơn phải dùng cu126 (và ngược lại, đừng dùng cu126 cho card 20+).
// Cài nhầm thì torch vẫn import được nhưng GPU không dùng được — xem cudaSmoke().
const TORCH_INDEX = {
  cu130: 'https://download.pytorch.org/whl/cu130',
  cu126: 'https://download.pytorch.org/whl/cu126',
  cpu: 'https://download.pytorch.org/whl/cpu',
};
const UV_VERSION = '0.13.10';

const ROOT = path.resolve(__dirname, '..');
const ENGINE = path.join(ROOT, 'data', 'comfyui');
const TOOLS = path.join(ROOT, 'data', 'image-tools');
const WIN = process.platform === 'win32';
const PY = WIN ? path.join(ENGINE, '.venv', 'Scripts', 'python.exe') : path.join(ENGINE, '.venv', 'bin', 'python');
const STATE = path.join(ENGINE, '.devbox-engine.json');

const log = (s) => process.stdout.write(`${s}\n`);
const step = (s) => log(`\n▶ ${s}`);

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    // uv / git in tiến độ bằng \r — tách cả \r để log trong app không dồn một dòng.
    const pipe = (buf) => String(buf).split(/\r?\n|\r/).forEach((l) => { if (l.trim()) log(`  ${l.trimEnd()}`); });
    child.stdout.on('data', pipe);
    child.stderr.on('data', pipe);
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} ${args[0] ?? ''} thoát với mã ${code}`))));
  });
}

const has = (cmd, args = ['--version']) => {
  try { return spawnSync(cmd, args, { windowsHide: true, timeout: 15000 }).status === 0; } catch { return false; }
};

/** GPU NVIDIA: { name, vramMb, driver } của card nhiều VRAM nhất, hoặc null. */
function detectNvidia() {
  try {
    const r = spawnSync('nvidia-smi', ['--query-gpu=name,memory.total,driver_version', '--format=csv,noheader,nounits'],
      { windowsHide: true, timeout: 15000, encoding: 'utf8' });
    if (r.status !== 0) return null;
    const cards = r.stdout.split(/\r?\n/).map((l) => l.split(',').map((s) => s.trim())).filter((p) => p.length >= 2 && Number(p[1]) > 0)
      .map(([name, mb, driver]) => ({ name, vramMb: Number(mb), driver: driver || '' }));
    return cards.sort((a, b) => b.vramMb - a.vramMb)[0] ?? null;
  } catch { return null; }
}

// Card đời Pascal trở về trước (và Maxwell/Kepler) → cu126. GTX 16xx là Turing,
// cùng đời RTX 20 nên đi cu130. Đoán theo tên chỉ để chọn index THỬ TRƯỚC —
// cudaSmoke() mới là thứ quyết định, đoán sai thì index còn lại được thử tiếp.
const OLD_CARD = /\bgtx\s*(?:10|9|7|6)\d{2}\b|\bgt\s*\d{3,4}\b|\bmx\s*[1-3]\d0\b|\bquadro\s*[pmk]\d|\btitan\s*(?:x|z|black)|\btesla\s*[kmp]\d/i;
const pickCudaIndex = (name) => (OLD_CARD.test(name) ? 'cu126' : 'cu130');

// `torch.cuda.is_available()` chưa đủ: sai bản CUDA / driver cũ có khi vẫn trả
// True rồi mới hỏng ở phép tính đầu tiên. Chạy một conv thật trên card.
const CUDA_SMOKE = `
import json, torch
r = {"torch": torch.__version__, "ok": False}
try:
    if not torch.cuda.is_available():
        raise RuntimeError("torch.cuda.is_available() = False")
    d = torch.device("cuda:0")
    x = torch.zeros(1, device=d) + 1
    conv = torch.nn.Conv2d(3, 8, 3, padding=1).to(d)
    y = conv(torch.rand(1, 3, 64, 64, device=d))
    torch.cuda.synchronize()
    r["ok"] = bool(torch.isfinite(y).all().item()) and float(x.item()) == 1.0
    if not r["ok"]:
        r["error"] = "phép tính trên GPU ra kết quả sai"
except Exception as e:
    r["error"] = (type(e).__name__ + ": " + str(e))[:300]
print("DEVBOX_CUDA " + json.dumps(r))
`;

/** Thử CUDA bằng torch ĐANG cài trong venv → { ok, torch, index, error }. */
function cudaSmoke() {
  let r;
  try {
    r = spawnSync(PY, ['-c', CUDA_SMOKE], { cwd: ENGINE, windowsHide: true, timeout: 180000, encoding: 'utf8' });
  } catch (e) {
    return { ok: false, torch: '', index: '', error: e.message };
  }
  const line = String(r.stdout || '').split(/\r?\n/).find((l) => l.startsWith('DEVBOX_CUDA '));
  if (!line) {
    const tail = String(r.stderr || r.error?.message || '').trim().split(/\r?\n/).pop() || `python thoát với mã ${r.status}`;
    return { ok: false, torch: '', index: '', error: tail.slice(0, 300) };
  }
  const out = JSON.parse(line.slice('DEVBOX_CUDA '.length));
  // Lý do thật thường nằm ở cảnh báo của torch ("likely using older driver"…).
  if (!out.ok) {
    const warn = String(r.stderr || '').split(/\r?\n/).find((l) => /UserWarning|Error/.test(l));
    if (warn) out.error = `${out.error || ''} — ${warn.replace(/^.*?UserWarning:\s*/, '').trim()}`.slice(0, 400);
  }
  out.index = (/\+(cu\d+|cpu)\b/.exec(out.torch || '') || [])[1] || '';
  return out;
}

function download(url, dest, redirects = 5) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'user-agent': 'devbox-setup' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        return resolve(download(new URL(res.headers.location, url).toString(), dest, redirects - 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`Tải ${url} → HTTP ${res.statusCode}`)); }
      const out = fs.createWriteStream(dest);
      res.pipe(out);
      out.on('finish', () => out.close(() => resolve()));
      out.on('error', reject);
    }).on('error', reject);
  });
}

/** Đường dẫn uv dùng được: của máy, hoặc bản tải riêng vào data/image-tools. */
async function ensureUv() {
  if (has('uv')) return 'uv';
  const local = path.join(TOOLS, WIN ? 'uv.exe' : 'uv');
  if (fs.existsSync(local) && has(local)) return local;
  if (!WIN) throw new Error('Chưa có uv. Cài bằng: curl -LsSf https://astral.sh/uv/install.sh | sh  — rồi chạy lại.');
  step(`Máy chưa có uv — tải bản riêng ${UV_VERSION} vào data/image-tools (không cài vào hệ thống)`);
  fs.mkdirSync(TOOLS, { recursive: true });
  const zip = path.join(TOOLS, 'uv.zip');
  await download(`https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-x86_64-pc-windows-msvc.zip`, zip);
  await run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${TOOLS.replace(/'/g, "''")}' -Force`]);
  fs.rmSync(zip, { force: true });
  if (!has(local)) throw new Error('Tải uv xong nhưng không chạy được — cài tay: winget install astral-sh.uv');
  return local;
}

async function main() {
  const force = process.argv.includes('--force');
  if (!has('git')) throw new Error('Chưa có git trong PATH.');

  // 1 ── mã nguồn
  if (!fs.existsSync(path.join(ENGINE, 'main.py'))) {
    step(`Tải ComfyUI ${COMFY_TAG}`);
    fs.mkdirSync(path.dirname(ENGINE), { recursive: true });
    await run('git', ['-c', 'advice.detachedHead=false', 'clone', '--depth', '1', '--branch', COMFY_TAG, COMFY_REPO, ENGINE]);
  } else {
    const cur = spawnSync('git', ['-C', ENGINE, 'describe', '--tags', '--always'], { encoding: 'utf8', windowsHide: true }).stdout.trim();
    if (cur !== COMFY_TAG) {
      step(`Đổi ComfyUI ${cur || '?'} → ${COMFY_TAG}`);
      await run('git', ['-C', ENGINE, 'fetch', '--depth', '1', 'origin', `refs/tags/${COMFY_TAG}:refs/tags/${COMFY_TAG}`]);
      await run('git', ['-C', ENGINE, '-c', 'advice.detachedHead=false', 'checkout', '--force', COMFY_TAG]);
    } else {
      log(`✓ ComfyUI ${COMFY_TAG} đã có`);
    }
  }

  // 2 ── venv
  const uv = await ensureUv();
  if (!fs.existsSync(PY)) {
    step(`Tạo môi trường Python ${PYTHON}`);
    await run(uv, ['venv', path.join(ENGINE, '.venv'), '--python', PYTHON]);
  } else {
    log('✓ Môi trường Python đã có');
  }

  // 3 ── torch theo phần cứng
  const gpu = detectNvidia();
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { /* chưa cài lần nào */ }
  const pip = (args) => run(uv, ['pip', 'install', '--link-mode=copy', '--python', PY, ...args]);
  // Đổi cpu ↔ cuda ↔ bản CUDA khác (cắm thêm card, chuyển ổ sang máy khác) phải cài đè.
  const installTorch = (index) => pip(['--reinstall-package', 'torch', '--reinstall-package', 'torchvision',
    'torch', 'torchvision', '--index-url', TORCH_INDEX[index]]);

  let torch = 'cpu';        // thiết bị engine sẽ dùng — lib/imageEngine.ts hardware() đọc cái này
  let torchIndex = 'cpu';
  let torchNote = null;     // vì sao máy có card mà vẫn chạy CPU
  let torchChanged = false;

  if (!gpu) {
    log('✓ Không thấy GPU NVIDIA → torch CPU (công cụ nặng sẽ bị khoá, công cụ nhẹ vẫn chạy)');
    if (force || prev?.torch !== 'cpu') {
      step('Cài torch (cpu)');
      await installTorch('cpu');
      torchChanged = true;
    } else {
      log('✓ torch (cpu) đã cài');
    }
  } else {
    const first = pickCudaIndex(gpu.name);
    log(`✓ GPU: ${gpu.name} — ${Math.round(gpu.vramMb / 1024)} GB VRAM · driver ${gpu.driver || '?'} → torch CUDA (thử ${first} trước)`);
    const failed = new Map(); // index → lý do
    let ok = false;
    // Bản đang cài chạy được CUDA thật thì giữ — kể cả state cũ chưa ghi torchIndex.
    if (!force && prev?.torch === 'cuda') {
      const t = cudaSmoke();
      if (t.ok) {
        ok = true;
        torchIndex = t.index || prev.torchIndex || first;
        log(`✓ torch ${t.torch} đã cài, chạy được trên GPU`);
      } else {
        if (t.index) failed.set(t.index, t.error);
        log(`✗ torch ${t.torch || 'đang cài'} KHÔNG dùng được GPU: ${t.error}`);
      }
    }
    for (const index of [first, first === 'cu126' ? 'cu130' : 'cu126']) {
      if (ok || failed.has(index)) continue;
      step(`Cài torch (${index}) — bản CUDA nặng ~2.5 GB, có thể mất vài phút`);
      await installTorch(index);
      torchChanged = true;
      const t = cudaSmoke();
      if (t.ok) {
        ok = true;
        torchIndex = index;
        log(`✓ torch ${t.torch} chạy được trên GPU`);
      } else {
        failed.set(index, t.error);
        log(`✗ torch ${index} KHÔNG dùng được GPU: ${t.error}`);
      }
    }
    if (ok) {
      torch = 'cuda';
    } else {
      torchNote = `${gpu.name} (driver ${gpu.driver || '?'}) không chạy được torch CUDA — `
        + [...failed].map(([i, why]) => `${i}: ${why}`).join(' · ');
      step('Không bản torch CUDA nào chạy được trên card này → cài torch CPU');
      log('  Thường do driver NVIDIA quá cũ — cập nhật driver rồi bấm "Cài lại".');
      await installTorch('cpu');
      torchChanged = true;
    }
  }

  // 4 ── requirements của ComfyUI
  if (force || prev?.tag !== COMFY_TAG || torchChanged) {
    step('Cài thư viện của ComfyUI');
    // torch đã cài đúng bản ở trên; requirements chỉ ghi "torch" trần nên uv giữ nguyên.
    await pip(['-r', path.join(ENGINE, 'requirements.txt')]);
  } else {
    log('✓ Thư viện ComfyUI đã cài');
  }

  // 5 ── kiểm + ghi trạng thái
  step('Kiểm tra');
  await run(PY, ['-c', 'import torch, spandrel; print("torch", torch.__version__, "| cuda:", torch.cuda.is_available())']);
  fs.writeFileSync(STATE, JSON.stringify({ tag: COMFY_TAG, torch, torchIndex, torchNote, gpu, installedAt: new Date().toISOString() }, null, 2));
  log(torchNote
    ? '\n⚠️ Xong, nhưng engine chạy bằng CPU dù máy có GPU (lý do ở trên). Công cụ nhẹ vẫn dùng được.'
    : '\n✅ Xong. Mở tab Ảnh để tải model và bắt đầu dùng.');
}

main().catch((e) => { log(`\n❌ ${e.message}`); process.exit(1); });
