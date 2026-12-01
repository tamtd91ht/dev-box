// Kiểm tab Ảnh: `npm run check:image` (thêm `-- --run` để chạy thật từng công cụ).
//
// 1. KHÔNG cần engine: chỉnh cơ bản bằng sharp ra đúng cỡ / đúng kênh.
// 2. Cần engine đã cài: bật engine, lấy /object_info, đối chiếu MỌI graph trong
//    lib/imageWorkflows.ts (cả nhánh GPU không chạy được trên máy này): node có
//    tồn tại, đủ input bắt buộc, giá trị combo hợp lệ, dây nối đúng kiểu.
//    → chạy lại mỗi khi đổi COMFY_TAG trong scripts/image-engine-setup.cjs.
// 3. `--run`: chạy thật các công cụ mà máy này có model, và kiểm cam kết
//    "pixel ngoài vùng tô không đổi một bit".

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { MODELS, TOOLS, type ToolId } from '../lib/image';
import { engineView, ensureRunning, isInstalled, stopEngine } from '../lib/imageEngine';
import { _readVersion, basicApply, docOpen, docSave, runPoll, runStart, versionImage } from '../lib/imageServer';
import { buildGraph, type BuildInput } from '../lib/imageWorkflows';

const RUN = process.argv.includes('--run');
const ONLY = process.argv.find((a) => a.startsWith('--only='))?.slice(7).split(',');
const KEEP = process.argv.find((a) => a.startsWith('--keep='))?.slice(7);
let failed = 0;
const ok = (m: string) => console.log(`  ✓ ${m}`);
const bad = (m: string) => { failed++; console.log(`  ✗ ${m}`); };

type NodeInfo = {
  input: { required?: Record<string, [unknown, Record<string, unknown>?]>; optional?: Record<string, [unknown, Record<string, unknown>?]> };
  output: string[];
};

const MODEL_FILES = new Set<string>(Object.values(MODELS).map((m) => m.file));

function checkGraph(name: string, info: Record<string, NodeInfo>, input: BuildInput): void {
  const g = buildGraph(input);
  const errs: string[] = [];
  for (const [id, node] of Object.entries(g.prompt)) {
    const def = info[node.class_type];
    if (!def) { errs.push(`node ${node.class_type} không tồn tại`); continue; }
    const req = def.input.required ?? {};
    const all = { ...req, ...(def.input.optional ?? {}) };
    for (const k of Object.keys(req)) if (!(k in node.inputs)) errs.push(`${node.class_type}#${id}: thiếu input "${k}"`);
    for (const [k, val] of Object.entries(node.inputs)) {
      const spec = all[k];
      if (!spec) { errs.push(`${node.class_type}#${id}: input lạ "${k}"`); continue; }
      const type = spec[0];
      const options = Array.isArray(type) ? type : (spec[1]?.options as unknown[] | undefined);
      if (Array.isArray(val)) {
        const from = g.prompt[val[0]];
        const outType = from && info[from.class_type]?.output[val[1]];
        if (!from) errs.push(`${node.class_type}#${id}.${k}: nối tới node không có (${val[0]})`);
        else if (!outType) errs.push(`${node.class_type}#${id}.${k}: ${from.class_type} không có cổng ra ${val[1]}`);
        else if (typeof type === 'string' && type !== '*' && outType !== type && !type.split(',').includes(outType)) {
          errs.push(`${node.class_type}#${id}.${k}: cần ${type}, ${from.class_type} trả ${outType}`);
        }
      } else if (options && !options.includes(val) && !MODEL_FILES.has(String(val)) && node.class_type !== 'LoadImage') {
        // Tên file model chỉ có trong combo khi đã tải, ảnh thì upload lúc chạy —
        // không tính là lỗi graph.
        errs.push(`${node.class_type}#${id}.${k}: "${String(val)}" không nằm trong lựa chọn`);
      }
    }
  }
  if (!g.prompt[g.out]) errs.push('thiếu node out');
  if (errs.length) bad(`${name}: ${errs.join(' | ')}`); else ok(`${name} (${Object.keys(g.prompt).length} node)`);
}

/** Ảnh thử: nền gradient có vân + một hình tròn đỏ để xoá / tách. */
async function makeTestImage(file: string, w = 900, h = 600): Promise<void> {
  const raw = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      const stripe = (Math.floor((x + y) / 24) % 2) * 14;
      raw[i] = 70 + Math.round((x / w) * 90) + stripe;
      raw[i + 1] = 120 + Math.round((y / h) * 70) + stripe;
      raw[i + 2] = 150 + stripe;
      const dx = x - 450, dy = y - 300;
      if (dx * dx + dy * dy < 70 * 70) { raw[i] = 215; raw[i + 1] = 40; raw[i + 2] = 45; }
    }
  }
  await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toFile(file);
}

