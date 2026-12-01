// Dựng graph ComfyUI (định dạng API của POST /prompt) cho từng công cụ tab Ảnh.
//
// Graph viết bằng code chứ không phải file JSON xuất từ giao diện ComfyUI: tham
// số (cỡ vùng cắt, số bước, backend) phụ thuộc máy đang chạy, và TypeScript bắt
// được lỗi nối dây lúc build. `npm run check:image` đối chiếu MỌI graph ở đây
// với /object_info của bản ComfyUI đã ghim — đổi tag ComfyUI thì chạy lại nó.
//
// Quy ước chung của mọi graph:
//   · ảnh vào là file đã upload lên ComfyUI (LoadImage), mask là PNG trắng-đen
//     (trắng = vùng sửa) đọc qua kênh đỏ;
//   · kết quả ra ở node `out` (PreviewImage → thư mục temp của ComfyUI, tự dọn);
//   · công cụ có mask luôn đi qua DevBoxCropRegion → xử lý → DevBoxStitch:
//     model chỉ thấy vùng quanh mask ở độ phân giải nó làm tốt, và pixel ngoài
//     viền mask của ảnh trả về giữ nguyên ảnh gốc.

import { MODELS, gpuTier, type Device, type RunOptions, type ToolId } from './image';

type Ref = [string, number];
type Input = string | number | boolean | Ref;

export interface Graph {
  prompt: Record<string, { class_type: string; inputs: Record<string, Input> }>;
  /** id node chứa ảnh kết quả. */
  out: string;
  /** id node → nhãn tiến độ cho người đọc. */
  stages: Record<string, string>;
}

class Builder {
  private n = 0;
  prompt: Graph['prompt'] = {};
  stages: Record<string, string> = {};

  /** Thêm một node; `stage` = nhãn hiện khi node này đang chạy. */
  add(class_type: string, inputs: Record<string, Input>, stage?: string): string {
    const id = String(++this.n);
    this.prompt[id] = { class_type, inputs };
    if (stage) this.stages[id] = stage;
    return id;
  }
  done(image: Ref): Graph {
    const out = this.add('PreviewImage', { images: image });
    return { prompt: this.prompt, out, stages: this.stages };
  }
}

const o = (id: string, slot = 0): Ref => [id, slot];

export interface BuildInput {
  tool: ToolId;
  /** Tên file ảnh / mask đã upload (dạng "devbox/xxx.png"). */
  image: string;
  mask?: string;
  prompt?: string;
  options: RunOptions;
  device: Device;
  vramMb: number;
  /** Có gói Qwen-Image-Edit không — quyết định backend của `inpaint`. */
  hasEditPack: boolean;
}

const NEGATIVE = 'blurry, low quality, jpeg artifacts, deformed, distorted, watermark, text, signature';

const clamp = (v: unknown, lo: number, hi: number, dflt: number): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};

/** Seed: người dùng cho thì giữ (chạy lại ra đúng ảnh cũ), không thì ngẫu nhiên. */
const seedOf = (opt: RunOptions): number =>
  Number.isInteger(opt.seed) && (opt.seed as number) >= 0 ? (opt.seed as number) : Math.floor(Math.random() * 2 ** 48);

function loadMask(b: Builder, file: string): Ref {
  const img = b.add('LoadImage', { image: file });
  return o(b.add('ImageToMask', { image: o(img), channel: 'red' }));
}

// ── Xoá vật thể (LaMa) ───────────────────────────────────────────────────────

function remove(b: Builder, i: BuildInput): Graph {
  const img = b.add('LoadImage', { image: i.image });
  const mask = loadMask(b, i.mask!);
  // LaMa là mạng tích chập thuần: không cần phóng vùng nhỏ lên (upscale=false),
  // chỉ thu vùng quá lớn về cỡ máy kham nổi (GPU nhỏ: 1536 tràn VRAM, xem
  // comfy/GPU-3GB-HANDOFF.md).
  const crop = b.add('DevBoxCropRegion', {
    image: o(img), mask, context: clamp(i.options.context, 1.2, 3, 2), min_pad: 64,
    target: gpuTier(i.device, i.vramMb) === 'big' ? 1536 : 1024, upscale: false, multiple: 8,
  });
  const model = b.add('DevBoxLoadInpaintModel', { name: MODELS.lama.file }, 'Nạp model xoá vật thể');
  const fill = b.add('DevBoxLama', { model: o(model), image: o(crop, 0), mask: o(crop, 1), grow: 8 }, 'Dựng lại nền');
  // Không khớp màu: LaMa lấy màu trực tiếp từ xung quanh, khớp thêm chỉ làm lệch.
  const st = b.add('DevBoxStitch', { stitch: o(crop, 2), image: o(fill), grow: 8, feather: 8, color_match: false }, 'Dán lại');
  return b.done(o(st));
}

