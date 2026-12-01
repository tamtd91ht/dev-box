'use client';

// Tab Ảnh — trình chỉnh sửa ảnh.
//
//   · CƠ BẢN (cắt, xoay, đổi cỡ, chỉnh màu): làm ngay bằng sharp phía server,
//     không cần engine.
//   · AI (xoá vật thể, tách nền, làm nét, vẽ lại vùng chọn, hài hoà, sửa theo câu
//     lệnh): chạy qua engine ComfyUI — engine CHỈ bật khi bấm chạy, tự tắt khi rảnh.
//     Công cụ máy này không chạy nổi (thiếu GPU / chưa tải model) vẫn hiện, kèm
//     lý do và lối tới hộp thoại Engine.
//
// Renderer chỉ giữ: tài liệu đang mở, con trỏ lịch sử, và lớp tô vùng (mask).
// Ảnh ở mọi phiên bản nằm phía server (lib/imageServer.ts) — mỗi thao tác là một
// phiên bản mới, hoàn tác chỉ là lùi con trỏ, file gốc không bị đụng tới khi
// chưa bấm Lưu.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AUTO_LABELS, IMAGE_EXT_RE, IMAGE_EXTS, TOOLS, type AutoStep, type BasicOp, type DocView, type EngineView, type JobView, type RunOptions, type ToolId, type VersionView } from '@/lib/image';
import { imageApi, jobMaskUrl, jobPreviewUrl, previewUrl, versionUrl } from '@/lib/imageClient';
import { planAuto, planEdit, reviewAutoRun, reviewEdit, toEnglish, type AutoPlan, type Plan } from '@/lib/imageAssist';
import { droppedFiles, isFileDrag } from '@/lib/fileDrop';
import FolderPicker from '../FolderPicker';
import EnginePanel from './EnginePanel';
import './image.css';

export interface ImageApi { openFile: (path: string) => void }

type BasicTool = 'crop' | 'rotate' | 'resize' | 'adjust';
type Active = BasicTool | ToolId | null;
interface Rect { x: number; y: number; w: number; h: number }
interface Hist { list: VersionView[]; idx: number }

const BASIC: { id: BasicTool; label: string; icon: string }[] = [
  { id: 'crop', label: 'Cắt', icon: '⛶' },
  { id: 'rotate', label: 'Xoay · Lật', icon: '⟳' },
  { id: 'resize', label: 'Đổi cỡ', icon: '⤢' },
  { id: 'adjust', label: 'Chỉnh màu', icon: '◐' },
];
const ASPECTS: { label: string; v: number | null | 'orig' }[] = [
  { label: 'Tự do', v: null }, { label: 'Gốc', v: 'orig' }, { label: '1:1', v: 1 }, { label: '4:3', v: 4 / 3 },
  { label: '3:2', v: 3 / 2 }, { label: '16:9', v: 16 / 9 }, { label: '9:16', v: 9 / 16 },
];
const ADJ0 = { brightness: 0, contrast: 0, saturation: 0, warmth: 0, sharpen: 0 };
const ADJ_LABEL: Record<keyof typeof ADJ0, string> = {
  brightness: 'Độ sáng', contrast: 'Tương phản', saturation: 'Độ đậm màu', warmth: 'Ấm · Lạnh', sharpen: 'Nét · Mờ',
};
/** Lớp tô vùng vẽ ở cỡ tối đa này (cạnh dài) — server phóng lại đúng cỡ ảnh. */
const MASK_MAX = 2048;
/** Ảnh lớn hơn cỡ này được HIỂN THỊ bằng bản thu nhỏ khi đang xem thu nhỏ — nạp
 *  một PNG 24MP vài chục MB mỗi lần đổi bước là chậm thấy rõ. Xử lý vẫn trên ảnh gốc. */
const DISPLAY_MAX = 2560;
const MASK_COLOR = '#ff2d78';
const LAST_DOC = 'image.lastDoc';
const PICK_EXTS = IMAGE_EXTS.map((e) => e.slice(1));

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const typing = (el: EventTarget | null) => el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

/** Kéo khung cắt: `mode` = 'new' | 'move' | tổ hợp cạnh n/s/e/w. */
function dragRect(start: Rect, mode: string, a: { x: number; y: number }, p: { x: number; y: number }, W: number, H: number, aspect: number | null): Rect {
  if (mode === 'move') {
    return { ...start, x: clamp(start.x + p.x - a.x, 0, W - start.w), y: clamp(start.y + p.y - a.y, 0, H - start.h) };
  }
  let l = start.x, r = start.x + start.w, t = start.y, b = start.y + start.h;
  if (mode === 'new') { l = a.x; r = p.x; t = a.y; b = p.y; }
  else {
    if (mode.includes('w')) l = p.x;
    if (mode.includes('e')) r = p.x;
    if (mode.includes('n')) t = p.y;
    if (mode.includes('s')) b = p.y;
  }
  const flipX = r < l, flipY = b < t;
  let x0 = clamp(Math.min(l, r), 0, W), x1 = clamp(Math.max(l, r), 0, W);
  let y0 = clamp(Math.min(t, b), 0, H), y1 = clamp(Math.max(t, b), 0, H);
  if (aspect) {
    let w = x1 - x0, h = y1 - y0;
    if (w / Math.max(1, h) > aspect) w = h * aspect; else h = w / aspect;
    // Neo ở cạnh KHÔNG bị kéo, để khung không trượt khỏi tay.
    const anchorRight = mode === 'new' ? flipX : mode.includes('w');
    const anchorBottom = mode === 'new' ? flipY : mode.includes('n');
    if (anchorRight) x0 = x1 - w; else x1 = x0 + w;
    if (anchorBottom) y0 = y1 - h; else y1 = y0 + h;
  }
  return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}

/** Một lượt "Làm giúp" đang chạy: ảnh nguồn, yêu cầu, kế hoạch, ảnh kèm, lượt thứ mấy. */
interface AutoRun { v: number; wish: string; steps: AutoStep[]; ref: { doc: string; v: number } | null; round: number }
/** Số lượt tối đa: 1 lượt chính + 1 lượt trợ lý tự sửa. */
const AUTO_ROUNDS = 2;

