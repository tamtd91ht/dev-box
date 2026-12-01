// Tab Ảnh ↔ trợ lý AI của Dev Box (app/api/ai — `claude -p` trên máy, KHÔNG có
// công cụ). Trợ lý làm phần engine sinh ảnh không làm được: HIỂU ảnh và yêu cầu
// tiếng Việt mơ hồ, rồi chọn công cụ + viết mô tả tiếng Anh cho model; và NHÌN
// kết quả để chỉ ra lỗi. Người dùng vẫn là người bấm chạy — trợ lý chỉ điền sẵn.
//
// Dùng chung hàng đợi với khung chat trợ lý: app một người dùng, mỗi lúc một câu
// hỏi — hỏi ở đây sẽ dừng câu đang trả lời dở bên khung chat (và ngược lại).

import { apiFetch } from './apiFetch';
import { AUTO_MAX_STEPS, TOOLS, type AutoStep, type ToolId } from './image';
import { gridUrl, previewUrl } from './imageClient';

export interface Plan {
  tool: ToolId | 'crop' | 'rotate' | 'resize' | 'adjust' | 'none';
  /** Mô tả tiếng Anh cho model (inpaint / harmonize / edit). */
  prompt: string;
  /** Cần tô vùng nào — một câu tiếng Việt cho người dùng; '' = không cần tô. */
  mask: string;
  adjust?: { brightness?: number; contrast?: number; saturation?: number; warmth?: number; sharpen?: number };
  /** Vì sao chọn cách này / điều cần lưu ý — một hai câu tiếng Việt. */
  why: string;
}

async function post(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const r = await apiFetch('/api/ai', { method: 'POST', body: JSON.stringify(body), timeoutMs: 60_000 });
  const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!j.ok) throw new Error(String(j.error ?? `HTTP ${r.status}`));
  return j;
}

