# VHS DevBox — ghi chú cho agent

App desktop Electron + Next.js (server chạy bằng Electron-làm-Node). Tổng quan
các tab ở `README.md`, lịch sử thay đổi chi tiết ở `CHANGELOG.md`.

## Việc tồn đọng: tab Ảnh trên máy có GPU NVIDIA

Tab Ảnh (engine ComfyUI trong `data/comfyui`, chỉ bật khi dùng công cụ AI) được
viết và kiểm trên máy **không có GPU**. Nhánh GPU **chưa từng chạy thật**. Trước
khi sửa gì ở tab này, đọc **`comfy/GPU-3GB-HANDOFF.md`** — tóm tắt:

1. **Bản torch CUDA sai cho card cũ.** `scripts/image-engine-setup.cjs` luôn cài
   từ index `cu130`, mà bản đó chỉ hỗ trợ RTX 20 trở lên. GTX 10 và cũ hơn (card
   3 GB gần như chắc thuộc nhóm này) phải dùng `cu126`. Sửa: chọn index theo đời
   card, chạy thử một phép tính CUDA thật sau khi cài, hỏng thì lùi về CPU.
2. **Code đang coi "có GPU" là "GPU lớn".** `lib/imageWorkflows.ts` chỉ phân biệt
   `cpu` / `cuda` (`vramMb` đã truyền vào nhưng chưa dùng): SD 1.5 chạy ở 768,
   xoá vật thể ở 1536 cho mọi GPU. Cần tầng "GPU nhỏ" (< ~6 GB VRAM).
3. **Node xoá vật thể (`DevBoxLama`) tự đưa model lên GPU** mà không báo bộ quản
   lý VRAM của ComfyUI → dễ hết VRAM khi model khác đang nạp. Cần
   `free_memory` trước và đường lui CPU.
4. **Nhả model khi đổi công cụ** (`lib/imageServer.ts`, gọi `/free`) mới chỉ bật
   cho `device === 'cpu'`.
5. **Tách nền (BiRefNet) và bấm-chọn (SAM 3)** dự đoán sát ngưỡng 3 GB — chưa đo.
6. **"Sửa theo câu lệnh" không chạy được ở 3 GB** (Qwen-Image-Edit 31 GB, khoá ở
   `EDIT_MIN_VRAM_MB`). Chưa có phương án thay thế tốt; đừng mở khoá bằng cách hạ
   ngưỡng.

Đo bằng `npm run check:image -- --run` (in thời gian từng công cụ, kiểm pixel
ngoài vùng tô không đổi) và `nvidia-smi -l 1`. Chốt số nào thì cập nhật lại file
bàn giao và mục này; xong hết thì xoá mục này.

## Quy ước khi làm việc trong repo

- App desktop của người dùng thường đang chạy trên cổng 3000 và dùng `.next`:
  đừng `next build` thẳng vào đó. Kiểm bản production bằng
  `NEXT_DIST_DIR=.next-verify npx next build` (sao lưu rồi khôi phục
  `tsconfig.json`, xoá `.next-verify` khi xong).
- Việc nặng CPU (model, chuyển đổi file) phải chạy ở tiến trình con, không chạy
  trong server Next.
- Không dùng `prompt` / `confirm` / `alert` hay handler `beforeunload` cho luồng
  mới — trong Electron chúng làm treo hoặc huỷ điều hướng mà không báo gì.
- Mỗi tính năng có một entry trong `CHANGELOG.md` (tiếng Việt, nói rõ phần chưa
  kiểm). Commit theo kiểu `feat(scope): …` / `fix(scope): …`.
- Đừng commit thay đổi không thuộc việc đang làm (repo thường có file người dùng
  đang sửa dở).
