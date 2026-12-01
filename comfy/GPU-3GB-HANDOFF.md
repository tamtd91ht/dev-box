# Tab Ảnh trên máy NVIDIA 3 GB VRAM — số đo và những gì đã chốt

Đo 2026-12-01 trên **GTX 1050 3 GB, driver 560.94, Windows 10** (Windows + app
đang mở đã chiếm ~830 MB VRAM, nên engine thực có ~2,2 GB). Bản đầu của file này
viết trên máy không có GPU và toàn là dự đoán; các mục dưới đây là số ĐO THẬT.

Đọc trước: `lib/image.ts` (danh mục model/gói, `gpuTier`), `lib/imageEngine.ts`
(vòng đời engine), `lib/imageWorkflows.ts` (graph từng công cụ),
`lib/imageServer.ts` (job, "Làm giúp"), `comfy/custom_nodes/devbox_nodes/__init__.py`,
`scripts/image-engine-setup.cjs`, `scripts/check-image.ts`, `scripts/check-image-auto.ts`.

## 1. Bản torch CUDA — đã sửa

`cu130` KHÔNG chạy trên máy này: `torch.cuda.is_available()` = False, cảnh báo
`cudaGetDeviceCount() returned cudaErrorNotSupported, likely using older driver`.
`cu126` (torch 2.14.1) chạy được.

`scripts/image-engine-setup.cjs` giờ:
- chọn index theo tên card (`OLD_CARD`: GTX 10xx/9xx/7xx/6xx, GT, MX1xx–3xx,
  Quadro P/M/K, Titan X/Xp/Z, Tesla K/M/P → cu126; còn lại → cu130). GTX 16xx là
  Turing nên đi cu130;
- sau khi cài chạy một conv CUDA thật (`cudaSmoke`), hỏng thì thử index còn lại,
  vẫn hỏng thì cài torch CPU và ghi `torchNote` vào `.devbox-engine.json`;
- thử lại cả bản ĐANG cài → máy lỡ cài cu130 tự sửa khi bấm "Cài lại";
- in phiên bản driver vào log cài.

## 2. Số đo (ảnh thử 900×600, model đã nạp sẵn trừ khi ghi khác)

| Công cụ | Trước (cấu hình "GPU lớn") | Sau (tầng GPU nhỏ) | Đỉnh VRAM cả máy | CPU (máy cũ) |
|---|---|---|---|---|
| Xoá vật thể (LaMa) | 4,1 s | 3,1 s | 612 MB | ~6 s |
| Tách nền (BiRefNet 1024²) | 5,6 s | 5,6 s | 2868 MB | ~50 s |
| Làm nét ×2 Nhanh | 2,5 s | 2,5 s | 628 MB | ~11 s |
| Làm nét ×2 Đẹp nhất | — | 24,9 s | — | ~165 s |
| Vẽ lại vùng chọn (SD 1.5) | 132 s | 34 s | 2358 MB | ~110 s |
| Hài hoà | 130 s | 32 s | 2550 MB | ~170 s |
| Bấm chọn (SAM 3.1, điểm) | 10–17 s | 5,6–6,5 s | 2040 MB | ~45 s |
| Chọn theo tên | 23 s | 13 s | 2456 MB | — |
| Sửa theo câu lệnh (Qwen) | khoá | khoá — dùng "Làm giúp" | — | — |

Ảnh 4000×3000 (vùng tô ~900 px): xoá 36 s, vẽ lại 55 s, hài hoà 38 s, tách nền
6 s, chọn theo tên 21 s. Trước khi sửa `_dilate` (mục 3) là 215 s và 268 s.

Không công cụ nào hết VRAM trong chuỗi đổi công cụ liên tục
(chọn → xoá → vẽ → tách nền → chọn → xoá → làm nét → vẽ).

## 3. Những gì đã chốt trong code

- **Tầng "GPU nhỏ"** = CUDA dưới 6 GB VRAM (`gpuTier` / `SMALL_GPU_VRAM_MB` trong
  `lib/image.ts`). `npm run check:image` có assert giữ các số này.
  - `sd15()`: vùng vẽ **512** (GPU lớn 768), **20 bước** (GPU lớn 28). Ở 768
    model không nằm trọn trong VRAM, mỗi bước ~4 s.
  - **Không dùng bản LCM cho GPU nhỏ.** Đã thử: 14 s thay vì 33 s, nhưng vẽ sai
    ý rõ rệt (xin "chậu cây" ra cái chậu rỗng, còn sót viền vật cũ). Bản thường
    20 bước ra đúng. LCM chỉ còn dùng cho CPU.
  - `remove()`: vùng cắt **1024** (GPU lớn 1536). LaMa ở 1024² đỉnh 881 MB.
  - `select()`: **1 vòng tinh chỉnh** (GPU lớn 2) — 10,7 s so với 15,5 s.
