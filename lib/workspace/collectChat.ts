// Browser Workspace Framework — GOM tin của hội thoại ĐANG MỞ trong guest chat
// (Zalo) bằng script, không qua model.
//
// VÌ SAO: trợ lý AI trước đây đọc nhóm bằng vòng "open_chat → scroll → đọc →
// scroll…", mỗi nhịp là một lượt hỏi model (chục giây). Tổng hợp 8 nhóm mất
// nhiều phút và suốt thời gian đó khung Zalo bị chiếm. Ở đây renderer tự lái:
// đọc chữ khung tin → cuộn lên → đọc tiếp, tới khi gặp ngày cũ hơn mốc. Model
// chỉ nhận kết quả đã gom một lần.
//
// CỐ Ý KHÔNG bám class tin nhắn của Zalo (chưa đo được, và đổi theo bản build):
//   · khung tin = vùng CUỘN ĐƯỢC lớn nhất nằm bên phải danh sách hội thoại,
//   · nội dung = innerText của vùng đó, tách dòng,
//   · các lần đọc ghép lại bằng cách tìm đoạn TRÙNG (mergeOlder) — đúng cả khi
//     khung tin giữ hết tin trong DOM lẫn khi nó là danh sách ảo chỉ giữ một đoạn.
// Mốc dừng đọc từ dòng phân cách ngày ("Hôm qua", "dd/mm/yyyy").
//
// Phần chạy trong guest là CHỈ ĐỌC + cuộn + một thanh báo; không gõ, không gửi.

const json = (v: unknown) => JSON.stringify(v ?? null);

export interface CollectRead {
  ok: boolean;
  error: string;
  /** Tiêu đề khung chat lúc đọc — đối chiếu để biết người dùng có chuyển hội thoại không. */
  title: string;
  lines: string[];
  top: number;
  sh: number;
  ch: number;
  /** Tâm khung tin (toạ độ trong guest) — để lăn chuột thật khi scrollTop không ăn. */
  x?: number;
  y?: number;
  /** Người dùng bấm "Dừng" trên thanh báo. */
  stop: boolean;
}

/** Đọc khung tin của hội thoại đang mở. `listSelectors` = danh sách hội thoại (để biết "bên phải" là đâu). */
export function buildCollectReadScript(listSelectors: string[]): string {
  return `(function(){
  var R = { ok:false, error:'', title:'', lines:[], top:0, sh:0, ch:0, stop: !!window.__dbxCollectStop };
  try {
    var LIST = ${json(listSelectors)};
    var listRight = 0;
    for (var i=0;i<LIST.length && !listRight;i++){
      try { var l = document.querySelector(LIST[i]); if (l) { var lr = l.getBoundingClientRect(); if (lr.width > 0) listRight = lr.right; } } catch(_){}
    }
    if (!listRight) listRight = innerWidth * 0.25;
    var t = document.querySelector('.threadChat__title .main-title-container') || document.querySelector('.threadChat__title');
    R.title = t ? String(t.textContent||'').replace(/\\s+/g,' ').trim() : '';
    var el = document.querySelector('[data-dbx-msgs]');
    if (el && !el.isConnected) el = null;
    if (!el) {
      var best = null, area = 0;
      var all = document.querySelectorAll('div,section,main,ul');
      for (var k=0;k<all.length;k++){
        var e = all[k];
        if (e.scrollHeight <= e.clientHeight + 8) continue;
        var r = e.getBoundingClientRect();
        if (r.width < 200 || r.height < 150 || r.left < listRight - 4) continue;
        var cs = getComputedStyle(e);
        if (!/(auto|scroll|overlay)/.test(cs.overflowY)) continue;
        if (e.closest('.chat-info')) continue;                 // khung "Thông tin hội thoại" bên phải
        var a = r.width * r.height;
        if (a > area) { area = a; best = e; }
      }
      el = best;
      if (el) el.setAttribute('data-dbx-msgs', '1');
    }
    if (!el) {
      // Hội thoại ngắn (không có gì để cuộn): lấy khối lớn nhất bên phải danh sách, nằm trên ô soạn tin.
      var ed = document.querySelector('#richInput,[contenteditable="true"]');
      var bottom = ed ? ed.getBoundingClientRect().top : innerHeight;
      var pick = null, pa = 0;
      var blocks = document.querySelectorAll('div');
      for (var b=0;b<blocks.length;b++){
        var rb = blocks[b].getBoundingClientRect();
        if (rb.left < listRight - 4 || rb.top < 40 || rb.bottom > bottom + 4 || rb.width < 200 || rb.height < 100) continue;
        if (blocks[b].closest('.chat-info')) continue;
        var ab = rb.width * rb.height;
        if (ab > pa) { pa = ab; pick = blocks[b]; }
      }
      if (!pick) { R.error = 'không tìm thấy khung tin nhắn'; return R; }
      R.lines = String(pick.innerText||'').split('\\n');
      R.ok = true;
      return R;
    }
    R.lines = String(el.innerText||'').split('\\n');
    R.top = el.scrollTop; R.sh = el.scrollHeight; R.ch = el.clientHeight;
    var br = el.getBoundingClientRect();
    R.x = br.left + br.width/2; R.y = br.top + br.height/2;
    R.ok = true;
    return R;
  } catch(e){ R.error = 'lỗi trong trang: ' + (e && e.message ? e.message : String(e)); return R; }
})()`;
}

