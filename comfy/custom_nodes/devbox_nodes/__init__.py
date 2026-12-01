# Node riêng của DevBox cho tab Ảnh (lib/imageWorkflows.ts dựng graph dùng chúng).
#
# ComfyUI nạp thư mục này qua --extra-model-paths-config (lib/imageEngine.ts sinh
# file yaml trỏ `custom_nodes` về <repo>/comfy/custom_nodes) — không copy, không
# junction vào bản clone ComfyUI, nên cập nhật DevBox là node cập nhật theo.
#
# VÌ SAO TỰ VIẾT thay vì cài gói node bên thứ ba: mỗi gói ngoài là một phụ thuộc
# chạy code tuỳ ý trong máy + dễ gãy khi ComfyUI lên phiên bản. Bốn node dưới
# đây chỉ dùng torch + spandrel (đã nằm trong requirements của ComfyUI).
#
#   DevBoxCropRegion   cắt vùng quanh mask (kèm ngữ cảnh) + đưa về cỡ model thích
#   DevBoxStitch       dán vùng đã xử lý về ảnh gốc: khớp màu + viền mềm; pixel
#                      ngoài viền mask giữ NGUYÊN từng bit
#   DevBoxDiffStitch   sửa-theo-câu-lệnh trả về ảnh ~1MP đã đổi toàn bộ; node này
#                      chỉ lấy phần THỰC SỰ khác, phần còn lại giữ ảnh gốc
#   DevBoxLoadInpaintModel / DevBoxLama   xoá vật thể bằng LaMa (không cần prompt)

import logging
import math
import os

import torch
import torch.nn.functional as F

import comfy.model_management as mm
import comfy.utils
import folder_paths

# models/inpaint — nơi đặt big-lama.pt (lib/imageModels.ts tải về đây).
if "inpaint" not in folder_paths.folder_names_and_paths:
    folder_paths.folder_names_and_paths["inpaint"] = (
        [os.path.join(folder_paths.models_dir, "inpaint")],
        folder_paths.supported_pt_extensions,
    )


# ── tiện ích ────────────────────────────────────────────────────────────────

def _mask_bhw(mask: torch.Tensor, h: int, w: int) -> torch.Tensor:
    """Mask về [B,H,W] float 0..1 đúng cỡ ảnh."""
    if mask.dim() == 2:
        mask = mask.unsqueeze(0)
    if mask.dim() == 4:
        mask = mask[..., 0] if mask.shape[-1] in (1, 3, 4) else mask[:, 0]
    mask = mask.float().clamp(0, 1)
    if mask.shape[-2:] != (h, w):
        mask = F.interpolate(mask.unsqueeze(1), size=(h, w), mode="bilinear", align_corners=False).squeeze(1)
    return mask


