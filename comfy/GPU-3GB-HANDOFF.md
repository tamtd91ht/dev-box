# Tab Ảnh trên máy NVIDIA 3 GB VRAM — bàn giao

Viết 2026-12-01 trên máy KHÔNG có GPU (Iris Xe). Mọi thứ dưới đây về GPU là đọc
code + tài liệu, **chưa chạy thật**. Máy 3 GB là nơi đo và chốt số.

Đọc trước: `lib/image.ts` (danh mục model/gói), `lib/imageEngine.ts` (vòng đời
engine), `lib/imageWorkflows.ts` (graph từng công cụ), `lib/imageServer.ts`
(job), `comfy/custom_nodes/devbox_nodes/__init__.py`, `scripts/image-engine-setup.cjs`,
`scripts/check-image.ts`.

## 1. Lỗi gần như chắc chắn gặp đầu tiên: bản torch CUDA sai

`scripts/image-engine-setup.cjs` luôn cài torch từ index **cu130**. README của
ComfyUI v0.46.4 (dòng "All Official Portable Downloads") ghi rõ: bản cu130 chỉ
hỗ trợ **RTX 20 trở lên**; **GTX 10 và cũ hơn phải dùng cu126** (và ngược lại,
không dùng cu126 cho card 20+). Card NVIDIA 3 GB gần như chắc là GTX 1050/1060
3GB hoặc cũ hơn → torch cu130 sẽ không dùng được GPU.

Đã kiểm (HEAD index, 2026-12-01): `https://download.pytorch.org/whl/cu126` có
wheel `torch-2.14.1+cu126-cp312-win_amd64`; cu130 cũng có 2.14.1.

Việc cần làm:
- Chọn index theo đời card (tên từ `nvidia-smi`): GTX 10xx / 9xx / 7xx, Quadro
  P/M/K, Titan X(p) → cu126; còn lại → cu130.
- Sau khi cài, **chạy thử một phép tính CUDA thật** (`torch.zeros(1).cuda()` +
  một conv nhỏ), không chỉ `torch.cuda.is_available()`. Hỏng thì thử index còn
  lại; vẫn hỏng thì cài torch CPU và ghi `torch: 'cpu'` kèm lý do vào
  `data/comfyui/.devbox-engine.json` (`hardware()` trong `lib/imageEngine.ts`
  đọc file này để quyết `device`).
- cu126 cần driver NVIDIA đủ mới — in phiên bản driver vào log cài đặt.

## 2. Cái gì chạy được ở 3 GB (dự đoán — cần đo)

| Công cụ | Model | Dự đoán ở 3 GB | Rủi ro |
|---|---|---|---|
| Xoá vật thể | LaMa 206 MB | chạy tốt | node tự viết KHÔNG qua bộ quản lý VRAM của ComfyUI (xem mục 3) |
| Tách nền | BiRefNet 444 MB, chạy ở 1024² | sát ngưỡng | có thể hết VRAM → cần đường lui CPU |
| Làm nét | Real-ESRGAN (chia ô) | chạy tốt | ComfyUI tự giảm cỡ ô khi hết VRAM |
| Vẽ lại / Hài hoà | SD 1.5 inpaint 2,1 GB | chạy được | đang đặt `target: 768`, 28 bước cho MỌI GPU |
| Bấm chọn | SAM 3.1 fp16 1,7 GB, 1008² | sát ngưỡng | chưa rõ |
| Sửa theo câu lệnh | Qwen-Image-Edit 31 GB | **không** | bị khoá bởi `EDIT_MIN_VRAM_MB = 10_000` — đúng |

SDXL, Flux, Qwen đều không vừa 3 GB một cách dùng được. SD 1.5 là tầng đúng.

## 3. Chỗ trong code đang giả định "có GPU = GPU lớn"

- `lib/imageWorkflows.ts` chỉ phân biệt `cpu` / `cuda`. `BuildInput.vramMb` đã
  được truyền vào nhưng chưa dùng. Nên thêm tầng "GPU nhỏ" (< ~6 GB):
  - `sd15()`: `target` 512 (hoặc đo 640) thay vì 768; giữ bản không-LCM, đo số
    bước/thời gian.
  - `remove()`: `target` 1024 thay vì 1536.