// ── Tách nền (BiRefNet) ──────────────────────────────────────────────────────
// Graph chỉ trả MASK chủ thể; ghép alpha / đổi nền làm bằng sharp trên ảnh gốc
// (lib/imageServer.ts) để pixel chủ thể không qua thêm vòng mã hoá nào.

function cutout(b: Builder, i: BuildInput): Graph {
  const img = b.add('LoadImage', { image: i.image });
  const model = b.add('LoadBackgroundRemovalModel', { bg_removal_name: MODELS.birefnet.file }, 'Nạp model tách nền');
  const m = b.add('RemoveBackground', { bg_removal_model: o(model), image: o(img) }, 'Tìm chủ thể');
  return b.done(o(b.add('MaskToImage', { mask: o(m) })));
}

// ── Làm nét (Real-ESRGAN) ────────────────────────────────────────────────────

function upscale(b: Builder, i: BuildInput): Graph {
  const img = b.add('LoadImage', { image: i.image });
  const model = b.add('UpscaleModelLoader', { model_name: (i.options.quality === 'fast' ? MODELS.esrganFast : MODELS.esrgan).file });
  let out = b.add('ImageUpscaleWithModel', { upscale_model: o(model), image: o(img) }, 'Dựng lại chi tiết');
  // Model chỉ có ×4; ×2 = ×4 rồi thu một nửa (nét hơn hẳn phóng ×2 thường).
  if (i.options.scale !== 4) out = b.add('ImageScaleBy', { image: o(out), upscale_method: 'lanczos', scale_by: 0.5 }, 'Thu về ×2');
  return b.done(o(out));
}

// ── Vẽ lại vùng chọn / Hài hoà — backend SD 1.5 ──────────────────────────────

function sd15(b: Builder, i: BuildInput, denoise: number): Graph {
  const cpu = i.device !== 'cuda';
  // GPU nhỏ (đo trên GTX 1050 3 GB, comfy/GPU-3GB-HANDOFF.md): 768 thì model
  // không nằm trọn trong VRAM, mỗi bước ~4 s (chậm hơn cả CPU chạy LCM) → vẽ ở
  // 512. KHÔNG dùng bản LCM cho GPU nhỏ dù nhanh gấp 3: nó vẽ sai ý rõ rệt.
  const small = gpuTier(i.device, i.vramMb) === 'small';
  const img = b.add('LoadImage', { image: i.image });
  const mask = loadMask(b, i.mask!);
  const crop = b.add('DevBoxCropRegion', {
    image: o(img), mask, context: clamp(i.options.context, 1.2, 3, 1.6), min_pad: 48,
    // SD 1.5 học ở 512; GPU lớn đủ sức chạy 768 cho chi tiết mịn hơn.
    target: cpu || small ? 512 : 768, upscale: true, multiple: 8,
  });
  // CPU: bản LCM gộp sẵn — 6 bước thay vì 28, đổi một chút chi tiết lấy ~4× tốc độ.
  const ckpt = b.add('CheckpointLoaderSimple', { ckpt_name: (cpu ? MODELS.sd15InpaintLcm : MODELS.sd15Inpaint).file }, 'Nạp model vẽ');
  let model: Ref = o(ckpt, 0);
  if (cpu) model = o(b.add('ModelSamplingDiscrete', { model, sampling: 'lcm', zsnr: false }));
  const pos = b.add('CLIPTextEncode', { clip: o(ckpt, 1), text: (i.prompt ?? '').trim() || 'high quality, detailed, natural lighting' }, 'Đọc mô tả');
  const neg = b.add('CLIPTextEncode', { clip: o(ckpt, 1), text: NEGATIVE });
  // Nở mask vài pixel cho model: mép vật thể mới cần chỗ để hoà vào nền.
  const grown = b.add('GrowMask', { mask: o(crop, 1), expand: 6, tapered_corners: true });
  const cond = b.add('InpaintModelConditioning', {
    positive: o(pos), negative: o(neg), vae: o(ckpt, 2), pixels: o(crop, 0), mask: o(grown), noise_mask: true,
  });
  const sample = b.add('KSampler', {
    model, seed: seedOf(i.options), positive: o(cond, 0), negative: o(cond, 1), latent_image: o(cond, 2), denoise,
    ...(cpu ? { steps: 6, cfg: 1.5, sampler_name: 'lcm', scheduler: 'sgm_uniform' }
            : { steps: small ? 20 : 28, cfg: 6.5, sampler_name: 'dpmpp_2m', scheduler: 'karras' }),
  }, 'Vẽ');
  const dec = b.add('VAEDecode', { samples: o(sample), vae: o(ckpt, 2) }, 'Giải mã');
  const st = b.add('DevBoxStitch', { stitch: o(crop, 2), image: o(dec), grow: 6, feather: 12, color_match: true }, 'Dán lại + khớp màu');
  return b.done(o(st));
}