def _gauss_blur(x: torch.Tensor, radius: float) -> torch.Tensor:
    """Gaussian tách trục cho tensor [B,1,H,W]; radius tính bằng pixel (≈ 2σ)."""
    if radius < 0.5:
        return x
    sigma = max(radius / 2.0, 0.3)
    k = int(math.ceil(sigma * 3)) * 2 + 1
    # Kernel lớn hơn ảnh thì reflect-pad lỗi — ảnh tí hon thì thôi khỏi làm mờ.
    if k // 2 >= min(x.shape[-2:]):
        k = max(1, (min(x.shape[-2:]) - 1)) * 2 - 1
        if k < 3:
            return x
    ax = torch.arange(k, dtype=x.dtype, device=x.device) - k // 2
    g = torch.exp(-(ax ** 2) / (2 * sigma * sigma))
    g = (g / g.sum())
    x = F.conv2d(F.pad(x, (k // 2, k // 2, 0, 0), mode="reflect"), g.view(1, 1, 1, k))
    x = F.conv2d(F.pad(x, (0, 0, k // 2, k // 2), mode="reflect"), g.view(1, 1, k, 1))
    return x


def _dilate(x: torch.Tensor, px: int) -> torch.Tensor:
    """Nở mask [B,1,H,W] thêm px pixel (max-pool).

    TÁCH TRỤC (ngang rồi dọc): max trên hình vuông = max theo hàng của max theo
    cột, kết quả giống hệt kernel vuông nhưng tốn 2k thay vì k² phép so mỗi
    pixel. Kernel vuông từng làm ảnh 4000×3000 mất hơn 3 phút chỉ ở bước dán
    (vùng cắt ~1800px → nở 70px → kernel 141×141)."""
    if px <= 0:
        return x
    k = px * 2 + 1
    x = F.max_pool2d(x, kernel_size=(1, k), stride=1, padding=(0, px))
    return F.max_pool2d(x, kernel_size=(k, 1), stride=1, padding=(px, 0))


def _resize_img(img: torch.Tensor, w: int, h: int, method: str = "lanczos") -> torch.Tensor:
    """Ảnh [B,H,W,C] → cỡ mới."""
    if img.shape[1] == h and img.shape[2] == w:
        return img
    s = comfy.utils.common_upscale(img.movedim(-1, 1), w, h, method, "disabled")
    return s.movedim(1, -1).clamp(0, 1)


def _soft_mask(mask_b1hw: torch.Tensor, grow: int, feather: int) -> torch.Tensor:
    """Mask trộn: nở `grow` px rồi làm mềm `feather` px. Bên trong mask gốc luôn
    = 1 (vùng người dùng tô phải thay hoàn toàn), ra ngoài giảm dần về 0."""
    hard = (mask_b1hw > 0.5).float()
    if grow <= 0 and feather <= 0:
        return hard
    outer = _dilate(hard, grow + feather)
    soft = _gauss_blur(outer, float(feather))
    # Blur làm mép trong tụt dưới 1 → ép lại vùng mask gốc (đã nở `grow`) về 1,
    # và ép ngoài vùng `outer` về 0 để chắc chắn pixel ở xa KHÔNG bị đụng.
    core = _dilate(hard, grow)
    soft = torch.maximum(soft * outer, core)
    return soft.clamp(0, 1)


def _color_match(proc: torch.Tensor, orig: torch.Tensor, mask_b1hw: torch.Tensor, ring_px: int) -> torch.Tensor:
    """Chỉnh màu vùng đã xử lý cho khớp ảnh gốc, đo trên VÀNH ĐAI ngay ngoài mask
    (nơi hai ảnh đáng lẽ phải giống nhau). Chỉ dời trung bình + co giãn độ lệch
    từng kênh, có kẹp — đủ khử lệch tông của VAE mà không phá nội dung mới."""
    hard = (mask_b1hw > 0.5).float()
    ring = (_dilate(hard, ring_px) - hard).clamp(0, 1)          # [B,1,H,W]
    n = ring.sum()
    if n < 64:
        return proc
    r = ring.movedim(1, -1)                                       # [B,H,W,1]
    def stats(img):
        mean = (img * r).sum(dim=(0, 1, 2)) / n
        var = (((img - mean) ** 2) * r).sum(dim=(0, 1, 2)) / n
        return mean, var.sqrt()
    pm, ps = stats(proc[..., :3])
    om, os_ = stats(orig[..., :3])
    gain = (os_ / ps.clamp(min=1e-4)).clamp(0.8, 1.25)
    out = proc.clone()
    out[..., :3] = ((proc[..., :3] - pm) * gain + om).clamp(0, 1)
    return out


# ── DevBoxCropRegion ────────────────────────────────────────────────────────

class DevBoxCropRegion:
    """Cắt hình chữ nhật bao quanh mask, nới thêm ngữ cảnh, rồi co/giãn về cỡ
    model làm việc tốt. Trả kèm STITCH để DevBoxStitch dán lại đúng chỗ."""

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "image": ("IMAGE",),
            "mask": ("MASK",),
            # Vùng cắt = bbox mask nới ra `context` lần mỗi chiều (1.0 = sát mask).
            "context": ("FLOAT", {"default": 1.6, "min": 1.0, "max": 4.0, "step": 0.05}),
            # Nới tối thiểu (px) — mask bé tí vẫn phải có đủ xung quanh để model hiểu.
            "min_pad": ("INT", {"default": 48, "min": 0, "max": 1024}),
            # Cạnh quy đổi mà model thích: vùng cắt được đưa về ~ target×target pixel.
            "target": ("INT", {"default": 512, "min": 64, "max": 4096, "step": 8}),
            # Cho phóng to vùng nhỏ lên target (inpaint diffusion cần; LaMa thì không).
            "upscale": ("BOOLEAN", {"default": True}),
            "multiple": ("INT", {"default": 8, "min": 1, "max": 128}),
        }}

    RETURN_TYPES = ("IMAGE", "MASK", "DEVBOX_STITCH")
    RETURN_NAMES = ("image", "mask", "stitch")
    FUNCTION = "run"
    CATEGORY = "devbox"

    def run(self, image, mask, context, min_pad, target, upscale, multiple):
        image = image[:1]
        _, H, W, _ = image.shape
        m = _mask_bhw(mask, H, W)[:1]
        ys, xs = torch.where(m[0] > 0.5)
        if ys.numel() == 0:
            raise ValueError("Mask rỗng — hãy tô vùng cần sửa trước.")
        x0, x1 = int(xs.min()), int(xs.max()) + 1
        y0, y1 = int(ys.min()), int(ys.max()) + 1
        bw, bh = x1 - x0, y1 - y0
        px = max(min_pad, int(round(bw * (context - 1) / 2)))
        py = max(min_pad, int(round(bh * (context - 1) / 2)))
        cx0, cx1 = max(0, x0 - px), min(W, x1 + px)
        cy0, cy1 = max(0, y0 - py), min(H, y1 + py)
        # Kéo về gần vuông (tối đa 2:1): model diffusion kém hẳn ở dải dài mảnh.
        cw, ch = cx1 - cx0, cy1 - cy0
        if cw > ch * 2:
            add = (cw // 2 - ch + 1) // 2
            cy0, cy1 = max(0, cy0 - add), min(H, cy1 + add)
        elif ch > cw * 2:
            add = (ch // 2 - cw + 1) // 2
            cx0, cx1 = max(0, cx0 - add), min(W, cx1 + add)
        cw, ch = cx1 - cx0, cy1 - cy0

        crop = image[:, cy0:cy1, cx0:cx1, :3]
        cmask = m[:, cy0:cy1, cx0:cx1]

        scale = math.sqrt((target * target) / float(cw * ch))
        if not upscale:
            scale = min(scale, 1.0)
        nw = max(multiple, int(round(cw * scale / multiple)) * multiple)
        nh = max(multiple, int(round(ch * scale / multiple)) * multiple)
        out_img = _resize_img(crop, nw, nh, "lanczos" if scale < 1 else "bicubic")
        out_mask = F.interpolate(cmask.unsqueeze(1), size=(nh, nw), mode="bilinear", align_corners=False).squeeze(1)
        out_mask = (out_mask > 0.35).float()   # co nhỏ làm mask loãng — hạ ngưỡng để không hụt mép

        stitch = {"image": image, "mask": cmask, "box": (cx0, cy0, cx1, cy1)}
        return (out_img, out_mask, stitch)


# ── DevBoxStitch ────────────────────────────────────────────────────────────

class DevBoxStitch:
    """Dán vùng đã xử lý về ảnh gốc. Ngoài (mask nở grow+feather px) ảnh trả ra
    bằng ảnh gốc từng bit — đây là cam kết "chỉ sửa chỗ được tô"."""

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "stitch": ("DEVBOX_STITCH",),
            "image": ("IMAGE",),
            "grow": ("INT", {"default": 4, "min": 0, "max": 256}),
            "feather": ("INT", {"default": 12, "min": 0, "max": 256}),
            "color_match": ("BOOLEAN", {"default": True}),
        }}

    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "run"
    CATEGORY = "devbox"

    def run(self, stitch, image, grow, feather, color_match):
        base = stitch["image"].clone()
        cx0, cy0, cx1, cy1 = stitch["box"]
        cw, ch = cx1 - cx0, cy1 - cy0
        dev = base.device
        proc = _resize_img(image[:1, :, :, :3].to(dev), cw, ch, "lanczos")
        orig = base[:, cy0:cy1, cx0:cx1, :3]
        m = stitch["mask"].to(dev).unsqueeze(1)                  # [1,1,ch,cw]
        # Viền mềm tính theo cỡ vùng cắt: ảnh 4000px mà feather 12px thì lộ đường
        # cắt, ảnh 300px mà feather 12px thì nuốt cả vật thể.
        k = max(cw, ch) / 512.0
        g = int(round(grow * max(1.0, k)))
        f = int(round(feather * max(1.0, k)))
        if color_match:
            proc = _color_match(proc, orig, m, ring_px=max(8, f * 2))
        soft = _soft_mask(m, g, f).movedim(1, -1)                 # [1,ch,cw,1]
        base[:, cy0:cy1, cx0:cx1, :3] = orig * (1 - soft) + proc * soft
        return (base,)


# ── DevBoxDiffStitch ────────────────────────────────────────────────────────

class DevBoxDiffStitch:
    """Giữ ảnh gốc ở mọi chỗ model sửa-theo-lệnh KHÔNG thực sự đổi.

    Model edit (Qwen-Image-Edit…) dựng lại cả khung hình ở ~1MP: chỗ không yêu
    cầu sửa vẫn bị mềm đi và lệch tông nhẹ. So ảnh mới với ảnh gốc (đã khử lệch
    tông toàn cục + làm mờ để bỏ qua nhiễu VAE), chỗ nào khác quá `threshold`
    mới lấy từ ảnh mới; còn lại là pixel gốc ở độ phân giải gốc."""

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "original": ("IMAGE",),
            "edited": ("IMAGE",),
            "threshold": ("FLOAT", {"default": 0.09, "min": 0.01, "max": 0.5, "step": 0.005}),
            "grow": ("INT", {"default": 10, "min": 0, "max": 256}),
            "feather": ("INT", {"default": 16, "min": 0, "max": 256}),
        }}

    RETURN_TYPES = ("IMAGE", "MASK")
    RETURN_NAMES = ("image", "changed")
    FUNCTION = "run"
    CATEGORY = "devbox"

    def run(self, original, edited, threshold, grow, feather):
        orig = original[:1, :, :, :3]
        _, H, W, _ = orig.shape
        ed = _resize_img(edited[:1, :, :, :3].to(orig.device), W, H, "lanczos")
        # Khử lệch tông toàn cục trước khi so (trung bình + độ lệch từng kênh).
        om, os_ = orig.mean(dim=(0, 1, 2)), orig.std(dim=(0, 1, 2))
        em, es = ed.mean(dim=(0, 1, 2)), ed.std(dim=(0, 1, 2))
        ed_n = ((ed - em) * (os_ / es.clamp(min=1e-4)).clamp(0.8, 1.25) + om).clamp(0, 1)
        k = max(W, H) / 1024.0
        diff = (ed_n - orig).abs().mean(dim=-1, keepdim=True).movedim(-1, 1)   # [1,1,H,W]
        diff = _gauss_blur(diff, 6.0 * max(1.0, k))
        changed = (diff > threshold).float()
        frac = float(changed.mean())
        # Đổi gần hết khung hình (đổi phong cách, đổi nền toàn bộ) → dán vá chỉ
        # tạo ra ảnh loang lổ; khi đó trả nguyên ảnh mới.
        if frac > 0.6:
            return (ed, torch.ones((1, H, W), device=orig.device))
        if frac == 0.0:
            return (orig, torch.zeros((1, H, W), device=orig.device))
        g = int(round(grow * max(1.0, k)))
        f = int(round(feather * max(1.0, k)))
        soft = _soft_mask(changed, g, f)
        s = soft.movedim(1, -1)
        out = orig * (1 - s) + ed_n * s
        return (out, soft.squeeze(1))


# ── LaMa ────────────────────────────────────────────────────────────────────

class DevBoxLoadInpaintModel:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"name": (folder_paths.get_filename_list("inpaint"),)}}

    RETURN_TYPES = ("DEVBOX_INPAINT_MODEL",)
    FUNCTION = "run"
    CATEGORY = "devbox"

    def run(self, name):
        from spandrel import ModelLoader
        path = folder_paths.get_full_path_or_raise("inpaint", name)
        if path.endswith(".pt"):
            # big-lama.pt là TorchScript; spandrel nhận state_dict nên bóc ra trước.
            sd = torch.jit.load(path, map_location="cpu").state_dict()
        else:
            sd = comfy.utils.load_torch_file(path, safe_load=True)
        model = ModelLoader().load_from_state_dict(sd)
        if model.purpose != "Inpainting":
            raise ValueError(f"{name} không phải model inpaint (purpose={model.purpose}).")
        return (model.eval(),)