- `DevBoxLama.run` (custom node) tự `model.to(device)` — ComfyUI không biết, nên
  nếu SD 1.5 đang nằm trong VRAM thì LaMa hết bộ nhớ. Gọi
  `comfy.model_management.free_memory(<bytes cần>, device)` trước khi chuyển
  model lên GPU, và bắt `mm.OOM_EXCEPTION` để chạy lại trên CPU.
- `lib/imageServer.ts` chỉ gọi `/free` trước khi đổi họ model khi
  `device === 'cpu'`. Với GPU nhỏ cũng nên làm (rẻ, chắc ăn).
- `runGraphSafe` đã có MỘT lần thử lại sau `/free` khi gặp lỗi hết bộ nhớ
  (regex `OOM_RE`, đã gồm "CUDA out" và "Allocation on device").
- Cờ khởi động engine (`start()` trong `lib/imageEngine.ts`): hiện không có cờ
  VRAM nào. ComfyUI tự dành VRAM cho Windows; nếu card 3 GB còn kéo màn hình thì
  thử `--reserve-vram 0.6`. `--lowvram` theo `cli_args.py` không có tác dụng khi
  dynamic VRAM bật.

## 4. "Sửa theo câu lệnh" cho máy 3 GB — chưa có phương án tốt

- InstructPix2Pix (SD 1.5, ComfyUI có sẵn node `InstructPixToPixConditioning`)
  là lựa chọn duy nhất vừa 3 GB, nhưng file chính thức
  `timbrooks/instruct-pix2pix` nặng **7,7 GB** (không có bản pruned chính thức)
  và chất lượng cũ. Chỉ nên làm nếu người dùng thật sự cần.
- Phương án khác đã nêu với người dùng, chưa làm: mượn GPU máy khác qua LAN
  (không áp dụng — máy kia chính là máy 3 GB), hoặc API node trả phí của ComfyUI
  (ảnh rời khỏi máy; đang tắt bằng `--disable-partner-nodes`).
- Thực tế nhất cho 3 GB: tô vùng + "Vẽ lại vùng chọn" (SD 1.5) thay cho sửa theo
  câu lệnh; ô Trợ lý trong tab đã biết đề xuất đúng công cụ dùng được.

## 5. Cách đo

```
npm run image:setup                      # cài engine (sửa mục 1 trước)
npm run check:image                      # đối chiếu mọi graph với /object_info
npm run check:image -- --run             # chạy thật mọi công cụ có model
npm run check:image -- --run --only=inpaint,select --keep=<thư mục>   # giữ ảnh kết quả
```

`--run` in thời gian từng công cụ và kiểm "pixel ngoài vùng tô không đổi".
Xem VRAM lúc chạy: `nvidia-smi -l 1`. Log engine: hộp thoại Engine › Nhật ký.

Số đo trên máy CPU để so (ảnh thử 900×600): xoá vật thể ~6 s, tách nền ~50 s,
làm nét ×2 Nhanh ~11 s / Đẹp nhất ~165 s, vẽ lại ~110 s, hài hoà ~170 s,
bấm chọn ~45 s.

## 6. Bẫy đã gặp (đỡ mất thời gian)

- sharp: buffer raw 1 kênh đi qua pipeline ra 3 kênh trừ khi
  `.toColourspace('b-w')` trước `.raw()`; `removeAlpha().joinChannel()` trong
  cùng pipeline làm mất alpha.
- Engine dùng hết CPU/GPU làm server trả lời chậm → poll tiến độ phải chịu hụt
  (đã làm ở `ImageWorkspace.tsx`).
- `SAM3_Detect`: mỗi `refine_iterations` chạy lại cả model.
- Kiểm bản production: `NEXT_DIST_DIR=.next-verify npx next build`, chạy bằng
  Electron-làm-Node cổng 3211, đừng đè `.next` của app đang mở.
