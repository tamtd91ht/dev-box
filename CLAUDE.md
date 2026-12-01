# VHS DevBox — ghi chú cho agent

App desktop Electron + Next.js (server chạy bằng Electron-làm-Node). Tổng quan
các tab ở `README.md`, lịch sử thay đổi chi tiết ở `CHANGELOG.md`.

## Tab Ảnh (engine ComfyUI trong `data/comfyui`)

Trước khi sửa gì ở tab này, đọc **`comfy/GPU-3GB-HANDOFF.md`**: số đo thật trên
GTX 1050 3 GB (2026-12-01) và lý do của từng con số trong code. Điểm chính:

- Máy chia ba tầng theo `gpuTier()` (`lib/image.ts`): `cpu` / `small` (CUDA dưới
  6 GB) / `big`. Tầng `small` vẽ SD 1.5 ở 512 / 20 bước, xoá vật thể ở 1024, và
  **không** dùng bản LCM (đã thử — nhanh hơn nhưng vẽ sai ý). Đổi các số này thì
  đo lại và sửa assert trong `scripts/check-image.ts`.
- "Sửa theo câu lệnh" (Qwen-Image-Edit 31 GB) khoá ở `EDIT_MIN_VRAM_MB` — đừng
  hạ ngưỡng. Máy GPU nhỏ dùng **Trợ lý › Làm giúp**: trợ lý lập kế hoạch
  (`autoPlanQuestion` trong `lib/imageAssist.ts`), server tự tìm vùng và chạy
  chuỗi công cụ (`executeAuto` trong `lib/imageServer.ts`). Kế hoạch do model
  viết ra là dữ liệu không tin được — mọi trường phải qua `parseSteps`.
- Người dùng dùng "Làm giúp" chủ yếu để **ghép người từ ảnh kèm** (`insert`) và
  **thay nền** (`background`). Hai điều đừng phá: (1) không vẽ lại bên trong
  chủ thể được ghép — SD 1.5 đổi mặt người; (2) trợ lý phải nhận bản ảnh có
  **kẻ lưới toạ độ** (`?grid=1`), không có nó thì đặt vật sai chỗ.
- Còn tồn đọng: giao diện "Làm giúp" chưa bấm thử trong app thật, vòng tự sửa
  chưa có lượt chạy thật, làm nét ảnh trên ~12 MP chưa đo (mục 6 của file bàn giao).

Đo bằng `npm run check:image -- --run` (thời gian + đỉnh VRAM từng công cụ, kiểm
pixel ngoài vùng tô không đổi) và `npm run check:image-auto` ("Làm giúp" trọn
luồng). Cả hai bật engine thật — báo người dùng trước khi chạy.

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