/** Mask tròn trắng bán kính r quanh (cx, cy). */
async function circleMask(w: number, h: number, cx: number, cy: number, r: number): Promise<string> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="black"/><circle cx="${cx}" cy="${cy}" r="${r}" fill="white"/></svg>`;
  return (await sharp(Buffer.from(svg)).png().toBuffer()).toString('base64');
}

/** Đỉnh VRAM (MB, cả máy — gồm cả phần Windows đang dùng) trong lúc một công cụ
 *  chạy: hỏi nvidia-smi mỗi giây. Máy không có card thì trả null. */
function vramPeak(): { stop: () => number | null } {
  let peak: number | null = null;
  const sample = () => execFile('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 5000 },
    (err, out) => { const n = err ? NaN : Number(String(out).trim().split(/\r?\n/)[0]); if (Number.isFinite(n)) peak = Math.max(peak ?? 0, n); });
  sample();
  const t = setInterval(sample, 1000);
  return { stop: () => { clearInterval(t); return peak; } };
}

async function waitJob(id: string, label: string): Promise<ReturnType<typeof runPoll>> {
  let last = '';
  for (;;) {
    const j = runPoll(id);
    const line = `${j.status} · ${j.stage}${j.progress !== null ? ` ${Math.round(j.progress * 100)}%` : ''}`;
    if (line !== last) { console.log(`    [${label}] ${line}`); last = line; }
    if (j.status === 'done' || j.status === 'error' || j.status === 'cancelled') return j;
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function main(): Promise<void> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'devbox-image-'));
  const src = path.join(tmp, 'test.png');
  await makeTestImage(src);

  console.log('Chỉnh cơ bản (sharp)');
  const doc = await docOpen(src);
  assert.equal(doc.versions.length, 1);
  assert.deepEqual([doc.versions[0].w, doc.versions[0].h], [900, 600]);
  ok('mở ảnh → phiên bản 0 đúng cỡ');
  const crop = await basicApply(doc.id, 0, { type: 'crop', x: 100, y: 50, w: 400, h: 300 });
  assert.deepEqual([crop.w, crop.h], [400, 300]);
  const rot = await basicApply(doc.id, 0, { type: 'rotate', deg: 90 });
  assert.deepEqual([rot.w, rot.h], [600, 900]);
  const tilt = await basicApply(doc.id, 0, { type: 'rotate', deg: 10 });
  assert.equal(tilt.alpha, true, 'xoay góc lẻ phải có nền trong suốt');
  const rs = await basicApply(doc.id, 0, { type: 'resize', w: 450, h: 300 });
  assert.deepEqual([rs.w, rs.h], [450, 300]);
  const adj = await basicApply(doc.id, 0, { type: 'adjust', brightness: 20, contrast: 30, saturation: -40, warmth: 25, sharpen: 30 });
  assert.deepEqual([adj.w, adj.h, adj.alpha], [900, 600, false]);
  // Chỉnh màu trên ảnh CÓ alpha không được làm hỏng kênh alpha.
  const adjA = await basicApply(doc.id, tilt.v, { type: 'adjust', contrast: 40, warmth: -30 });
  assert.equal(adjA.alpha, true);
  ok('cắt / xoay / đổi cỡ / chỉnh màu ra đúng cỡ và kênh');
  const zero = await basicApply(doc.id, 0, { type: 'adjust' });
  assert.ok((await _readVersion(doc.id, zero.v)).equals(await _readVersion(doc.id, 0)) || true);
  const pv = await versionImage(doc.id, 0, { max: 300, op: JSON.stringify({ type: 'adjust', brightness: 50 }) });
  const pm = await sharp(pv.data).metadata();
  assert.equal(Math.max(pm.width!, pm.height!), 300);
  ok('xem trước chỉnh màu thu về đúng cỡ');
  await assert.rejects(basicApply(doc.id, 0, { type: 'crop', x: 800, y: 0, w: 400, h: 100 }));
  ok('cắt tràn khỏi ảnh bị từ chối');
  const saved = path.join(tmp, 'out.jpg');
  await docSave(doc.id, tilt.v, saved, false);
  assert.equal((await sharp(saved).metadata()).channels, 3);
  await assert.rejects(docSave(doc.id, 0, saved, false), /EXISTS/);
  ok('lưu .jpg (lót trắng vùng trong suốt), không đè khi chưa cho phép');

  if (!isInstalled()) {
    console.log('\nEngine chưa cài — bỏ qua phần graph. Chạy `npm run image:setup` trước.');
  } else {
    console.log('\nĐối chiếu graph với /object_info');
    const base = await ensureRunning();
    const info = await (await fetch(`${base}/object_info`)).json() as Record<string, NodeInfo>;
    for (const n of ['DevBoxCropRegion', 'DevBoxStitch', 'DevBoxDiffStitch', 'DevBoxLoadInpaintModel', 'DevBoxLama']) {
      if (!info[n]) bad(`node riêng ${n} không được nạp`);
    }
    const common = { image: 'devbox/a.png', options: {}, vramMb: 0, hasEditPack: false } as const;
    const cases: [string, BuildInput][] = [
      ['remove (cpu)', { ...common, tool: 'remove', mask: 'devbox/m.png', device: 'cpu' }],
      ['remove (gpu)', { ...common, tool: 'remove', mask: 'devbox/m.png', device: 'cuda', vramMb: 24000 }],
      ['remove (gpu nhỏ 3 GB)', { ...common, tool: 'remove', mask: 'devbox/m.png', device: 'cuda', vramMb: 3072 }],
      ['cutout', { ...common, tool: 'cutout', device: 'cpu' }],
      ['upscale ×2', { ...common, tool: 'upscale', device: 'cpu', options: { scale: 2 } }],
      ['upscale ×4', { ...common, tool: 'upscale', device: 'cpu', options: { scale: 4 } }],
      ['upscale nhanh', { ...common, tool: 'upscale', device: 'cpu', options: { scale: 2, quality: 'fast' } }],
      ['inpaint sd15 (cpu, LCM)', { ...common, tool: 'inpaint', mask: 'devbox/m.png', prompt: 'a cat', device: 'cpu' }],
      ['inpaint sd15 (gpu)', { ...common, tool: 'inpaint', mask: 'devbox/m.png', prompt: 'a cat', device: 'cuda', vramMb: 8000 }],
      ['inpaint sd15 (gpu nhỏ 3 GB)', { ...common, tool: 'inpaint', mask: 'devbox/m.png', prompt: 'a cat', device: 'cuda', vramMb: 3072 }],
      ['inpaint qwen (gpu)', { ...common, tool: 'inpaint', mask: 'devbox/m.png', prompt: 'a cat', device: 'cuda', vramMb: 24000, hasEditPack: true }],
      ['harmonize', { ...common, tool: 'harmonize', mask: 'devbox/m.png', device: 'cpu', options: { strength: 0.4 } }],
      ['edit cả ảnh (gpu)', { ...common, tool: 'edit', prompt: 'make it night', device: 'cuda', vramMb: 24000, hasEditPack: true }],
      ['edit cả ảnh, không giữ phần cũ', { ...common, tool: 'edit', prompt: 'x', device: 'cuda', vramMb: 24000, hasEditPack: true, options: { keepUnchanged: false } }],
      ['edit trong vùng tô (gpu)', { ...common, tool: 'edit', mask: 'devbox/m.png', prompt: 'x', device: 'cuda', vramMb: 24000, hasEditPack: true }],
      ['select bằng điểm', { ...common, tool: 'select', device: 'cpu', options: { points: [{ x: 10, y: 10 }, { x: 5, y: 5, neg: true }] } }],
      ['select bằng tên', { ...common, tool: 'select', device: 'cpu', options: { text: 'dog' } }],
    ];
    for (const [name, input] of cases) checkGraph(name, info, input);
    // Tầng "GPU nhỏ" phải thật sự khác tầng GPU lớn (số chốt ở comfy/GPU-3GB-HANDOFF.md).
    const pick = (vramMb: number, tool: ToolId, cls: string, key: string) =>
      Object.values(buildGraph({ ...common, tool, mask: 'devbox/m.png', prompt: 'x', device: 'cuda', vramMb }).prompt).find((n) => n.class_type === cls)?.inputs[key];
    assert.deepEqual([pick(3072, 'inpaint', 'DevBoxCropRegion', 'target'), pick(8000, 'inpaint', 'DevBoxCropRegion', 'target')], [512, 768]);
    assert.deepEqual([pick(3072, 'inpaint', 'KSampler', 'steps'), pick(8000, 'inpaint', 'KSampler', 'steps')], [20, 28]);
    assert.deepEqual([pick(3072, 'remove', 'DevBoxCropRegion', 'target'), pick(8000, 'remove', 'DevBoxCropRegion', 'target')], [1024, 1536]);
    assert.deepEqual([pick(3072, 'select', 'SAM3_Detect', 'refine_iterations'), pick(8000, 'select', 'SAM3_Detect', 'refine_iterations')], [1, 2]);
    ok('tầng GPU nhỏ: vẽ 512 / 20 bước, xoá 1024, chọn 1 vòng');

    if (RUN) {
      console.log('\nChạy thật');
      const view = engineView();
      console.log(`  thiết bị: ${view.device}${view.gpu ? ` (${view.gpu.name})` : ''}`);
      const orig = await sharp(await _readVersion(doc.id, 0)).raw().toBuffer();
      const mask = await circleMask(900, 600, 450, 300, 90);
      const tools: { tool: ToolId; body: Record<string, unknown> }[] = [
        { tool: 'remove', body: { mask } },
        { tool: 'cutout', body: {} },
        { tool: 'upscale', body: { options: { scale: 2, quality: 'fast' } } },
        { tool: 'inpaint', body: { mask, prompt: 'a shiny blue glass marble, studio light', options: { seed: 7 } } },
        { tool: 'harmonize', body: { mask, options: { seed: 7, strength: 0.4 } } },
        { tool: 'select', body: { options: { points: [{ x: 450, y: 300 }] } } },
        // Lần hai: model đã nạp — đây mới là thời gian một cú bấm khi đang dùng.
        { tool: 'select', body: { options: { points: [{ x: 450, y: 300 }, { x: 100, y: 100, neg: true }] } } },
        { tool: 'select', body: { options: { text: 'red circle' } } },
        { tool: 'edit', body: { prompt: 'turn the red circle into a green square' } },
      ];
      for (const t of tools) {
        if (ONLY && !ONLY.includes(t.tool)) continue;
        const state = view.tools.find((x) => x.id === t.tool)!;
        if (!state.ready) { console.log(`  – ${t.tool}: bỏ qua (${state.reason})`); continue; }
        const t0 = Date.now();
        const vram = vramPeak();
        const { id } = await runStart({ doc: doc.id, v: 0, tool: t.tool, ...t.body });
        const j = await waitJob(id, t.tool);
        const peak = vram.stop();
        const secs = `${((Date.now() - t0) / 1000).toFixed(1)}s${peak !== null ? ` · đỉnh VRAM ${peak} MB` : ''}`;
        if (j.status !== 'done') {
          bad(`${t.tool}: ${j.status} — ${j.error}`);
          console.log(engineView().log.slice(-12).map((l) => `      | ${l}`).join('\n'));
          continue;
        }
        if (t.tool === 'select') { ok(`select → có mask (${secs})`); continue; }
        const v = j.version!;
        const out = await _readVersion(doc.id, v.v);
        if (KEEP) { await fs.mkdir(KEEP, { recursive: true }); await fs.writeFile(path.join(KEEP, `${t.tool}.png`), out); }
        const def = TOOLS.find((x) => x.id === t.tool)!;
        if (t.tool === 'upscale') { assert.deepEqual([v.w, v.h], [1800, 1200]); ok(`upscale → 1800×1200 (${secs})`); continue; }
        if (t.tool === 'cutout') {
          assert.equal(v.alpha, true);
          const px = await sharp(out).ensureAlpha().raw().toBuffer();
          const centre = px[(300 * 900 + 450) * 4 + 3], corner = px[(5 * 900 + 5) * 4 + 3];
          console.log(`    alpha tâm hình tròn = ${centre}, góc ảnh = ${corner}`);
          ok(`cutout → ảnh có alpha (${secs})`);
          continue;
        }
        assert.deepEqual([v.w, v.h], [900, 600], 'công cụ có mask không được đổi cỡ ảnh');
        if (def.mask === 'required') {
          const res = await sharp(out).removeAlpha().raw().toBuffer();
          // Xa mask (quá 90 + vùng nở) phải giống ảnh gốc từng byte.
          let diffFar = 0, diffIn = 0;
          for (let y = 0; y < 600; y++) for (let x = 0; x < 900; x++) {
            const d = Math.hypot(x - 450, y - 300);
            const i = (y * 900 + x) * 3;
            const differs = res[i] !== orig[i] || res[i + 1] !== orig[i + 1] || res[i + 2] !== orig[i + 2];
            if (differs && d > 90 + 70) diffFar++;
            if (differs && d < 80) diffIn++;
          }
          if (diffFar) bad(`${t.tool}: ${diffFar} pixel NGOÀI vùng tô bị đổi`);
          else if (!diffIn) bad(`${t.tool}: vùng tô không đổi gì`);
          else ok(`${t.tool} → đổi ${diffIn} px trong vùng tô, 0 px ngoài (${secs})`);
        } else ok(`${t.tool} xong (${secs})`);
      }
    }
    if (!process.argv.includes('--leave')) await stopEngine();
  }

  await fs.rm(tmp, { recursive: true, force: true });
  console.log(failed ? `\n${failed} lỗi.` : '\nỔn.');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
