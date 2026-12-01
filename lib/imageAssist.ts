// Tab Ảnh ↔ trợ lý AI của Dev Box (app/api/ai — `claude -p` trên máy, KHÔNG có
// công cụ). Trợ lý làm phần engine sinh ảnh không làm được: HIỂU ảnh và yêu cầu
// tiếng Việt mơ hồ, rồi chọn công cụ + viết mô tả tiếng Anh cho model; và NHÌN
// kết quả để chỉ ra lỗi. Người dùng vẫn là người bấm chạy — trợ lý chỉ điền sẵn.
//
// Dùng chung hàng đợi với khung chat trợ lý: app một người dùng, mỗi lúc một câu
// hỏi — hỏi ở đây sẽ dừng câu đang trả lời dở bên khung chat (và ngược lại).

import { apiFetch } from './apiFetch';
import { TOOLS, type ToolId } from './image';
import { previewUrl } from './imageClient';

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
async function attach(doc: string, v: number, name: string) {
  const res = await fetch(previewUrl(doc, v, 1024), { signal: AbortSignal.timeout(60_000) });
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

/** Trợ lý so ảnh trước / sau một bước sửa và nhận xét. Trả chữ Markdown ngắn. */
export async function reviewEdit(doc: string, before: number, after: number, what: string, signal: AbortSignal): Promise<string> {
  const q = `Hai ảnh đính kèm: "truoc" là trước, "sau" là sau khi tôi chạy bước "${what.replace(/"/g, "'")}" trong tab Ảnh của Dev Box.
So hai ảnh và trả lời thật ngắn bằng tiếng Việt (tối đa 5 dòng, không tiêu đề):
- Dòng đầu: "Đạt" hoặc "Chưa đạt" + lý do trong một câu.
- Nếu thấy lỗi (viền ghép lộ, lệch tông / ánh sáng, chi tiết méo, vật thể chưa mất hẳn, chỗ bị nhoè): nói rõ lỗi nằm Ở ĐÂU trong ảnh.
- Một gợi ý cụ thể cho bước tiếp (tô rộng hơn chỗ nào, sửa mô tả ra sao, dùng công cụ nào).`;
  return (await ask(q, [await attach(doc, before, 'truoc.jpg'), await attach(doc, after, 'sau.jpg')], signal)).trim();
}