// ── Qwen-Image-Edit (GPU) ────────────────────────────────────────────────────
// Dây nối theo template chính thức image_qwen_image_edit_2511 của ComfyUI
// (nhánh Lightning 4 bước, cfg 1). CHƯA chạy thật được trên máy viết ra nó
// (không có GPU) — mới kiểm cấu trúc bằng check:image.

interface Qwen { model: Ref; clip: Ref; vae: Ref }

function qwenLoad(b: Builder): Qwen {
  const unet = b.add('UNETLoader', { unet_name: MODELS.qwenEdit.file, weight_dtype: 'default' }, 'Nạp model sửa ảnh');
  const clip = b.add('CLIPLoader', { clip_name: MODELS.qwenText.file, type: 'qwen_image', device: 'default' }, 'Nạp bộ hiểu câu lệnh');
  const vae = b.add('VAELoader', { vae_name: MODELS.qwenVae.file });
  const shift = b.add('ModelSamplingAuraFlow', { model: o(unet), shift: 3.1 });
  const norm = b.add('CFGNorm', { model: o(shift), strength: 1 });
  const lora = b.add('LoraLoaderModelOnly', { model: o(norm), lora_name: MODELS.qwenLightning.file, strength_model: 1 });
  return { model: o(lora), clip: o(clip), vae: o(vae) };
}

/** Chạy Qwen trên `image` (đã ở cỡ ~1MP); `mask` = chỉ khử nhiễu trong vùng này. */
function qwenSample(b: Builder, q: Qwen, image: Ref, prompt: string, opt: RunOptions, mask?: Ref): Ref {
  const enc = (text: string, stage?: string) => {
    const t = b.add('TextEncodeQwenImageEditPlus', { clip: q.clip, vae: q.vae, image1: image, prompt: text }, stage);
    return o(b.add('FluxKontextMultiReferenceLatentMethod', { conditioning: o(t), reference_latents_method: 'index_timestep_zero' }));
  };
  const pos = enc(prompt, 'Đọc câu lệnh');
  const neg = enc('');
  let latent: Ref = o(b.add('VAEEncode', { pixels: image, vae: q.vae }));
  let model = q.model;
  if (mask) {
    latent = o(b.add('SetLatentNoiseMask', { samples: latent, mask }));
    model = o(b.add('DifferentialDiffusion', { model }));
  }
  const sample = b.add('KSampler', {
    model, seed: seedOf(opt), steps: 4, cfg: 1, sampler_name: 'euler', scheduler: 'simple',
    positive: pos, negative: neg, latent_image: latent, denoise: 1,
  }, 'Sửa ảnh');
  return o(b.add('VAEDecode', { samples: o(sample), vae: q.vae }, 'Giải mã'));
}