/** Cuộn khung tin (đã đánh dấu ở lần đọc) lên ~0.8 màn hình. Trả true nếu scrollTop đổi. */
export const COLLECT_SCROLL_UP_JS = `(function(){
  var el = document.querySelector('[data-dbx-msgs]');
  if (!el) return false;
  var b = el.scrollTop;
  el.scrollTop = Math.max(0, b - Math.max(120, Math.floor(el.clientHeight * 0.8)));
  try { el.dispatchEvent(new Event('scroll', { bubbles:true })); } catch(_){}
  return el.scrollTop !== b;
})()`;

/** Trả khung tin về cuối (tin mới nhất) + gỡ dấu. */
export const COLLECT_RESET_JS = `(function(){
  var el = document.querySelector('[data-dbx-msgs]');
  if (el) { try { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll', { bubbles:true })); } catch(_){} el.removeAttribute('data-dbx-msgs'); }
  return true;
})()`;

/** Thanh báo NGAY TRONG trang Zalo (người dùng đang nhìn khung đó thì thấy) + nút Dừng.
 *  text rỗng → gỡ thanh. Đặt style qua CSSOM nên không vướng CSP của trang. */
export function buildBannerScript(text: string): string {
  return `(function(){
  try {
    var ID = 'dbx-collect-banner';
    var old = document.getElementById(ID);
    var TEXT = ${json(text)};
    if (!TEXT) { if (old) old.remove(); window.__dbxCollectStop = false; return true; }
    if (!old) {
      window.__dbxCollectStop = false;
      old = document.createElement('div');
      old.id = ID;
      var s = old.style;
      s.position = 'fixed'; s.top = '8px'; s.left = '50%'; s.transform = 'translateX(-50%)'; s.zIndex = '2147483647';
      s.background = '#1f2937'; s.color = '#fff'; s.padding = '8px 12px'; s.borderRadius = '8px';
      s.font = '13px/1.4 system-ui, sans-serif'; s.boxShadow = '0 4px 16px rgba(0,0,0,.35)';
      s.display = 'flex'; s.alignItems = 'center'; s.gap = '10px'; s.maxWidth = '90vw';
      var span = document.createElement('span'); span.id = ID + '-t';
      var btn = document.createElement('button');
      btn.textContent = 'Dừng';
      var bs = btn.style;
      bs.border = '0'; bs.borderRadius = '6px'; bs.padding = '4px 10px'; bs.cursor = 'pointer'; bs.background = '#ef4444'; bs.color = '#fff'; bs.font = 'inherit';
      btn.addEventListener('click', function(ev){ ev.stopPropagation(); window.__dbxCollectStop = true; span.textContent = 'Đang dừng…'; }, true);
      old.appendChild(span); old.appendChild(btn);
      (document.body || document.documentElement).appendChild(old);
    }
    var tEl = document.getElementById(ID + '-t');
    if (tEl && !window.__dbxCollectStop) tEl.textContent = TEXT;
    return true;
  } catch(_){ return false; }
})()`;
}