# VRAM LaMa cần cho mỗi pixel vùng cắt (ngoài trọng số) — để báo bộ quản lý VRAM
# của ComfyUI dọn chỗ trước. Đo trên GTX 1050: vùng 1024×1024 đỉnh 881 MB (trọng
# số ~200 MB) → ~650 byte/pixel; lấy dư ra một chút.
LAMA_BYTES_PER_PIXEL = 800


class DevBoxLama:
    """Lấp vùng mask bằng LaMa — dựng lại nền từ xung quanh, không cần prompt."""

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "model": ("DEVBOX_INPAINT_MODEL",),
            "image": ("IMAGE",),
            "mask": ("MASK",),
            # Nở mask trước khi lấp: viền/bóng sát vật thể mà còn sót thì LaMa sẽ
            # "vẽ lại" vật thể từ chính cái viền đó.
            "grow": ("INT", {"default": 8, "min": 0, "max": 128}),
        }}

    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "run"
    CATEGORY = "devbox"

    def run(self, model, image, mask, grow):
        device = mm.get_torch_device()
        img = image[:1, :, :, :3]
        _, H, W, _ = img.shape
        m = _dilate((_mask_bhw(mask, H, W)[:1].unsqueeze(1) > 0.5).float(), grow)
        x = img.movedim(-1, 1)
        # LaMa cần cạnh chia hết cho 8 — pad phản chiếu rồi cắt lại.
        ph, pw = (8 - H % 8) % 8, (8 - W % 8) % 8
        if ph or pw:
            x = F.pad(x, (0, pw, 0, ph), mode="reflect")
            m = F.pad(m, (0, pw, 0, ph), mode="reflect")
        def infer(dev):
            model.to(dev)
            try:
                with torch.no_grad():
                    return model(x.to(dev), m.to(dev)).to("cpu")
            finally:
                model.to("cpu")

        if device.type == "cpu":
            out = infer(device)
        else:
            # Model này đi lên GPU bằng tay, bộ quản lý VRAM của ComfyUI không
            # biết tới nó: nếu model công cụ trước (SD 1.5, SAM…) còn nằm trong
            # VRAM thì card nhỏ hết bộ nhớ. Báo trước cần bao nhiêu để nó dọn.
            weights = sum(p.numel() * p.element_size() for p in model.model.parameters())
            mm.free_memory(weights + x.shape[-1] * x.shape[-2] * LAMA_BYTES_PER_PIXEL, device)
            oom = False
            try:
                if device.type == "cuda":
                    torch.cuda.reset_peak_memory_stats(device)
                out = infer(device)
                if device.type == "cuda":
                    logging.info("[devbox] LaMa %dx%d — đỉnh VRAM %d MB", x.shape[-1], x.shape[-2],
                                 torch.cuda.max_memory_allocated(device) // (1024 * 1024))
            except Exception as e:  # noqa: BLE001 — chỉ nuốt lỗi hết bộ nhớ
                if not mm.is_oom(e):
                    raise
                oom = True
            finally:
                mm.soft_empty_cache()
            # Chạy lại NGOÀI khối except: trong đó traceback còn giữ tensor trên GPU.
            if oom:
                logging.warning("[devbox] LaMa hết VRAM ở %dx%d — chạy lại bằng CPU", x.shape[-1], x.shape[-2])
                mm.soft_empty_cache(True)
                out = infer(torch.device("cpu"))
        out = out[:, :, :H, :W].movedim(1, -1).clamp(0, 1).to(image.device).float()
        return (out,)


NODE_CLASS_MAPPINGS = {
    "DevBoxCropRegion": DevBoxCropRegion,
    "DevBoxStitch": DevBoxStitch,
    "DevBoxDiffStitch": DevBoxDiffStitch,
    "DevBoxLoadInpaintModel": DevBoxLoadInpaintModel,
    "DevBoxLama": DevBoxLama,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "DevBoxCropRegion": "DevBox · Cắt vùng quanh mask",
    "DevBoxStitch": "DevBox · Dán lại (khớp màu, viền mềm)",
    "DevBoxDiffStitch": "DevBox · Chỉ lấy phần đã đổi",
    "DevBoxLoadInpaintModel": "DevBox · Nạp model inpaint (LaMa)",
    "DevBoxLama": "DevBox · Xoá vật thể (LaMa)",
}