- **`DevBoxLama`**: gọi `mm.free_memory(...)` trước khi đưa model lên GPU
  (`LAMA_BYTES_PER_PIXEL = 800`, đo ~650), hết VRAM thì chạy lại bằng CPU, ghi
  đỉnh VRAM vào log engine.
- **`_dilate` tách trục** (ngang rồi dọc, kết quả giống hệt kernel vuông): bước
  dán của ảnh lớn từng mất hơn 3 phút vì kernel 141×141. Lỗi này có cả trên CPU.
- **Nhả model khi đổi công cụ** (`FREE_ON_SWITCH` trong `lib/imageServer.ts`):
  bật cho CPU và GPU nhỏ. Đo cả hai kiểu — không nhả cũng không hết VRAM, nhưng
  lượt vẽ sau đó chậm hơn (47,7 s so với 35,3 s).
- **Cờ `--reserve-vram`: không cần.** ComfyUI trên Windows đã tự dành 600 MB
  (`EXTRA_RESERVED_VRAM` trong `comfy/model_management.py`).
- **Lấy ảnh kết quả**: tin "xong" trên WebSocket có khi tới trước lúc engine ghi
  `/history` → `runGraph` hỏi lại tối đa 6 s thay vì báo "không trả ảnh".

## 4. "Sửa theo câu lệnh" trên máy 3 GB = "Làm giúp"

Qwen-Image-Edit (31 GB) vẫn khoá bằng `EDIT_MIN_VRAM_MB` — đúng, đừng hạ.
Thay vào đó ô **Trợ lý › Làm giúp** (Ctrl+Enter):

1. Trợ lý (Claude, `lib/imageAssist.ts` → `autoPlanQuestion`) nhìn ảnh + đọc yêu
   cầu tiếng Việt, trả về tối đa 4 bước (`AutoStep` trong `lib/image.ts`):
   công cụ, tên vật thể tiếng Anh, một điểm trên vật thể, khung phụ cho bóng đổ,
   mô tả tiếng Anh cho model vẽ.
2. Server (`runAutoStart` / `executeAuto` trong `lib/imageServer.ts`) lọc lại kế
   hoạch, tự tìm vùng — SAM theo tên → theo điểm → khung chữ nhật — nới mask theo
   cỡ vật thể, rồi chạy các công cụ nối nhau trong MỘT job. Mỗi bước là một
   phiên bản trong lịch sử.
3. Xong thì trợ lý tự so ảnh trước / sau và nhận xét.

Đo trên máy này (`npm run check:image-auto`, ảnh thử 960×640, kể cả ~15 s khởi
động engine):

| Yêu cầu | Kế hoạch trợ lý lập | Tổng |
|---|---|---|
| "bỏ quả bóng đỏ đi" | remove + khoanh bóng đổ | 32 s |
| "đổi hộp xanh thành một chậu cây xanh" | inpaint | 89 s (28 bước) |
| "bỏ quả bóng đỏ, đổi tam giác vàng thành một quả cam, rồi làm ảnh ấm hơn" | remove → inpaint → adjust | 73 s |

Trợ lý trả kế hoạch trong 5–7 s, toạ độ điểm chỉ đúng vật thể ở cả ba lần.

### Ghép người từ ảnh kèm, thay nền (đo trên ẢNH CHỤP THẬT 1400×933)

Hai việc người dùng làm nhiều nhất. Ô Trợ lý có nút **＋ Ảnh kèm** (hoặc dán ảnh
vào ô yêu cầu) để đưa ảnh thứ hai; trợ lý nhận cả hai ảnh.

- **`insert`** (`autoInsert`): BiRefNet tách chủ thể khỏi ảnh kèm → đặt vào khung
  trợ lý chỉ (giữ tỉ lệ, canh đáy-giữa, lật ngang nếu cần) → khớp tông nhẹ theo
  vùng xung quanh → bóng tiếp đất nếu chủ thể đứng trên mặt đất. **Không vẽ lại
  bên trong chủ thể** — SD 1.5 sẽ đổi mặt người; chỉ "hoà mép" trên một dải hẹp
  quanh viền, và chỉ khi chủ thể đủ lớn (√diện tích ≥ 160 px).
- **`background`** (`autoBackground`): tách chủ thể, rồi hoặc vẽ nền mới theo
  mô tả (inpaint trên vùng ngoài chủ thể), hoặc lấy ảnh kèm làm nền.
- **Lưới toạ độ.** Lượt thử đầu trợ lý đặt người LƠ LỬNG giữa tán cây (ước lượng
  toạ độ bằng mắt lệch ~0,2 chiều cao ảnh). Gửi kèm bản ảnh có kẻ vạch 0.1 ghi số
  (`versionImage(..., { grid: true })`, `?grid=1`) thì nó đặt đúng mặt bờ kè
  ngay lượt đầu. Đừng bỏ ảnh lưới khỏi câu hỏi.