// ── Ghép các lần đọc + mốc ngày (chạy ở renderer, thuần hàm — có test) ───────

const tidy = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Bỏ dòng trống, gọn khoảng trắng. */
export function cleanLines(raw: string[]): string[] {
  const out: string[] = [];
  for (const l of raw) { const t = tidy(l); if (t) out.push(t); }
  return out;
}

/**
 * Ghép lần đọc MỚI (sau khi cuộn lên — chứa phần CŨ hơn, có thể trùng một đoạn
 * hoặc bao trọn phần đã có) vào trước phần đã gom.
 * `gap` = không tìm thấy đoạn trùng → có thể hụt vài tin giữa hai lần đọc.
 */
export function mergeOlder(acc: string[], snap: string[]): { lines: string[]; gap: boolean } {
  if (!acc.length) return { lines: snap, gap: false };
  if (!snap.length) return { lines: acc, gap: false };
  const n = Math.min(6, acc.length);
  for (let len = n; len >= Math.min(2, n); len--) {
    // Lấy chỗ khớp CUỐI CÙNG trong snap: dòng lặp ("ok", "👍") nằm rải rác, đoạn nối thật ở gần cuối.
    for (let p = snap.length - len; p >= 0; p--) {
      let same = true;
      for (let i = 0; i < len; i++) if (snap[p + i] !== acc[i]) { same = false; break; }
      if (!same) continue;
      // snap còn dài hơn phần đã gom kể từ điểm nối (khung giữ hết tin + có tin mới tới) → lấy snap.
      if (snap.length - p >= acc.length) return { lines: snap, gap: false };
      return { lines: [...snap.slice(0, p), ...acc], gap: false };
    }
  }
  return { lines: [...snap, '… (có thể thiếu vài tin ở đoạn này) …', ...acc], gap: true };
}

const DAY_MS = 86_400_000;
const dayStart = (ms: number) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };

/**
 * Ngày (00:00, ms) CŨ NHẤT đọc được từ các dòng phân cách ngày; null = chưa thấy.
 * Nhận: "Hôm nay", "Hôm qua", "dd/mm/yyyy", "dd/mm" (kèm giờ phía trước cũng được).
 * Chỉ xét dòng NGẮN — câu chat dài có chữ "hôm qua" không phải dòng phân cách.
 */
export function oldestDay(lines: string[], now: number): number | null {
  let best: number | null = null;
  const take = (ms: number) => { if (best === null || ms < best) best = ms; };
  const today = dayStart(now);
  for (const l of lines) {
    if (l.length > 32) continue;
    const s = l.toLowerCase();
    const rest = s.replace(/\b\d{1,2}:\d{2}\b/g, '').replace(/[\s,·\-–]+/g, ' ').trim();
    if (rest === 'hôm nay' || rest === 'today') { take(today); continue; }
    if (rest === 'hôm qua' || rest === 'yesterday') { take(today - DAY_MS); continue; }
    const m = /^(?:thứ \S+ |chủ nhật |t\d |cn )?(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?$/.exec(rest);
    if (!m) continue;
    const dd = Number(m[1]), mm = Number(m[2]);
    if (dd < 1 || dd > 31 || mm < 1 || mm > 12) continue;
    let y = m[3] ? Number(m[3]) : new Date(now).getFullYear();
    let t = new Date(y, mm - 1, dd).getTime();
    if (!m[3] && t > now + DAY_MS) { y -= 1; t = new Date(y, mm - 1, dd).getTime(); }
    take(t);
  }
  return best;
}