/** Sửa trong vùng mask bằng Qwen: cắt vùng → sửa → dán lại. */
function qwenRegion(b: Builder, i: BuildInput): Graph {
  const img = b.add('LoadImage', { image: i.image });
  const mask = loadMask(b, i.mask!);
  const crop = b.add('DevBoxCropRegion', {
    image: o(img), mask, context: clamp(i.options.context, 1.2, 3, 1.8), min_pad: 64, target: 1024, upscale: true, multiple: 16,
  });
  const grown = b.add('GrowMask', { mask: o(crop, 1), expand: 8, tapered_corners: true });
  const dec = qwenSample(b, qwenLoad(b), o(crop, 0), (i.prompt ?? '').trim(), i.options, o(grown));
  const st = b.add('DevBoxStitch', { stitch: o(crop, 2), image: dec, grow: 6, feather: 14, color_match: true }, 'Dán lại + khớp màu');
  return b.done(o(st));
}

/** Sửa cả ảnh theo câu lệnh. */
function qwenWhole(b: Builder, i: BuildInput): Graph {
  const img = b.add('LoadImage', { image: i.image });
  // Giữ đúng tỉ lệ ảnh gốc (FluxKontextImageScale của template ép về tỉ lệ có
  // sẵn → dán lại lên ảnh gốc sẽ lệch hình).
  const scaled = b.add('ImageScaleToTotalPixels', { image: o(img), upscale_method: 'lanczos', megapixels: 1, resolution_steps: 16 });
  const dec = qwenSample(b, qwenLoad(b), o(scaled), (i.prompt ?? '').trim(), i.options);
  if (i.options.keepUnchanged === false) return b.done(dec);
  const st = b.add('DevBoxDiffStitch', { original: o(img), edited: dec, threshold: 0.09, grow: 10, feather: 16 }, 'Giữ nguyên phần không đổi');
  return b.done(o(st, 0));
}

// ── Chọn vật thể (SAM 3) ─────────────────────────────────────────────────────

function select(b: Builder, i: BuildInput): Graph {
  const img = b.add('LoadImage', { image: i.image });
  const ckpt = b.add('CheckpointLoaderSimple', { ckpt_name: MODELS.sam3.file }, 'Nạp model chọn vật thể');
  const pts = (i.options.points ?? []).map((p) => ({ x: Math.round(p.x), y: Math.round(p.y), neg: !!p.neg }));
  const text = (i.options.text ?? '').trim();
  const inputs: Record<string, Input> = {
    // Mỗi vòng tinh chỉnh là một lượt chạy lại CẢ model trên ảnh (~40s trên CPU,
    // ~5s trên GTX 1050): CPU và GPU nhỏ chạy một lượt, GPU lớn chạy hai cho mép sạch hơn.
    model: o(ckpt, 0), image: o(img), threshold: 0.5, refine_iterations: gpuTier(i.device, i.vramMb) === 'big' ? 2 : 1, individual_masks: false,
  };
  const posPts = pts.filter((p) => !p.neg).map(({ x, y }) => ({ x, y }));
  const negPts = pts.filter((p) => p.neg).map(({ x, y }) => ({ x, y }));
  if (posPts.length) inputs.positive_coords = JSON.stringify(posPts);
  if (negPts.length) inputs.negative_coords = JSON.stringify(negPts);
  if (text) inputs.conditioning = o(b.add('CLIPTextEncode', { clip: o(ckpt, 1), text }));
  const det = b.add('SAM3_Detect', inputs, 'Tìm vật thể');
  return b.done(o(b.add('MaskToImage', { mask: o(det, 0) })));
}

// ── Cửa vào ──────────────────────────────────────────────────────────────────

/** Dùng Qwen cho việc có prompt khi máy có GPU đủ lớn + đã tải gói. */
export const useQwen = (i: Pick<BuildInput, 'device' | 'hasEditPack'>): boolean => i.device === 'cuda' && i.hasEditPack;

export function buildGraph(i: BuildInput): Graph {
  const b = new Builder();
  switch (i.tool) {
    case 'remove': return remove(b, i);
    case 'cutout': return cutout(b, i);
    case 'upscale': return upscale(b, i);
    case 'inpaint': return useQwen(i) ? qwenRegion(b, i) : sd15(b, i, 1);
    // Hài hoà = vẽ lại NHẸ: giữ hình khối, chỉ thống nhất ánh sáng / tông / mép.
    case 'harmonize': return sd15(b, i, clamp(i.options.strength, 0.15, 0.75, 0.4));
    case 'edit': return i.mask ? qwenRegion(b, i) : qwenWhole(b, i);
    case 'select': return select(b, i);
  }
}