export default function ImageWorkspace({ visible, onReady }: { visible: boolean; onReady?: (api: ImageApi) => void }) {
  const [engine, setEngine] = useState<EngineView | null>(null);
  const [doc, setDoc] = useState<DocView | null>(null);
  const [hist, setHist] = useState<Hist>({ list: [], idx: 0 });
  const cur = hist.list[hist.idx] ?? null;
  const [savedV, setSavedV] = useState<number | null>(null);
  const [active, setActive] = useState<Active>(null);
  const [zoom, setZoom] = useState(1);
  const [busy, setBusy] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const [job, setJob] = useState<JobView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [showEngine, setShowEngine] = useState(false);
  const [picker, setPicker] = useState<'open' | 'saveDir' | null>(null);
  const [saveAs, setSaveAs] = useState<{ path: string; exists: boolean } | null>(null);
  const [confirmSave, setConfirmSave] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [dropping, setDropping] = useState(false);

  // tham số công cụ
  const [brush, setBrush] = useState(48);
  const [erase, setErase] = useState(false);
  const [maskHas, setMaskHas] = useState(false);
  const [pickMode, setPickMode] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [bg, setBg] = useState<'transparent' | 'white' | 'black' | 'blur' | 'color'>('transparent');
  const [bgColor, setBgColor] = useState('#f2f2f2');
  const [scale, setScale] = useState<2 | 4>(2);
  /** null = tự chọn theo máy: CPU dùng model nhanh, GPU dùng model đẹp nhất. */
  const [quality, setQuality] = useState<'fast' | 'best' | null>(null);
  const [pickText, setPickText] = useState('');
  const [translating, setTranslating] = useState(false);
  const [strength, setStrength] = useState(0.4);
  const [keepUnchanged, setKeepUnchanged] = useState(true);
  const [adj, setAdj] = useState(ADJ0);
  const [adjUrl, setAdjUrl] = useState<string | null>(null);
  const [angle, setAngle] = useState(0);
  const [size, setSize] = useState({ w: 0, h: 0, lock: true });
  const [crop, setCrop] = useState<Rect | null>(null);
  const [aspect, setAspect] = useState<number | null>(null);
  // trợ lý AI: gợi ý công cụ + mô tả, và nhận xét kết quả
  const [wish, setWish] = useState('');
  const [assist, setAssist] = useState<{ busy: 'plan' | 'auto' | 'review' | null; plan: Plan | null; auto: AutoPlan | null; review: string | null; err: string | null }>({ busy: null, plan: null, auto: null, review: null, err: null });
  const assistAbort = useRef<AbortController | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const maskRef = useRef<HTMLCanvasElement | null>(null);
  const cursorRef = useRef<HTMLDivElement | null>(null);
  const draw = useRef<{ last: { x: number; y: number } } | null>(null);
  const cropDrag = useRef<{ mode: string; a: { x: number; y: number }; start: Rect } | null>(null);
  const points = useRef<{ x: number; y: number; neg?: boolean }[]>([]);
  /** Lượt AI vừa chạy — để "Thử kết quả khác" chạy lại đúng vùng tô + mô tả. */
  const lastRun = useRef<{ tool: ToolId; v: number; mask?: string; prompt: string; options: RunOptions } | null>(null);
  const jobKind = useRef<'tool' | 'select' | 'auto'>('tool');
  /** "Làm giúp" vừa chạy xong từ phiên bản nào — để trợ lý tự so trước / sau. */
  const autoFrom = useRef<AutoRun | null>(null);
  /** Ảnh kèm cho "Làm giúp" (người / vật / nền muốn lấy sang) — một tài liệu riêng phía server. */
  const [refImg, setRefImg] = useState<{ doc: string; name: string } | null>(null);
  const [refBusy, setRefBusy] = useState(false);
  const refInput = useRef<HTMLInputElement | null>(null);

  const toolDef = TOOLS.find((t) => t.id === active) ?? null;
  const toolState = (id: ToolId) => engine?.tools.find((t) => t.id === id) ?? { id, ready: false, reason: engine ? 'Chưa sẵn sàng.' : 'Đang đọc trạng thái engine…' };
  const usesMask = !!toolDef && toolDef.mask !== 'none';
  const running = !!jobId;
  const locked = busy || running || translating;
  const mk = cur ? Math.min(1, MASK_MAX / Math.max(cur.w, cur.h)) : 1;
  const mw = cur ? Math.max(1, Math.round(cur.w * mk)) : 1;
  const mh = cur ? Math.max(1, Math.round(cur.h * mk)) : 1;
  const dirty = !!cur && cur.v !== savedV && hist.list.length > 1;

  // ── engine: hỏi trạng thái, nhanh hơn khi đang có việc ─────────────────────
  const fast = !!engine && (engine.phase === 'installing' || engine.phase === 'starting' || engine.packs.some((p) => p.download)) || showEngine;
  const fastRef = useRef(fast);
  fastRef.current = fast;
  useEffect(() => {
    if (!visible) return;
    let stop = false;
    let t: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try { const e = await imageApi.status(); if (!stop) setEngine(e); } catch { /* server đang bận — lượt sau */ }
      if (!stop) t = setTimeout(tick, fastRef.current ? 1500 : 10_000);
    };
    void tick();
    return () => { stop = true; if (t) clearTimeout(t); };
  }, [visible, fast]);

  // ── tài liệu ───────────────────────────────────────────────────────────────
  const fit = useCallback((w: number, h: number) => {
    const st = stageRef.current;
    if (!st || !w || !h) return;
    setZoom(clamp(Math.min((st.clientWidth - 48) / w, (st.clientHeight - 48) / h, 1), 0.02, 8));
  }, []);

  const adopt = useCallback((d: DocView) => {
    setDoc(d);
    setHist({ list: d.versions, idx: d.versions.length - 1 });
    setSavedV(d.versions[d.versions.length - 1]?.v ?? null);
    setActive(null); setErr(null); setNote(null); setJob(null); setJobId(null); setSaveAs(null); setConfirmSave(false); setConfirmClose(false);
    lastRun.current = null;
    try { localStorage.setItem(LAST_DOC, d.id); } catch { /* không nhớ được cũng chẳng sao */ }
    const last = d.versions[d.versions.length - 1];
    if (last) requestAnimationFrame(() => fit(last.w, last.h));
  }, [fit]);

  /** Thoát khỏi ảnh đang sửa, về màn hình trống. Các phiên bản vẫn nằm phía server
   *  nhưng app không tự mở lại nữa — thay đổi chưa lưu coi như bỏ. */
  const closeDoc = () => {
    assistAbort.current?.abort();
    setDoc(null);
    setHist({ list: [], idx: 0 });
    setSavedV(null);
    setActive(null); setPickMode(false); setErr(null); setNote(null); setJob(null); setJobId(null);
    setSaveAs(null); setConfirmSave(false); setConfirmClose(false);
    setRefImg(null);
    setAssist({ busy: null, plan: null, auto: null, review: null, err: null });
    lastRun.current = null; autoFrom.current = null;
    try { localStorage.removeItem(LAST_DOC); } catch { /* bỏ qua */ }
  };

  const openPath = useCallback((p: string) => {
    setErr(null); setBusy(true);
    imageApi.open(p).then(adopt).catch((e: Error) => setErr(e.message)).finally(() => setBusy(false));
  }, [adopt]);

  const openBlob = useCallback((f: Blob, name: string) => {
    setErr(null); setBusy(true);
    imageApi.upload(f, name).then(adopt).catch((e: Error) => setErr(e.message)).finally(() => setBusy(false));
  }, [adopt]);

  useEffect(() => { onReady?.({ openFile: openPath }); }, [onReady, openPath]);

  // Mở lại ảnh đang sửa dở sau khi nạp lại trang (phiên bản vẫn nằm phía server).
  useEffect(() => {
    let id: string | null = null;
    try { id = localStorage.getItem(LAST_DOC); } catch { /* bỏ qua */ }
    if (!id) return;
    let stop = false;
    fetch('/api/image', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'doc.get', doc: id }) })
      .then((r) => r.json()).then((j: { ok?: boolean; result?: DocView }) => { if (!stop && j.ok && j.result) adopt(j.result); })
      .catch(() => { /* phiên cũ đã bị dọn */ });
    return () => { stop = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const push = useCallback((v: VersionView) => {
    setHist((s) => { const list = [...s.list.slice(0, s.idx + 1), v]; return { list, idx: list.length - 1 }; });
  }, []);
  const go = useCallback((idx: number) => {
    setHist((s) => (idx < 0 || idx >= s.list.length ? s : { ...s, idx }));
    setNote(null);
  }, []);

  // ── lớp tô vùng ────────────────────────────────────────────────────────────
  const clearMask = useCallback(() => {
    const c = maskRef.current;
    c?.getContext('2d')?.clearRect(0, 0, c.width, c.height);
    points.current = [];
    setMaskHas(false);
  }, []);

  // Đổi cỡ ảnh (cắt, phóng…) → canvas mask được dựng lại trống.
  useEffect(() => { setMaskHas(false); points.current = []; }, [mw, mh]);

  /** Mask → PNG trắng (vùng sửa) trên nền đen. */
  const exportMask = (): string | undefined => {
    const src = maskRef.current;
    if (!src || !maskHas) return undefined;
    const c = document.createElement('canvas');
    c.width = src.width; c.height = src.height;
    const ctx = c.getContext('2d')!;
    ctx.drawImage(src, 0, 0);
    ctx.globalCompositeOperation = 'source-in';
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.globalCompositeOperation = 'destination-over';
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, c.width, c.height);
    return c.toDataURL('image/png');
  };

  /** Nạp mask trắng-đen (kết quả "chọn vật thể", hoặc lượt chạy trước) vào lớp tô. */
  const loadMask = useCallback((url: string) => new Promise<void>((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = maskRef.current;
      if (!c) { resolve(); return; }
      const tmp = document.createElement('canvas');
      tmp.width = c.width; tmp.height = c.height;
      const tctx = tmp.getContext('2d', { willReadFrequently: true })!;
      tctx.drawImage(img, 0, 0, c.width, c.height);
      const data = tctx.getImageData(0, 0, c.width, c.height);
      const px = data.data;
      const [r, g, b] = [parseInt(MASK_COLOR.slice(1, 3), 16), parseInt(MASK_COLOR.slice(3, 5), 16), parseInt(MASK_COLOR.slice(5, 7), 16)];
      let any = false;
      for (let i = 0; i < px.length; i += 4) {
        const on = px[i] > 127;
        if (on) any = true;
        px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = on ? 255 : 0;
      }
      const ctx = c.getContext('2d')!;
      ctx.clearRect(0, 0, c.width, c.height);
      ctx.putImageData(data, 0, 0);
      setMaskHas(any);
      resolve();
    };
    img.onerror = () => reject(new Error('Không nạp được vùng chọn.'));
    img.src = url;
  }), []);

  const toImage = (e: { clientX: number; clientY: number }) => {
    const r = boxRef.current!.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * (cur?.w ?? 1), y: ((e.clientY - r.top) / r.height) * (cur?.h ?? 1) };
  };

  const stroke = (a: { x: number; y: number }, b: { x: number; y: number }) => {
    const ctx = maskRef.current?.getContext('2d');
    if (!ctx) return;
    ctx.globalCompositeOperation = erase ? 'destination-out' : 'source-over';
    ctx.strokeStyle = MASK_COLOR; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(1, brush * mk);
    ctx.beginPath(); ctx.moveTo(a.x * mk, a.y * mk); ctx.lineTo(b.x * mk + 0.01, b.y * mk + 0.01); ctx.stroke();
  };

  // ── job AI ─────────────────────────────────────────────────────────────────
  const start = useCallback(async (tool: ToolId, v: number, extra: { mask?: string; prompt?: string; options?: RunOptions }, kind: 'tool' | 'select' = 'tool') => {
    if (!doc) return;
    setErr(null); setNote(null);
    jobKind.current = kind;
    if (kind === 'tool') lastRun.current = { tool, v, mask: extra.mask, prompt: extra.prompt ?? '', options: extra.options ?? {} };
    try {
      const { id } = await imageApi.run(doc.id, v, tool, extra);
      setJob(null);
      setJobId(id);
    } catch (e) {
      setErr((e as Error).message);
    }
  }, [doc]);

  useEffect(() => {
    if (!jobId) return;
    let stop = false;
    let t: ReturnType<typeof setTimeout> | undefined;
    // Engine chạy model là CPU kín 100% — server có lúc trả lời poll rất chậm
    // hoặc quá hạn. Một lượt hỏi hụt KHÔNG có nghĩa job hỏng: hỏi lại, chỉ bỏ
    // cuộc khi hụt liên tiếp nhiều lần (server chết thật).
    let misses = 0;
    const tick = async () => {
      let j: JobView;
      try { j = await imageApi.poll(jobId); misses = 0; } catch (e) {
        if (stop) return;
        const gone = /Không còn lượt chạy/.test((e as Error).message);
        if (!gone && ++misses < 10) { t = setTimeout(tick, 2000); return; }
        setErr((e as Error).message); setJobId(null); setJob(null);
        return;
      }
      if (stop) return;
      setJob(j);
      if (j.status === 'done' || j.status === 'error' || j.status === 'cancelled') {
        setJobId(null);
        if (j.status === 'error') setErr(j.error ?? 'Lỗi không rõ.');
        else if (j.status === 'done' && jobKind.current === 'select') {
          loadMask(jobMaskUrl(j.id)).then(() => setNote('Đã chọn — tô thêm / xoá bớt nếu cần, rồi chạy công cụ.')).catch((e: Error) => setErr(e.message));
        } else if (j.status === 'done' && j.version) {
          // "Làm giúp" tạo mỗi bước một phiên bản — đưa hết vào lịch sử để lùi từng bước được.
          for (const ver of j.versions?.length ? j.versions : [j.version]) push(ver);
          clearMask();
          setNote(`Xong trong ${j.seconds} giây.${j.note ? ` ${j.note}` : ''}`);
          if (jobKind.current === 'auto' && autoFrom.current) reviewAuto(autoFrom.current, j.version.v);
        }
        return;
      }
      t = setTimeout(tick, 700);
    };
    void tick();
    return () => { stop = true; if (t) clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId, push, clearMask, loadMask]);

  const upQuality: 'fast' | 'best' = quality ?? (engine?.device === 'cuda' ? 'best' : 'fast');
  const runActive = async () => {
    if (!toolDef || !cur) return;
    const st = toolState(toolDef.id);
    if (!st.ready) { setShowEngine(true); return; }
    const mask = usesMask ? exportMask() : undefined;
    if (toolDef.mask === 'required' && !mask) { setErr('Tô lên vùng cần sửa trước đã.'); return; }
    if (toolDef.prompt === 'required' && !prompt.trim()) { setErr('Hãy mô tả điều muốn có.'); return; }
    const options: RunOptions = {};
    if (toolDef.id === 'cutout') options.background = bg === 'color' ? bgColor : bg;
    if (toolDef.id === 'upscale') { options.scale = scale; options.quality = upQuality; }
    if (toolDef.id === 'harmonize') options.strength = strength;
    if (toolDef.id === 'edit') options.keepUnchanged = keepUnchanged;
    let text = prompt.trim();
    // Mô tả có chữ ngoài ASCII (tiếng Việt…) → nhờ trợ lý dịch sang tiếng Anh
    // trước; ô mô tả được thay bằng bản dịch để người dùng thấy model nhận gì.
    if (toolDef.prompt !== 'none' && /[^\x00-\x7f]/.test(text)) {
      setErr(null); setNote(null); setTranslating(true);
      const ac = new AbortController();
      assistAbort.current = ac;
      try {
        text = await toEnglish(text, ac.signal);
        setPrompt(text);
      } catch (e) {
        setTranslating(false);
        setErr(`Không dịch được mô tả sang tiếng Anh (${(e as Error).message}) — hãy viết mô tả bằng tiếng Anh rồi chạy lại.`);
        return;
      }
      setTranslating(false);
    }
    void start(toolDef.id, cur.v, { mask, prompt: toolDef.prompt === 'none' ? undefined : text, options });
  };

  /** Chạy lại lượt AI vừa rồi trên CÙNG ảnh nguồn để lấy một kết quả khác. */
  const retry = () => {
    const last = lastRun.current;
    if (!last) return;
    const at = hist.list.findIndex((x) => x.v === last.v);
    if (at < 0) return;
    setHist((s) => ({ ...s, idx: at }));
    void start(last.tool, last.v, { mask: last.mask, prompt: last.prompt, options: { ...last.options, seed: undefined } });
  };

  // ── chỉnh cơ bản ───────────────────────────────────────────────────────────
  const basic = useCallback(async (op: BasicOp) => {
    if (!doc || !cur) return;
    setErr(null); setNote(null); setBusy(true);
    try {
      const v = await imageApi.basic(doc.id, cur.v, op);
      push(v);
      if (v.w !== cur.w || v.h !== cur.h) requestAnimationFrame(() => fit(v.w, v.h));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [doc, cur, push, fit]);

  const pickTool = (t: Active) => {
    if (locked) return;
    setErr(null); setNote(null); setPickMode(false);
    const next = active === t ? null : t;
    setActive(next);
    setAdj(ADJ0); setAdjUrl(null); setAngle(0);
    if (cur) {
      setSize({ w: cur.w, h: cur.h, lock: true });
      setCrop(next === 'crop' ? { x: 0, y: 0, w: cur.w, h: cur.h } : null);
      setAspect(null);
    }
  };

  // Xem trước chỉnh màu: server dựng bản thu nhỏ bằng CHÍNH pipeline lúc áp dụng
  // (xem trước bằng CSS filter sẽ lệch với kết quả thật).
  const adjOn = active === 'adjust' && Object.values(adj).some((x) => x !== 0);
  useEffect(() => {
    if (!adjOn || !doc || !cur) { setAdjUrl(null); return; }
    const t = setTimeout(() => setAdjUrl(previewUrl(doc.id, cur.v, 1600, { type: 'adjust', ...adj })), 140);
    return () => clearTimeout(t);
  }, [adjOn, adj, doc, cur]);

  // ── lưu ────────────────────────────────────────────────────────────────────
  const defaultSavePath = (): string => {
    if (!doc || !cur) return '';
    const ext = cur.alpha ? '.png' : (doc.name.match(IMAGE_EXT_RE)?.[0].toLowerCase().replace(/\.(bmp|gif|tiff?)$/, '.png') ?? '.png');
    const base = doc.name.replace(/\.[^.]+$/, '') || 'anh';
    const dir = doc.path ? doc.path.replace(/[\\/][^\\/]*$/, '') : '';
    return dir ? `${dir}${doc.path.includes('\\') ? '\\' : '/'}${base}-edited${ext}` : `${base}-edited${ext}`;
  };

  const doSave = async (target: string | null, overwrite: boolean) => {
    if (!doc || !cur) return;
    setErr(null); setBusy(true);
    try {
      const r = await imageApi.save(doc.id, cur.v, target, overwrite);
      if (r.exists) { setSaveAs({ path: r.path, exists: true }); return; }
      setSavedV(cur.v); setSaveAs(null); setConfirmSave(false);
      setNote(`Đã lưu ${r.path}`);
      if (!doc.path) setDoc({ ...doc, path: r.path, name: r.path.replace(/^.*[\\/]/, '') });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // ── phím tắt, dán ảnh ──────────────────────────────────────────────────────
  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (typing(e.target) || showEngine || picker) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'z' && !locked) { e.preventDefault(); go(hist.idx + (e.shiftKey ? 1 : -1)); }
      else if (mod && e.key.toLowerCase() === 'y' && !locked) { e.preventDefault(); go(hist.idx + 1); }
      else if (e.key === '[') setBrush((b) => clamp(Math.round(b * 0.8), 4, 600));
      else if (e.key === ']') setBrush((b) => clamp(Math.round(b * 1.25) + 1, 4, 600));
      else if (e.key === 'Escape' && !locked) setActive(null);
    };
    const onPaste = (e: ClipboardEvent) => {
      if (typing(e.target) || locked) return;
      const f = Array.from(e.clipboardData?.files ?? []).find((x) => x.type.startsWith('image/'));
      if (f) { e.preventDefault(); openBlob(f, f.name || 'anh-dan.png'); }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('paste', onPaste);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('paste', onPaste); };
  }, [visible, showEngine, picker, locked, hist.idx, go, openBlob]);

  const onDrop = (e: React.DragEvent) => {
    if (!isFileDrag(e.dataTransfer)) return;
    e.preventDefault(); e.stopPropagation();
    setDropping(false);
    const f = droppedFiles(e.dataTransfer).find((x) => IMAGE_EXT_RE.test(x.name) || x.file.type.startsWith('image/'));
    if (!f) { setErr('File thả vào không phải ảnh.'); return; }
    if (f.path) openPath(f.path); else openBlob(f.file, f.name);
  };

  const onWheel = (e: React.WheelEvent) => {
    if (!e.ctrlKey || !cur) return;
    e.preventDefault();
    setZoom((z) => clamp(z * (e.deltaY < 0 ? 1.12 : 1 / 1.12), 0.02, 8));
  };

  // ── con trỏ trên ảnh ───────────────────────────────────────────────────────
  const painting = usesMask && !pickMode && !locked;
  /** Kéo để di chuyển ảnh: khi con trỏ không bận tô / cắt / bấm-chọn, hoặc bằng nút giữa. */
  const canPan = !painting && active !== 'crop' && !(usesMask && pickMode);
  const pan = useRef<{ x: number; y: number; sl: number; st: number } | null>(null);
  const moveCursor = (e: React.PointerEvent) => {
    const el = cursorRef.current, st = stageRef.current;
    if (!el || !st) return;
    const r = st.getBoundingClientRect();
    const d = brush * zoom;
    el.style.width = el.style.height = `${d}px`;
    el.style.transform = `translate(${e.clientX - r.left + st.scrollLeft - d / 2}px, ${e.clientY - r.top + st.scrollTop - d / 2}px)`;
  };

  const onDown = (e: React.PointerEvent) => {
    if (!cur) return;
    const stage = stageRef.current;
    if (stage && (e.button === 1 || (e.button === 0 && canPan))) {
      e.preventDefault();
      pan.current = { x: e.clientX, y: e.clientY, sl: stage.scrollLeft, st: stage.scrollTop };
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }
    if (e.button !== 0) return;
    const p = toImage(e);
    if (active === 'crop' && crop && !locked) {
      const h = (e.target as HTMLElement).dataset.h;
      const inside = p.x >= crop.x && p.x <= crop.x + crop.w && p.y >= crop.y && p.y <= crop.y + crop.h;
      cropDrag.current = { mode: h ?? (inside ? 'move' : 'new'), a: p, start: crop };
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }
    if (usesMask && pickMode && !locked) {
      points.current = [...points.current, { x: p.x, y: p.y, neg: e.altKey }];
      void start('select', cur.v, { options: { points: points.current } }, 'select');
      return;
    }
    if (painting) {
      e.currentTarget.setPointerCapture(e.pointerId);
      draw.current = { last: p };
      stroke(p, p);
      if (!erase) setMaskHas(true);
    }
  };
  const onMove = (e: React.PointerEvent) => {
    if (pan.current && stageRef.current) {
      stageRef.current.scrollLeft = pan.current.sl - (e.clientX - pan.current.x);
      stageRef.current.scrollTop = pan.current.st - (e.clientY - pan.current.y);
      return;
    }
    if (painting) moveCursor(e);
    if (!cur) return;
    const p = toImage(e);
    if (cropDrag.current) {
      const d = cropDrag.current;
      setCrop(dragRect(d.start, d.mode, d.a, p, cur.w, cur.h, aspect));
    } else if (draw.current) {
      stroke(draw.current.last, p);
      draw.current.last = p;
    }
  };
  const onUp = () => { draw.current = null; cropDrag.current = null; pan.current = null; };

  // ── trợ lý ─────────────────────────────────────────────────────────────────
  const askPlan = () => {
    if (!doc || !cur || !wish.trim()) return;
    const ac = new AbortController();
    assistAbort.current = ac;
    setAssist({ busy: 'plan', plan: null, auto: null, review: null, err: null });
    const ready = Object.fromEntries((engine?.tools ?? []).map((t) => [t.id, t.ready]));
    planEdit(doc.id, cur.v, wish.trim(), ready, ac.signal).then((plan) => {
      setAssist({ busy: null, plan, auto: null, review: null, err: null });
      if (plan.tool === 'none' || locked) return;
      // Điền sẵn, KHÔNG tự chạy: người dùng xem lại, tô vùng nếu cần, rồi bấm.
      setErr(null); setNote(null); setPickMode(false);
      setActive(plan.tool);
      setAngle(0); setAspect(null);
      setSize({ w: cur.w, h: cur.h, lock: true });
      setCrop(plan.tool === 'crop' ? { x: 0, y: 0, w: cur.w, h: cur.h } : null);
      const a = plan.adjust ?? {};
      const n = (x: unknown) => clamp(Math.round(Number(x) || 0), -100, 100);
      setAdj(plan.tool === 'adjust' ? { brightness: n(a.brightness), contrast: n(a.contrast), saturation: n(a.saturation), warmth: n(a.warmth), sharpen: n(a.sharpen) } : ADJ0);
      if (plan.prompt) setPrompt(plan.prompt);
    }).catch((e: Error) => setAssist({ busy: null, plan: null, auto: null, review: null, err: e.message }));
  };
  /** "Làm giúp": trợ lý lập chuỗi bước rồi engine TỰ CHẠY — tự tìm vùng, không
   *  cần tô. Đây là đường sửa-theo-câu-lệnh cho máy không chạy nổi Qwen. */
  const attachRef = (f: Blob, name: string) => {
    setRefBusy(true);
    setAssist((a) => ({ ...a, err: null }));
    imageApi.upload(f, name).then((d) => setRefImg({ doc: d.id, name: d.name }))
      .catch((e: Error) => setAssist((a) => ({ ...a, err: `Không nhận được ảnh kèm: ${e.message}` })))
      .finally(() => setRefBusy(false));
  };
  /** Gửi một kế hoạch cho engine chạy từ phiên bản `run.v`. */
  const startAuto = async (run: AutoRun) => {
    if (!doc) return;
    setActive(null); setPickMode(false);
    jobKind.current = 'auto';
    autoFrom.current = run;
    lastRun.current = null;
    const { id } = await imageApi.auto(doc.id, run.v, run.steps, run.ref);
    setJob(null);
    setJobId(id);
  };
  const doAuto = () => {
    if (!doc || !cur || !wish.trim() || locked) return;
    const ac = new AbortController();
    assistAbort.current = ac;
    const from = { v: cur.v, wish: wish.trim(), ref: refImg ? { doc: refImg.doc, v: 0 } : null };
    setErr(null); setNote(null);
    setAssist({ busy: 'auto', plan: null, auto: null, review: null, err: null });
    const ready = Object.fromEntries((engine?.tools ?? []).map((t) => [t.id, t.ready]));
    planAuto(doc.id, cur.v, cur.w, cur.h, from.wish, ready, ac.signal, from.ref).then(async (auto) => {
      setAssist({ busy: null, plan: null, auto, review: null, err: null });
      if (auto.steps.length === 0) return;
      await startAuto({ ...from, steps: auto.steps, round: 1 });
    }).catch((e: Error) => setAssist((a) => ({ ...a, busy: null, err: e.message })));
  };
  /** Trợ lý kiểm kết quả; chưa đạt mà sửa được thì chạy lại MỘT lần với kế hoạch
   *  đã sửa (từ ảnh gốc của lượt này). Lượt đầu vẫn nằm trong lịch sử. */
  const reviewAuto = (run: AutoRun, after: number) => {
    if (!doc) return;
    const ac = new AbortController();
    assistAbort.current = ac;
    setAssist((a) => ({ ...a, busy: 'review', review: null, err: null }));
    reviewAutoRun(doc.id, run.v, after, run.wish, run.steps, ac.signal, run.ref).then(async (verdict) => {
      const retry = !verdict.ok && verdict.steps.length > 0 && run.round < AUTO_ROUNDS;
      setAssist((a) => ({
        ...a, busy: null,
        auto: retry ? { steps: verdict.steps, why: 'Trợ lý thấy chưa đạt nên đã sửa kế hoạch và chạy lại.' } : a.auto,
        review: `${verdict.ok ? 'Đạt' : 'Chưa đạt'} — ${verdict.review}`,
      }));
      if (retry) await startAuto({ ...run, steps: verdict.steps, round: run.round + 1 });
    }).catch((e: Error) => setAssist((a) => ({ ...a, busy: null, err: /Đã dừng/.test(e.message) ? null : e.message })));
  };
  const askReview = () => {
    if (!doc || !cur || hist.idx === 0) return;
    const ac = new AbortController();
    assistAbort.current = ac;
    setAssist((s) => ({ ...s, busy: 'review', review: null, err: null }));
    reviewEdit(doc.id, hist.list[hist.idx - 1].v, cur.v, cur.label, ac.signal)
      .then((review) => setAssist((s) => ({ ...s, busy: null, review })))
      .catch((e: Error) => setAssist((s) => ({ ...s, busy: null, err: e.message })));
  };

  // ── hiển thị ───────────────────────────────────────────────────────────────
  const shown = comparing && hist.idx > 0 ? hist.list[hist.idx - 1] : cur;
  const shownMax = shown ? Math.max(shown.w, shown.h) : 0;
  const light = shownMax > DISPLAY_MAX && shownMax * zoom <= DISPLAY_MAX;
  const src = doc && shown
    ? (adjUrl && !comparing ? adjUrl : light ? previewUrl(doc.id, shown.v, DISPLAY_MAX) : versionUrl(doc.id, shown.v))
    : null;
  const engineChip = useMemo(() => {
    if (!engine) return { text: 'Engine…', cls: '' };
    const dev = engine.device === 'cuda' && engine.gpu ? `GPU · ${engine.gpu.name.replace(/^NVIDIA\s+/i, '').replace(/GeForce\s+/i, '')}` : 'CPU';
    if (engine.phase === 'absent') return { text: 'Cài engine AI', cls: 'absent' };
    if (engine.phase === 'installing') return { text: 'Đang cài engine…', cls: 'starting' };
    if (engine.phase === 'starting') return { text: `${dev} · đang khởi động`, cls: 'starting' };
    if (engine.phase === 'running') return { text: `${dev} · đang chạy`, cls: 'running' };
    if (engine.phase === 'error') return { text: `${dev} · lỗi`, cls: 'error' };
    return { text: `${dev} · đang tắt`, cls: 'stopped' };
  }, [engine]);
  const st = toolDef ? toolState(toolDef.id) : null;
  const selectReady = toolState('select').ready;

  return (
    <div className="ie-wrap">
      {/* ── thanh trên ── */}
      <div className="ie-top">
        <button className="ghost sm" onClick={() => setPicker('open')} disabled={locked}>📂 Mở ảnh</button>
        {doc && cur && (
          <>
            <span className="ie-name" title={doc.path || doc.name}>{doc.name}{dirty && <i title="Có thay đổi chưa lưu"> ●</i>}</span>
            <span className="ie-muted">{cur.w}×{cur.h}</span>
            <button className="ghost sm" disabled={locked} title="Đóng ảnh này, về màn hình trống"
              onClick={() => { if (dirty) { setSaveAs(null); setConfirmSave(false); setConfirmClose(true); } else closeDoc(); }}>✕ Đóng</button>
            <span className="ie-sep" />
            <button className="ghost sm" onClick={() => go(hist.idx - 1)} disabled={locked || hist.idx === 0} title="Hoàn tác (Ctrl+Z)">↶</button>
            <button className="ghost sm" onClick={() => go(hist.idx + 1)} disabled={locked || hist.idx >= hist.list.length - 1} title="Làm lại (Ctrl+Shift+Z)">↷</button>
            <button className="ghost sm" disabled={hist.idx === 0}
              onPointerDown={() => setComparing(true)} onPointerUp={() => setComparing(false)} onPointerLeave={() => setComparing(false)}
              title="Giữ chuột để xem bước ngay trước">◧ So sánh</button>
            <span className="ie-sep" />
            <button className="ghost sm" onClick={() => setZoom((z) => clamp(z / 1.25, 0.02, 8))} aria-label="Thu nhỏ">−</button>
            <button className="ghost sm ie-zoom" onClick={() => setZoom(1)} title="Về 100%">{Math.round(zoom * 100)}%</button>
            <button className="ghost sm" onClick={() => setZoom((z) => clamp(z * 1.25, 0.02, 8))} aria-label="Phóng to">+</button>
            <button className="ghost sm" onClick={() => fit(cur.w, cur.h)}>Vừa khung</button>
            <span className="ie-grow" />
            {doc.path && <button className="ghost sm" disabled={locked || !dirty} onClick={() => { setSaveAs(null); setConfirmSave(true); }}>Lưu</button>}
            <button className="ie-cta" disabled={locked} onClick={() => { setConfirmSave(false); setSaveAs({ path: defaultSavePath(), exists: false }); }}>Lưu thành…</button>
          </>
        )}
        {!doc && <span className="ie-grow" />}
        <button className={`ie-chip ${engineChip.cls}`} onClick={() => setShowEngine(true)} title="Engine AI: thiết bị, cài đặt, model">
          <span className={`ie-dot ${engine?.phase ?? ''}`} aria-hidden /> {engineChip.text}
        </button>
      </div>

      {confirmSave && doc && (
        <div className="ie-bar-row" role="alertdialog">
          <span>Ghi đè lên file gốc <b>{doc.path}</b>? Ảnh gốc sẽ không lấy lại được.</span>
          <span className="ie-grow" />
          <button className="ghost sm" onClick={() => setConfirmSave(false)}>Huỷ</button>
          <button className="ie-cta danger" disabled={busy} onClick={() => void doSave(null, true)}>Ghi đè</button>
        </div>
      )}
      {confirmClose && doc && (
        <div className="ie-bar-row" role="alertdialog">
          <span>Ảnh <b>{doc.name}</b> có thay đổi chưa lưu. Đóng thì các thay đổi này bị bỏ.</span>
          <span className="ie-grow" />
          <button className="ghost sm" onClick={() => setConfirmClose(false)}>Ở lại</button>
          <button className="ghost sm" disabled={locked} onClick={() => { setConfirmClose(false); setSaveAs({ path: defaultSavePath(), exists: false }); }}>Lưu thành…</button>
          <button className="ie-cta danger" disabled={locked} onClick={closeDoc}>Đóng, không lưu</button>
        </div>
      )}
      {saveAs && (
        <div className="ie-bar-row">
          <input className="input ie-path" value={saveAs.path} spellCheck={false} placeholder="Đường dẫn đầy đủ, vd D:\ảnh\ket-qua.png"
            onChange={(e) => setSaveAs({ path: e.target.value, exists: false })}
            onKeyDown={(e) => { if (e.key === 'Enter') void doSave(saveAs.path, false); }} />
          <button className="ghost sm" onClick={() => setPicker('saveDir')}>Chọn thư mục…</button>
          <button className="ghost sm" onClick={() => setSaveAs(null)}>Huỷ</button>
          {saveAs.exists
            ? <button className="ie-cta danger" disabled={busy} onClick={() => void doSave(saveAs.path, true)}>File đã có — ghi đè</button>
            : <button className="ie-cta" disabled={busy || !saveAs.path.trim()} onClick={() => void doSave(saveAs.path, false)}>Lưu</button>}
        </div>
      )}

      <div className="ie-main">
        {/* ── cột công cụ ── */}
        <nav className="ie-rail" aria-label="Công cụ">
          <span className="ie-rail-h">Cơ bản</span>
          {BASIC.map((t) => (
            <button key={t.id} className={`ie-tool${active === t.id ? ' on' : ''}`} disabled={!cur || locked} onClick={() => pickTool(t.id)}>
              <span aria-hidden>{t.icon}</span>{t.label}
            </button>
          ))}
          <span className="ie-rail-h">AI</span>
          {TOOLS.map((t) => {
            const s = toolState(t.id);
            return (
              <button key={t.id} className={`ie-tool${active === t.id ? ' on' : ''}${s.ready ? '' : ' off'}`} disabled={!cur || locked}
                onClick={() => pickTool(t.id)} title={s.ready ? t.desc : `${t.desc}\n— ${s.reason}`}>
                <span aria-hidden>{t.icon}</span>{t.label}{!s.ready && <i aria-hidden>🔒</i>}
              </button>
            );
          })}
        </nav>

        {/* ── vùng ảnh ── */}
        <div className={`ie-stage${dropping ? ' drop' : ''}`} ref={stageRef} onWheel={onWheel}
          onDragOver={(e) => { if (isFileDrag(e.dataTransfer)) { e.preventDefault(); setDropping(true); } }}
          onDragLeave={() => setDropping(false)} onDrop={onDrop}>
          {!doc || !cur || !src ? (
            <div className="ie-empty">
              <p className="ie-empty-t">{busy ? 'Đang mở ảnh…' : 'Thả ảnh vào đây'}</p>
              <p className="ie-muted">hoặc dán từ bộ nhớ tạm (Ctrl+V) · png · jpg · webp · avif · tiff</p>
              <button className="ie-cta" onClick={() => setPicker('open')} disabled={busy}>Chọn file</button>
            </div>
          ) : (
            <>
              <div className={`ie-box${cur.alpha ? ' alpha' : ''}${painting ? ' paint' : ''}${pickMode && usesMask ? ' pick' : ''}${canPan ? ' pan' : ''}`} ref={boxRef}
                style={{ width: Math.round(shown!.w * zoom), height: Math.round(shown!.h * zoom) }}
                onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}
                onPointerLeave={() => { if (cursorRef.current) cursorRef.current.style.transform = 'translate(-9999px,-9999px)'; }}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={src} alt="" draggable={false} style={active === 'rotate' && angle ? { transform: `rotate(${angle}deg)` } : undefined} />
                <canvas key={`${mw}x${mh}`} ref={maskRef} width={mw} height={mh} className="ie-mask" style={{ display: usesMask && !comparing ? 'block' : 'none' }} />
                {active === 'crop' && crop && (
                  <div className="ie-crop" style={{
                    left: `${(crop.x / cur.w) * 100}%`, top: `${(crop.y / cur.h) * 100}%`,
                    width: `${(crop.w / cur.w) * 100}%`, height: `${(crop.h / cur.h) * 100}%`,
                  }}>
                    {['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].map((h) => <i key={h} data-h={h} className={`ie-h ${h}`} />)}
                  </div>
                )}
              </div>
              {painting && <div className="ie-cursor" ref={cursorRef} aria-hidden />}
            </>
          )}
          {(running || job?.status === 'starting') && job && (
            <div className="ie-job" role="status">
              {job.preview > 0 && (
                // eslint-disable-next-line @next/next/no-img-element
                <img className="ie-job-prev" src={jobPreviewUrl(job.id, job.preview)} alt="" />
              )}
              <div className="ie-job-body">
                <div className="ie-job-row">
                  <span>{job.stage}{job.progress !== null ? ` · ${Math.round(job.progress * 100)}%` : ''}</span>
                  <span className="ie-muted">{job.seconds}s</span>
                </div>
                <div className={`ie-bar${job.progress === null ? ' busy' : ''}`}><i style={job.progress !== null ? { width: `${job.progress * 100}%` } : undefined} /></div>
              </div>
              <button className="ghost sm" onClick={() => void imageApi.cancel(job.id).catch(() => {})}>Dừng</button>
            </div>
          )}
          {running && !job && <div className="ie-job" role="status"><div className="ie-job-body"><span>Đang gửi…</span><div className="ie-bar busy"><i /></div></div></div>}
        </div>

        {/* ── bảng bên phải ── */}
        <aside className="ie-side">
          {err && <div className="ie-err ie-box-msg" role="alert">{err}</div>}
          {note && !err && (
            <div className="ie-ok ie-box-msg" role="status">
              {note}
              {lastRun.current && !running && hist.list[hist.idx] && /^Xong/.test(note) && (
                <button className="ie-link" onClick={retry}>Thử kết quả khác</button>
              )}
            </div>
          )}

          {!cur && <p className="ie-muted">Mở một ảnh để bắt đầu.</p>}

          {cur && (
            <section className="ie-panel ie-assist">
              <h4>✨ Trợ lý</h4>
              <textarea className="input" rows={2} value={wish}
                placeholder={'Muốn sửa gì? vd: bỏ cột điện bên trái · đổi nền thành bãi biển · ghép người trong ảnh kèm vào bên phải'}
                onChange={(e) => setWish(e.target.value)}
                onPaste={(e) => {
                  // Dán ảnh vào ô này = đưa ảnh kèm (không thay ảnh đang sửa).
                  const f = Array.from(e.clipboardData?.files ?? []).find((x) => x.type.startsWith('image/'));
                  if (f) { e.preventDefault(); attachRef(f, f.name || 'anh-kem.png'); }
                }}
                onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) doAuto(); }} />
              <input ref={refInput} type="file" accept="image/*" hidden
                onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) attachRef(f, f.name); }} />
              {refImg ? (
                <div className="ie-ref">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={previewUrl(refImg.doc, 0, 160)} alt="" />
                  <span title={refImg.name}>Ảnh kèm: {refImg.name}</span>
                  <button className="ghost sm" disabled={locked} onClick={() => setRefImg(null)} title="Bỏ ảnh kèm">✕</button>
                </div>
              ) : (
                <button className="ie-link" disabled={refBusy || locked} onClick={() => refInput.current?.click()}
                  title="Đưa thêm một ảnh để lấy người / vật / nền từ đó — hoặc dán ảnh (Ctrl+V) vào ô trên">
                  {refBusy ? 'Đang nhận ảnh…' : '＋ Ảnh kèm (người / nền muốn ghép vào)'}
                </button>
              )}
              <div className="ie-row">
                {assist.busy
                  ? <button className="ghost sm" onClick={() => assistAbort.current?.abort()}>Dừng ({assist.busy === 'review' ? 'đang kiểm kết quả' : assist.busy === 'auto' ? 'đang lập kế hoạch' : 'đang xem ảnh'}…)</button>
                  : (
                    <>
                      {hist.idx > 0 && <button className="ghost sm" onClick={askReview} title="Trợ lý so bước này với bước trước và chỉ ra lỗi">Nhận xét kết quả</button>}
                      <button className="ghost sm" disabled={!wish.trim() || locked} onClick={askPlan} title="Trợ lý xem ảnh, chọn công cụ và điền sẵn mô tả — bạn tự tô vùng rồi bấm chạy">Gợi ý cách làm</button>
                      <button className="ie-cta" disabled={!wish.trim() || locked} onClick={doAuto} title="Trợ lý xem ảnh, lập các bước rồi TỰ CHẠY: tự tìm vùng cần sửa, không cần tô (Ctrl+Enter)">Làm giúp</button>
                    </>
                  )}
              </div>
              {assist.err && <p className="ie-err ie-muted" role="alert">{assist.err}</p>}
              {assist.plan && (
                <div className="ie-plan">
                  <b>{assist.plan.tool === 'none' ? 'Chưa có công cụ phù hợp' : `→ ${TOOLS.find((t) => t.id === assist.plan!.tool)?.label ?? BASIC.find((t) => t.id === assist.plan!.tool)?.label ?? assist.plan.tool}`}</b>
                  {assist.plan.why && <span>{assist.plan.why}</span>}
                  {assist.plan.mask && <span>🖌 {assist.plan.mask}</span>}
                </div>
              )}
              {assist.auto && (
                <div className="ie-plan">
                  <b>{assist.auto.steps.length === 0 ? 'Chưa làm tự động được' : `Kế hoạch — ${assist.auto.steps.length} bước`}</b>
                  {assist.auto.steps.map((st, i) => (
                    <span key={i}>{i + 1}. {st.label || TOOLS.find((t) => t.id === st.tool)?.label || AUTO_LABELS[st.tool] || st.tool}{st.target ? ` (${st.target})` : ''}</span>
                  ))}
                  {assist.auto.why && <span>{assist.auto.why}</span>}
                </div>
              )}
              {assist.review && <div className="ie-plan">{assist.review}</div>}
            </section>
          )}

          {cur && active === null && (
            <p className="ie-muted">Chọn một công cụ ở cột trái. Mỗi thao tác tạo một bước trong lịch sử bên dưới — file gốc chỉ đổi khi bấm Lưu.</p>
          )}

          {cur && active === 'crop' && crop && (
            <section className="ie-panel">
              <h4>Cắt</h4>
              <div className="ie-chips">
                {ASPECTS.map((a) => {
                  const v = a.v === 'orig' ? cur.w / cur.h : a.v;
                  return (
                    <button key={a.label} className={`ie-chipbtn${aspect === v ? ' on' : ''}`} onClick={() => {
                      setAspect(v);
                      if (v) {
                        let w = cur.w, h = cur.w / v;
                        if (h > cur.h) { h = cur.h; w = cur.h * v; }
                        setCrop({ x: (cur.w - w) / 2, y: (cur.h - h) / 2, w, h });
                      }
                    }}>{a.label}</button>
                  );
                })}
              </div>
              <p className="ie-muted">{Math.round(crop.w)} × {Math.round(crop.h)} px — kéo góc / cạnh, hoặc kéo ngoài khung để vẽ khung mới.</p>
              <button className="ie-cta" disabled={locked} onClick={() => { void basic({ type: 'crop', x: Math.round(crop.x), y: Math.round(crop.y), w: Math.round(crop.w), h: Math.round(crop.h) }).then(() => setActive(null)); }}>Cắt</button>
            </section>
          )}

          {cur && active === 'rotate' && (
            <section className="ie-panel">
              <h4>Xoay · Lật</h4>
              <div className="ie-chips">
                <button className="ie-chipbtn" disabled={locked} onClick={() => void basic({ type: 'rotate', deg: -90 })}>⟲ 90°</button>
                <button className="ie-chipbtn" disabled={locked} onClick={() => void basic({ type: 'rotate', deg: 90 })}>⟳ 90°</button>
                <button className="ie-chipbtn" disabled={locked} onClick={() => void basic({ type: 'flip', axis: 'h' })}>⇋ Lật ngang</button>
                <button className="ie-chipbtn" disabled={locked} onClick={() => void basic({ type: 'flip', axis: 'v' })}>⥯ Lật dọc</button>
              </div>
              <label className="ie-slider">
                <span>Nắn nghiêng <b>{angle.toFixed(1)}°</b></span>
                <input type="range" min={-45} max={45} step={0.5} value={angle} onChange={(e) => setAngle(Number(e.target.value))} />
              </label>
              <p className="ie-muted">Góc lẻ để lại bốn góc trong suốt — cắt lại sau khi xoay.</p>
              <button className="ie-cta" disabled={locked || angle === 0} onClick={() => { void basic({ type: 'rotate', deg: angle }).then(() => setAngle(0)); }}>Áp dụng góc nghiêng</button>
            </section>
          )}

          {cur && active === 'resize' && (
            <section className="ie-panel">
              <h4>Đổi cỡ</h4>
              <div className="ie-wh">
                <label>Rộng<input className="input" type="number" min={1} value={size.w || ''} onChange={(e) => {
                  const w = Math.max(0, Math.round(Number(e.target.value)));
                  setSize((s) => ({ ...s, w, h: s.lock ? Math.max(1, Math.round((w * cur.h) / cur.w)) : s.h }));
                }} /></label>
                <label>Cao<input className="input" type="number" min={1} value={size.h || ''} onChange={(e) => {
                  const h = Math.max(0, Math.round(Number(e.target.value)));
                  setSize((s) => ({ ...s, h, w: s.lock ? Math.max(1, Math.round((h * cur.w) / cur.h)) : s.w }));
                }} /></label>
              </div>
              <label className="ie-check"><input type="checkbox" checked={size.lock} onChange={(e) => setSize((s) => ({ ...s, lock: e.target.checked }))} /> Giữ tỉ lệ</label>
              <div className="ie-chips">
                {[25, 50, 75, 150, 200].map((p) => (
                  <button key={p} className="ie-chipbtn" onClick={() => setSize((s) => ({ ...s, w: Math.max(1, Math.round((cur.w * p) / 100)), h: Math.max(1, Math.round((cur.h * p) / 100)) }))}>{p}%</button>
                ))}
              </div>
              {size.w > cur.w && <p className="ie-muted">Phóng to kiểu này chỉ nội suy — muốn thêm chi tiết thật hãy dùng “Làm nét”.</p>}
              <button className="ie-cta" disabled={locked || !size.w || !size.h || (size.w === cur.w && size.h === cur.h)}
                onClick={() => { void basic({ type: 'resize', w: size.w, h: size.h }).then(() => setActive(null)); }}>Đổi cỡ</button>
            </section>
          )}

          {cur && active === 'adjust' && (
            <section className="ie-panel">
              <h4>Chỉnh màu</h4>
              {(Object.keys(ADJ0) as (keyof typeof ADJ0)[]).map((k) => (
                <label key={k} className="ie-slider">
                  <span>{ADJ_LABEL[k]} <b>{adj[k] > 0 ? '+' : ''}{adj[k]}</b></span>
                  <input type="range" min={-100} max={100} value={adj[k]} onChange={(e) => setAdj((a) => ({ ...a, [k]: Number(e.target.value) }))}
                    onDoubleClick={() => setAdj((a) => ({ ...a, [k]: 0 }))} />
                </label>
              ))}
              <div className="ie-row">
                <button className="ghost sm" disabled={!adjOn} onClick={() => setAdj(ADJ0)}>Đặt lại</button>
                <button className="ie-cta" disabled={locked || !adjOn} onClick={() => { void basic({ type: 'adjust', ...adj }).then(() => setAdj(ADJ0)); }}>Áp dụng</button>
              </div>
            </section>
          )}

          {cur && toolDef && st && (
            <section className="ie-panel">
              <h4>{toolDef.icon} {toolDef.label}</h4>
              <p className="ie-muted">{toolDef.desc}</p>
              {!st.ready && (
                <div className="ie-lock">
                  <span>🔒 {st.reason}</span>
                  <button className="ghost sm" onClick={() => setShowEngine(true)}>Mở Engine</button>
                </div>
              )}

              {usesMask && (
                <>
                  <div className="ie-chips">
                    <button className={`ie-chipbtn${!erase && !pickMode ? ' on' : ''}`} onClick={() => { setErase(false); setPickMode(false); }}>🖌 Tô</button>
                    <button className={`ie-chipbtn${erase && !pickMode ? ' on' : ''}`} onClick={() => { setErase(true); setPickMode(false); }}>⌫ Xoá bớt</button>
                    {selectReady && (
                      <button className={`ie-chipbtn${pickMode ? ' on' : ''}`} onClick={() => setPickMode((v) => !v)}
                        title="Bấm vào vật thể để tự khoanh vùng. Giữ Alt + bấm để loại một phần ra.">🎯 Bấm chọn</button>
                    )}
                    <button className="ie-chipbtn" disabled={!maskHas} onClick={clearMask}>Xoá vùng tô</button>
                  </div>
                  {!pickMode && (
                    <label className="ie-slider">
                      <span>Cỡ cọ <b>{brush}px</b> <i className="ie-muted">phím [ ]</i></span>
                      <input type="range" min={4} max={Math.max(200, Math.round(Math.max(cur.w, cur.h) / 4))} value={brush} onChange={(e) => setBrush(Number(e.target.value))} />
                    </label>
                  )}
                  {pickMode && (
                    <>
                      <p className="ie-muted">Bấm vào vật thể (Alt + bấm = bỏ phần đó ra), hoặc gõ tên nó bằng tiếng Anh.{engine?.device === 'cpu' ? ' Trên CPU mỗi lần chọn mất chừng một phút.' : ''}</p>
                      <div className="ie-pickrow">
                        <input className="input" value={pickText} placeholder="vd: dog, red car, person" spellCheck={false}
                          onChange={(e) => setPickText(e.target.value)}
                          onKeyDown={(e) => { if (e.key === 'Enter' && pickText.trim() && !locked) void start('select', cur.v, { options: { text: pickText.trim() } }, 'select'); }} />
                        <button className="ghost sm" disabled={locked || !pickText.trim()}
                          onClick={() => void start('select', cur.v, { options: { text: pickText.trim() } }, 'select')}>Tìm</button>
                      </div>
                    </>
                  )}
                  {toolDef.mask === 'optional' && <p className="ie-muted">Không tô = sửa cả ảnh. Tô = chỉ sửa trong vùng tô.</p>}
                  {toolDef.id === 'remove' && <p className="ie-muted">Tô trùm cả bóng và viền của vật thể — sót viền thì nó sẽ mọc lại.</p>}
                </>
              )}

              {toolDef.prompt !== 'none' && (
                <label className="ie-field">
                  <span>Mô tả {toolDef.prompt === 'optional' && <i className="ie-muted">(tuỳ chọn)</i>}</span>
                  <textarea className="input" rows={3} value={prompt} placeholder={toolDef.promptHint} onChange={(e) => setPrompt(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void runActive(); }} />
                  <i className="ie-muted">Model hiểu tiếng Anh tốt nhất. Ctrl+Enter để chạy.</i>
                </label>
              )}

              {toolDef.id === 'cutout' && (
                <div className="ie-field">
                  <span>Nền sau khi tách</span>
                  <div className="ie-chips">
                    {([['transparent', 'Trong suốt'], ['white', 'Trắng'], ['black', 'Đen'], ['blur', 'Làm mờ nền'], ['color', 'Màu…']] as const).map(([k, l]) => (
                      <button key={k} className={`ie-chipbtn${bg === k ? ' on' : ''}`} onClick={() => setBg(k)}>{l}</button>
                    ))}
                    {bg === 'color' && <input type="color" value={bgColor} onChange={(e) => setBgColor(e.target.value)} aria-label="Màu nền" />}
                  </div>
                </div>
              )}

              {toolDef.id === 'upscale' && (
                <div className="ie-field">
                  <div className="ie-chips">
                    {([2, 4] as const).map((k) => <button key={k} className={`ie-chipbtn${scale === k ? ' on' : ''}`} onClick={() => setScale(k)}>×{k}</button>)}
                  </div>
                  <div className="ie-chips">
                    <button className={`ie-chipbtn${upQuality === 'fast' ? ' on' : ''}`} onClick={() => setQuality('fast')} title="Model gọn — hợp máy không có GPU">Nhanh</button>
                    <button className={`ie-chipbtn${upQuality === 'best' ? ' on' : ''}`} onClick={() => setQuality('best')} title="Real-ESRGAN đầy đủ — chi tiết tốt hơn, chậm hơn nhiều trên CPU">Đẹp nhất</button>
                  </div>
                  <p className="ie-muted">Kết quả {cur.w * scale}×{cur.h * scale}.{engine?.device === 'cpu' && upQuality === 'best' ? ' Trên CPU, mức Đẹp nhất mất chừng 4–5 phút cho mỗi megapixel ảnh gốc.' : ''}</p>
                </div>
              )}

              {toolDef.id === 'harmonize' && (
                <label className="ie-slider">
                  <span>Mức vẽ lại <b>{Math.round(strength * 100)}%</b></span>
                  <input type="range" min={0.15} max={0.75} step={0.05} value={strength} onChange={(e) => setStrength(Number(e.target.value))} />
                  <i className="ie-muted">Thấp = giữ gần nguyên hình, chỉ liền mép và tông. Cao = vẽ lại nhiều hơn.</i>
                </label>
              )}

              {toolDef.id === 'edit' && (
                <label className="ie-check">
                  <input type="checkbox" checked={keepUnchanged} onChange={(e) => setKeepUnchanged(e.target.checked)} />
                  Giữ nguyên pixel ở những chỗ không đổi
                </label>
              )}

              <button className="ie-cta ie-run" disabled={locked} onClick={() => void runActive()}>
                {translating ? 'Đang dịch mô tả sang tiếng Anh…' : st.ready ? (engine?.phase === 'running' ? `Chạy ${toolDef.label.toLowerCase()}` : `Chạy ${toolDef.label.toLowerCase()} (bật engine)`) : 'Cần thiết lập engine'}
              </button>
            </section>
          )}

          {cur && hist.list.length > 0 && (
            <section className="ie-panel ie-hist">
              <h4>Lịch sử</h4>
              <ol>
                {hist.list.map((v, i) => (
                  <li key={v.v}>
                    <button className={`${i === hist.idx ? 'on' : ''}${i > hist.idx ? ' redo' : ''}`} disabled={locked} onClick={() => go(i)}>
                      <span>{i === 0 ? 'Ảnh gốc' : v.label}</span><i>{v.w}×{v.h}</i>
                    </button>
                  </li>
                ))}
              </ol>
            </section>
          )}
        </aside>
      </div>

      {showEngine && <EnginePanel engine={engine} onEngine={setEngine} onClose={() => setShowEngine(false)} />}
      {picker === 'open' && (
        <FolderPicker title="Chọn ảnh" fileExts={PICK_EXTS} initial={doc?.path ? doc.path.replace(/[\\/][^\\/]*$/, '') : undefined}
          onPickFile={(p) => { setPicker(null); openPath(p); }} onPick={() => {}} onClose={() => setPicker(null)} />
      )}
      {picker === 'saveDir' && saveAs && (
        <FolderPicker title="Chọn thư mục lưu" onClose={() => setPicker(null)}
          onPick={(dir) => {
            const name = saveAs.path.replace(/^.*[\\/]/, '') || 'anh-edited.png';
            const sep = dir.includes('\\') ? '\\' : '/';
            setSaveAs({ path: `${dir.replace(/[\\/]$/, '')}${sep}${name}`, exists: false });
            setPicker(null);
          }} />
      )}
    </div>
  );
}