/** Ảnh phiên bản `v` thu về cạnh dài 1024, dạng đính kèm cho trợ lý. */
async function attach(doc: string, v: number, name: string, grid = false) {
  const res = await fetch(grid ? gridUrl(doc, v, 1024) : previewUrl(doc, v, 1024), { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error('Không lấy được ảnh để gửi trợ lý.');
  const blob = await res.blob();
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { kind: 'image' as const, name, mediaType: blob.type === 'image/png' ? 'image/png' : 'image/jpeg', data: btoa(bin) };
}

/** Hỏi trợ lý, chờ trả lời đầy đủ. `signal` để người dùng bấm Dừng. */
async function ask(question: string, attachments: unknown[], signal: AbortSignal): Promise<string> {
  const { id } = (await post({ action: 'ask', question, attachments, screen: 'Ảnh — trình chỉnh sửa ảnh' })) as { id?: string };
  if (!id) throw new Error('Trợ lý không nhận câu hỏi.');
  let text = '';
  let from = 0;
  for (;;) {
    if (signal.aborted) { void post({ action: 'stop', id }).catch(() => {}); throw new Error('Đã dừng.'); }
    await new Promise((r) => setTimeout(r, 600));
    const { result } = (await post({ action: 'poll', id, from })) as { result: { text: string; next: number; done: boolean; error: string | null } };
    text += result.text;
    from = result.next;
    if (result.error) throw new Error(result.error);
    if (result.done) return text;
  }
}

/** Mô tả tiếng Việt → một dòng tiếng Anh cho model sinh ảnh (chúng gần như chỉ
 *  hiểu tiếng Anh; gõ tiếng Việt thì kết quả lệch hẳn ý). */
export async function toEnglish(text: string, signal: AbortSignal): Promise<string> {
  const out = await ask(`Dịch mô tả sau sang tiếng Anh để làm prompt cho model sinh ảnh. Giữ đúng ý, cụ thể, không thêm chi tiết mới. Trả lời CHỈ một dòng tiếng Anh, không ngoặc kép, không giải thích:

${text}`, [], signal);
  const line = out.trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
  const clean = line.replace(/^["'`]+|["'`]+$/g, '').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').trim();
  if (!clean || /[^\x00-\x7f]/.test(clean)) throw new Error('trợ lý không trả về bản dịch dùng được');
  return clean.slice(0, 1500);
}

/** Trợ lý xem ảnh + yêu cầu, đề xuất công cụ và tham số. */
export async function planEdit(doc: string, v: number, wish: string, ready: Record<string, boolean>, signal: AbortSignal): Promise<Plan> {
  const tools = [
    ...TOOLS.map((t) => `- ${t.id}: ${t.label} — ${t.desc} ${t.mask === 'required' ? '[cần tô vùng]' : t.mask === 'optional' ? '[tô vùng tuỳ chọn]' : ''}${t.prompt !== 'none' ? ' [cần mô tả tiếng Anh]' : ''}${ready[t.id] ? '' : ' (CHƯA DÙNG ĐƯỢC trên máy này)'}`),
    '- crop / rotate / resize: cắt, xoay, đổi cỡ — người dùng tự kéo trên ảnh',
    '- adjust: chỉnh màu — trả kèm "adjust" với brightness, contrast, saturation, warmth, sharpen (mỗi giá trị −100..100, 0 = không đổi)',
    '- none: không công cụ nào làm được điều này',
  ].join('\n');
  const q = `Tôi đang sửa bức ảnh đính kèm trong tab Ảnh của Dev Box và muốn: "${wish.replace(/"/g, "'")}".

Các công cụ có sẵn:
${tools}

Hãy NHÌN ảnh rồi chọn MỘT công cụ hợp nhất cho bước tiếp theo (ưu tiên công cụ dùng được trên máy này; việc chỉ cần chỉnh màu thì chọn adjust chứ đừng dùng AI). Trả lời CHỈ bằng đúng một khối JSON, không thêm chữ nào khác:
{"tool":"…","prompt":"mô tả TIẾNG ANH cụ thể cho model, bám theo ánh sáng / chất liệu / phong cách đang có trong ảnh; rỗng nếu công cụ không cần","mask":"một câu tiếng Việt nói rõ cần tô lên đâu trong ảnh; rỗng nếu không cần tô","adjust":{},"why":"một hai câu tiếng Việt: vì sao chọn vậy, cần lưu ý gì"}`;
  const text = await ask(q, [await attach(doc, v, 'anh-dang-sua.jpg')], signal);
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error(`Trợ lý trả lời không đúng dạng: ${text.slice(0, 200)}`);
  let p: Partial<Plan>;
  try { p = JSON.parse(m[0]) as Partial<Plan>; } catch { throw new Error(`Trợ lý trả lời không đúng dạng: ${text.slice(0, 200)}`); }
  const known = new Set<string>([...TOOLS.map((t) => t.id), 'crop', 'rotate', 'resize', 'adjust', 'none']);
  return {
    tool: (known.has(String(p.tool)) ? p.tool : 'none') as Plan['tool'],
    prompt: typeof p.prompt === 'string' ? p.prompt.slice(0, 1500) : '',
    mask: typeof p.mask === 'string' ? p.mask.slice(0, 300) : '',
    adjust: p.adjust && typeof p.adjust === 'object' ? p.adjust : undefined,
    why: typeof p.why === 'string' ? p.why.slice(0, 600) : '',
  };
}

export interface AutoPlan {
  steps: AutoStep[];
  /** Một hai câu tiếng Việt: sẽ làm gì — hoặc vì sao không làm được (steps rỗng). */
  why: string;
}

/** Phần mô tả công cụ + luật chỉ vùng của câu hỏi "Làm giúp". Tách riêng để
 *  scripts/check-image-auto.ts hỏi trợ lý bằng ĐÚNG câu chữ app dùng. */
export function autoPlanQuestion(wish: string, w: number, h: number, ready: Record<string, boolean>, hasRef = false): string {
  const off = (id: string) => (ready[id] ? '' : ' (CHƯA DÙNG ĐƯỢC trên máy này — đừng dùng)');
  const noRef = hasRef ? '' : ' (KHÔNG có ảnh kèm trong lượt này — đừng dùng)';
  return `Tôi đang sửa bức ảnh "anh-dang-sua" đính kèm (${w}×${h} px) trong tab Ảnh của Dev Box${hasRef ? ', và đưa thêm ẢNH KÈM "anh-kem" (ảnh thứ hai) để lấy người / vật / nền từ đó' : ''}. Tôi muốn: "${wish.replace(/"/g, "'")}".

Ảnh "anh-luoi" là CHÍNH ảnh đang sửa có kẻ thêm lưới toạ độ: vạch dọc x=.1 … x=.9 (x tính từ mép trái), vạch ngang y=.1 … y=.9 (y tính từ mép trên). Mọi toạ độ bạn trả về phải ĐỌC từ lưới này, đừng ước lượng bằng mắt; lưới không có trong ảnh thật.

Bạn LẬP KẾ HOẠCH, rồi một engine sẽ TỰ CHẠY từng bước — không có người tô vùng hay sửa mô tả giúp bạn. Các bước dùng được:
- remove: xoá hẳn một vật thể có sẵn, nền được dựng lại từ xung quanh. Cần vùng.${off('remove')}
- inpaint: vẽ lại một vùng theo mô tả TIẾNG ANH — thay vật này bằng vật khác, đổi màu / chất liệu, thêm vật mới. Cần vùng + "prompt". Model là Stable Diffusion 1.5 chạy ở ~512px: prompt ngắn, cụ thể (vật gì, màu, chất liệu, ánh sáng khớp ảnh); nó KHÔNG viết được chữ và vẽ kém mặt người / bàn tay cận cảnh.${off('inpaint')}
- harmonize: làm một vùng liền với xung quanh (ánh sáng, tông, mép ghép), giữ hình khối. Cần vùng; "strength" 0.15–0.75 (mặc định 0.4); "prompt" tuỳ chọn.${off('harmonize')}
- cutout: tách nền CẢ ảnh, giữ chủ thể. "background": "transparent" | "white" | "black" | "blur" | "#rrggbb".${off('cutout')}
- upscale: làm nét + phóng to cả ảnh. "scale": 2 hoặc 4.${off('upscale')}
- insert: GHÉP chủ thể chính (người / con vật / đồ vật) của ẢNH KÈM vào ảnh đang sửa. Engine tự tách chủ thể khỏi nền của ảnh kèm, giữ nguyên tỉ lệ và KHÔNG vẽ lại nó (mặt người giữ nguyên). Cần "box": [x0, y0, x1, y1] (0..1) trên ẢNH ĐANG SỬA — khung mà chủ thể sẽ nằm gọn bên trong, canh giữa theo chiều ngang và CHẠM ĐÁY khung. Chọn khung đúng phối cảnh: chiều cao khung = chiều cao chủ thể nên có ở vị trí đó (so với người, cửa, xe… đã có trong ảnh), đáy khung = chỗ chân chạm đất; ảnh kèm chỉ có nửa người thì cho đáy khung = mép dưới ảnh (y1 = 1). "flip": true nếu hướng nhìn / hướng sáng của chủ thể ngược với cảnh. "shadow": true khi chủ thể đứng trên mặt đất và thấy cả chân. "prompt": mô tả tiếng Anh NGẮN về cảnh quanh chỗ ghép (để hoà mép).${off('cutout')}${noRef}
- background: THAY NỀN, giữ nguyên chủ thể chính của ảnh đang sửa. Hoặc "prompt": mô tả tiếng Anh NỀN MỚI (chỉ tả nền: nơi chốn, ánh sáng, độ mờ — đừng nhắc tới chủ thể), hoặc "source": "attached" để lấy ẢNH KÈM làm nền mới${hasRef ? '' : ' (lượt này không có ảnh kèm — chỉ dùng "prompt")'}. Nền vẽ ra hơi mềm, hợp kiểu nền mờ sau chủ thể.${ready.cutout && ready.inpaint ? '' : ' (CHƯA DÙNG ĐƯỢC trên máy này — đừng dùng)'}
- adjust: chỉnh màu cả ảnh. "adjust": {"brightness","contrast","saturation","warmth","sharpen"}, mỗi giá trị −100..100.

Cách CHỈ VÙNG cho remove / inpaint / harmonize${ready.select ? '' : ' (máy này CHƯA có công cụ tìm vật thể — chỉ dùng được "box")'}:
- "target": tên vật thể CÓ SẴN trong ảnh, tiếng Anh, 1–4 từ, kiểu danh từ ("red car", "dog", "power lines"). Engine tìm MỌI vật mang tên đó.
- "point": [x, y] một điểm nằm chắc chắn TRÊN vật thể đó (giữa thân nó), toạ độ 0..1 — x tính từ mép trái, y từ mép trên.
- "single": true khi ảnh có nhiều vật cùng loại mà chỉ sửa MỘT (engine sẽ chọn theo "point").
- "extra": [[x0, y0, x1, y1], …] (chỉ cho remove, tối đa 3 khung, 0..1) — phần dính liền vật thể mà KHÔNG thuộc về nó nhưng phải mất theo: bóng đổ trên sàn, hình phản chiếu. Khung ôm sát phần đó. Không có thì bỏ trống.
- "box": [x0, y0, x1, y1] (0..1) khi phải vẽ THÊM vào chỗ chưa có vật thể nào, hoặc vùng cần sửa không phải một vật thể rõ ràng. Khung vừa đủ, đừng trùm cả ảnh.
Sửa vật có sẵn thì luôn cho CẢ "target" lẫn "point".

Ghép người rồi thường nên thêm MỘT bước adjust nhẹ nếu tông cả ảnh cần thống nhất; đừng dùng inpaint để "vẽ" một người cụ thể — muốn có đúng người trong ảnh kèm thì chỉ có insert.

Luật: ít bước nhất có thể, tối đa ${AUTO_MAX_STEPS}; việc chỉ cần chỉnh màu thì dùng adjust chứ đừng vẽ lại; thay / đổi một vật = MỘT bước inpaint trên chính vật đó (không cần remove trước). Nếu các công cụ trên không làm được yêu cầu (đổi cả bối cảnh, đổi tư thế, thêm chữ…) thì trả "steps": [] và nói rõ lý do trong "why".

Hãy NHÌN ảnh rồi trả lời CHỈ bằng đúng một khối JSON, không thêm chữ nào khác:
{"steps":[{"tool":"…","target":"…","point":[0.5,0.5],"single":false,"extra":[],"box":null,"flip":false,"shadow":false,"source":null,"prompt":"…","label":"một câu tiếng Việt: bước này làm gì"}],"why":"một hai câu tiếng Việt: sẽ làm gì, cần lưu ý gì"}`;
}

/** Đọc câu trả lời của trợ lý thành kế hoạch. Server (runAutoStart) mới là nơi lọc chặt từng trường. */
export function parseAutoPlan(text: string): AutoPlan {
  const m = text.match(/\{[\s\S]*\}/);
  let p: { steps?: unknown; why?: unknown } | null = null;
  try { p = m ? JSON.parse(m[0]) as { steps?: unknown; why?: unknown } : null; } catch { /* báo lỗi bên dưới */ }
  if (!p) throw new Error(`Trợ lý trả lời không đúng dạng: ${text.slice(0, 200)}`);
  const steps = (Array.isArray(p.steps) ? p.steps : []).filter((x): x is AutoStep => !!x && typeof x === 'object' && typeof (x as AutoStep).tool === 'string');
  return { steps: steps.slice(0, AUTO_MAX_STEPS), why: typeof p.why === 'string' ? p.why.slice(0, 600) : '' };
}

/** "Làm giúp": trợ lý xem ảnh + yêu cầu, viết chuỗi bước cho engine tự chạy. */
export async function planAuto(
  doc: string, v: number, w: number, h: number, wish: string, ready: Record<string, boolean>, signal: AbortSignal,
  ref?: { doc: string; v: number } | null,
): Promise<AutoPlan> {
  const files = [await attach(doc, v, 'anh-dang-sua.jpg'), await attach(doc, v, 'anh-luoi.jpg', true)];
  if (ref) files.push(await attach(ref.doc, ref.v, 'anh-kem.jpg'));
  return parseAutoPlan(await ask(autoPlanQuestion(wish, w, h, ready, !!ref), files, signal));
}

export interface AutoVerdict {
  ok: boolean;
  /** Nhận xét ngắn tiếng Việt cho người dùng. */
  review: string;
  /** Kế hoạch ĐÃ SỬA để chạy lại từ ảnh gốc — rỗng khi đạt, hoặc khi sửa bằng công cụ này không được. */
  steps: AutoStep[];
}

/** Câu hỏi "kiểm kết quả Làm giúp": trợ lý so trước / sau, chưa đạt thì viết lại kế hoạch. */
export function autoReviewQuestion(wish: string, ran: AutoStep[], hasRef: boolean): string {
  return `Tôi nhờ bạn sửa ảnh theo yêu cầu: "${wish.replace(/"/g, "'")}". Kế hoạch bạn lập và engine ĐÃ CHẠY:
${JSON.stringify(ran)}

Ảnh đính kèm: "truoc" = ảnh gốc, "sau" = kết quả, "sau-luoi" = kết quả có kẻ lưới toạ độ (vạch x=.1 … x=.9 từ trái, y=.1 … y=.9 từ trên)${hasRef ? ', "anh-kem" = ảnh kèm tôi đưa' : ''}.

So "truoc" với "sau" và chấm xem yêu cầu đã ĐẠT chưa. Soi kỹ: vật ghép có đứng đúng chỗ không (chân chạm mặt đất / mặt sàn chứ không lơ lửng, không chìm), cỡ có hợp phối cảnh so với người và vật quanh đó không, vật cần xoá đã mất hẳn chưa, nền mới có đúng ý không, có chỗ nào méo / lộ viền không.

Trả lời CHỈ bằng đúng một khối JSON:
{"ok":true hoặc false,"review":"tối đa 3 câu tiếng Việt: đạt / chưa đạt vì sao, lỗi nằm ở đâu","steps":[…]}
- Đạt, hoặc lỗi nhỏ không đáng chạy lại: "ok": true, "steps": [].
- Chưa đạt và SỬA ĐƯỢC bằng cách đổi tham số: "ok": false và "steps" = TOÀN BỘ kế hoạch đã sửa (cùng định dạng như trên), sẽ được chạy lại TỪ ẢNH GỐC "truoc". Toạ độ mới phải ĐỌC từ lưới — ví dụ vật ghép đang lơ lửng thì dời đáy "box" xuống đúng vạch nơi mặt đất nằm.
- Chưa đạt nhưng các công cụ này không sửa nổi: "ok": false, "steps": [].`;
}

export function parseAutoVerdict(text: string): AutoVerdict {
  const m = text.match(/\{[\s\S]*\}/);
  let p: { ok?: unknown; review?: unknown; steps?: unknown } | null = null;
  try { p = m ? JSON.parse(m[0]) as { ok?: unknown; review?: unknown; steps?: unknown } : null; } catch { /* dưới */ }
  // Không đọc được thì coi như ĐẠT: thà dừng còn hơn chạy lại theo một câu trả lời hỏng.
  if (!p) return { ok: true, review: text.trim().slice(0, 600), steps: [] };
  const steps = (Array.isArray(p.steps) ? p.steps : []).filter((x): x is AutoStep => !!x && typeof x === 'object' && typeof (x as AutoStep).tool === 'string');
  return { ok: p.ok !== false, review: typeof p.review === 'string' ? p.review.slice(0, 600) : '', steps: steps.slice(0, AUTO_MAX_STEPS) };
}

/** Trợ lý kiểm kết quả "Làm giúp"; chưa đạt thì trả kế hoạch đã sửa để chạy lại. */
export async function reviewAutoRun(
  doc: string, before: number, after: number, wish: string, ran: AutoStep[], signal: AbortSignal, ref?: { doc: string; v: number } | null,
): Promise<AutoVerdict> {
  const files = [await attach(doc, before, 'truoc.jpg'), await attach(doc, after, 'sau.jpg'), await attach(doc, after, 'sau-luoi.jpg', true)];
  if (ref) files.push(await attach(ref.doc, ref.v, 'anh-kem.jpg'));
  return parseAutoVerdict(await ask(autoReviewQuestion(wish, ran, !!ref), files, signal));
}

/** Trợ lý so ảnh trước / sau một bước sửa và nhận xét. Trả chữ Markdown ngắn. */
export async function reviewEdit(doc: string, before: number, after: number, what: string, signal: AbortSignal): Promise<string> {
  const q = `Hai ảnh đính kèm: "truoc" là trước, "sau" là sau khi tôi chạy bước "${what.replace(/"/g, "'")}" trong tab Ảnh của Dev Box.
So hai ảnh và trả lời thật ngắn bằng tiếng Việt (tối đa 5 dòng, không tiêu đề):
- Dòng đầu: "Đạt" hoặc "Chưa đạt" + lý do trong một câu.
- Nếu thấy lỗi (viền ghép lộ, lệch tông / ánh sáng, chi tiết méo, vật thể chưa mất hẳn, chỗ bị nhoè): nói rõ lỗi nằm Ở ĐÂU trong ảnh.
- Một gợi ý cụ thể cho bước tiếp (tô rộng hơn chỗ nào, sửa mô tả ra sao, dùng công cụ nào).`;
  return (await ask(q, [await attach(doc, before, 'truoc.jpg'), await attach(doc, after, 'sau.jpg')], signal)).trim();
}