- **Vòng tự kiểm.** Xong thì trợ lý so trước / sau (kèm bản có lưới) và trả
  `{ok, review, steps}`; chưa đạt mà sửa được thì chạy lại MỘT lần từ ảnh gốc
  với kế hoạch đã sửa (`reviewAutoRun`, `AUTO_ROUNDS = 2`).

| Yêu cầu | Kế hoạch | Engine | Kết quả (đã xem ảnh) |
|---|---|---|---|
| "ghép người này vào ảnh, cho đứng trên bờ kè bên phải" | insert + bóng | 15 s | đứng đúng mặt kè, cỡ khớp người đi bộ sẵn có |
| "ghép cô gái này vào góc dưới bên phải, kiểu cận cảnh" | insert (lật ngang) → hoà mép → adjust | 53 s | mặt giữ nguyên; viền tóc hơi ngả xanh |
| "đổi nền thành rừng thông có sương mù buổi sáng" | background → adjust | 54 s | nền mới liền, người giữ nguyên; tóc bay bị gọn lại chút |

Trợ lý lập kế hoạch 7–16 s (hai ba ảnh đính kèm), kiểm kết quả 6–12 s.

## 5. Cách đo

```
npm run image:setup                      # cài engine (tự chọn cu126 / cu130)
npm run check:image                      # đối chiếu mọi graph với /object_info
npm run check:image -- --run             # chạy thật, in thời gian + đỉnh VRAM từng công cụ
npm run check:image -- --run --only=inpaint,select --keep=<thư mục>
npm run check:image-auto                 # "Làm giúp" trọn luồng: trợ lý → engine
npm run check:image-auto -- --image=<file> --wish="…" --keep=<thư mục>
npm run check:image-auto -- --image=<cảnh> --ref=<ảnh người> --wish="ghép người này vào…"
npm run check:image-auto -- --plan='{"steps":[…]}'   # bỏ qua trợ lý, chỉ thử engine
```

Log engine: hộp thoại Engine › Nhật ký (có dòng `[devbox] LaMa WxH — đỉnh VRAM`).

## 6. Chưa làm / chưa đo

- **Giao diện "Làm giúp" (nút, ô Ảnh kèm, vòng tự sửa) chưa được bấm thử trong
  app thật** — mới kiểm bằng `check:image-auto` (đúng đường server + đúng câu
  hỏi trợ lý), type-check và build production.
- Ghép / thay nền mới thử 3 ảnh chụp thật. Chưa thử: ảnh kèm có nhiều người (BiRefNet
  lấy "chủ thể chính", không chọn được một người trong nhóm), ảnh kèm nền rối,
  thay nền bằng ảnh kèm (`source: "attached"` — code có, chưa chạy thật).
- Vòng tự sửa chưa từng phải kích hoạt trong các lượt thử (trợ lý đều chấm đạt)
  → nhánh "chạy lại với kế hoạch đã sửa" chưa có lượt chạy thật nào.
- Viền tóc chủ thể ghép còn ngả màu nền cũ; nền vẽ mới hơi mềm (vẽ ở ~512 rồi
  phóng lên).
- Xoá / vẽ lại theo tên (SAM) mới thử trên ảnh dựng bằng SVG. SAM theo tên với
  cụm từ dài hoặc vật nhỏ có thể trượt — khi đó server lùi về điểm trợ lý chỉ,
  rồi khung chữ nhật.
- Làm nét ảnh trên ~12 MP: model chỉ có ×4 nên ×2 vẫn dựng ×4 rồi thu lại — rất
  lâu trên card này, chưa đo xong.
- Tầng "GPU nhỏ" đặt ngưỡng 6 GB nhưng chỉ đo ở 3 GB. Card 4 GB có thể chạy được
  768; chưa có máy để thử.
- InstructPix2Pix (7,7 GB) không làm — "Làm giúp" đã phủ nhu cầu đó.

## 7. Bẫy đã gặp

- sharp: buffer raw 1 kênh đi qua pipeline ra 3 kênh trừ khi
  `.toColourspace('b-w')` trước `.raw()`; `removeAlpha().joinChannel()` trong
  cùng pipeline làm mất alpha.
- Engine dùng hết CPU/GPU làm server trả lời chậm → poll tiến độ phải chịu hụt.
- `SAM3_Detect`: mỗi `refine_iterations` chạy lại cả model.
- Dừng script đo giữa chừng để lại engine mồ côi (pid trong
  `data/comfyui/.devbox-run.json`) — lượt sau sẽ dùng lại đúng engine đang bận đó.
- Kiểm bản production: `NEXT_DIST_DIR=.next-verify npx next build`, đừng đè
  `.next` của app đang mở.
