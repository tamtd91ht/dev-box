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
// Phần chạy trong guest là CHỈ ĐỌC + cuộn + lớp báo/khoá (dùng chung cho mọi guest mà
// trợ lý đang đọc — lib/aiScreen.ts); không gõ, không gửi.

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

/** Dòng console guest in ra khi người dùng bấm Huỷ / bấm vào lớp khoá — renderer nghe bằng
 *  sự kiện 'console-message' của <webview> (guest không có preload để gọi thẳng). */
export const AI_BUSY_CANCEL_MARK = '__DBX_AI_BUSY__cancel';
export const AI_BUSY_FOCUS_MARK = '__DBX_AI_BUSY__focus';

export type GuestBusyMode = 'lock' | 'notice' | 'off';

/**
 * Lớp báo "Trợ lý AI đang làm việc" NGAY TRONG trang guest — HTML của app không nổi lên trên
 * <webview> được (guest vẽ ở tầng native), nên thông báo cho khung web phải nằm trong chính nó.
 *   · 'lock'   — phủ kín trang, nuốt mọi cú chuột / lăn (người dùng không thao tác được), thẻ báo + nút Huỷ.
 *   · 'notice' — chỉ thẻ báo + nút Huỷ, trang vẫn dùng bình thường.
 *   · 'off'    — gỡ.
 * Nằm trong shadow root ĐÓNG: innerText của trang không dính chữ của thẻ (trợ lý đọc trang
 * không thấy chính thông báo của mình), CSS của trang không lọt vào. Style đặt qua CSSOM nên
 * không vướng CSP. Script của app bấm / cuộn bằng dispatchEvent thẳng vào phần tử nên KHÔNG bị
 * lớp này chặn; riêng lăn chuột thật thì phải tạm nhả (GUEST_BUSY_PAUSE_JS).
 * Bàn phím: không chặn phím (automation gửi tin bằng phím thật) — thay vào đó bỏ focus trong
 * trang và báo renderer kéo focus về cửa sổ chính mỗi khi người dùng bấm vào lớp khoá.
 */
export function buildGuestBusyScript(mode: GuestBusyMode, text: string): string {
  return `(function(){
  try {
    var ID = 'dbx-ai-busy', MODE = ${json(mode)}, TEXT = ${json(text)};
    var host = document.getElementById(ID);
    if (MODE === 'off') { if (host) host.remove(); window.__dbxCollectStop = false; return true; }
    if (!host || !host.__dbx) {
      if (host) host.remove();
      window.__dbxCollectStop = false;
      host = document.createElement('div');
      host.id = ID;
      var root = host.attachShadow({ mode: 'closed' });
      var wrap = document.createElement('div');
      var card = document.createElement('div');
      var span = document.createElement('span');
      var btn = document.createElement('button');
      btn.textContent = 'Huỷ';
      var hs = host.style;
      hs.position = 'fixed'; hs.left = '0'; hs.top = '0'; hs.width = '100vw'; hs.height = '100vh'; hs.zIndex = '2147483647';
      var ws = wrap.style;
      ws.position = 'absolute'; ws.left = '0'; ws.top = '0'; ws.right = '0'; ws.bottom = '0';
      var cs = card.style;
      cs.position = 'absolute'; cs.top = '10px'; cs.left = '50%'; cs.transform = 'translateX(-50%)';
      cs.background = '#1f2937'; cs.color = '#fff'; cs.padding = '9px 12px'; cs.borderRadius = '10px';
      cs.font = '13px/1.45 system-ui, "Segoe UI", sans-serif'; cs.boxShadow = '0 6px 24px rgba(0,0,0,.4)';
      cs.display = 'flex'; cs.alignItems = 'center'; cs.gap = '12px'; cs.maxWidth = 'min(640px, 92vw)';
      cs.pointerEvents = 'auto'; cs.cursor = 'default';
      var bs = btn.style;
      bs.border = '0'; bs.borderRadius = '6px'; bs.padding = '5px 12px'; bs.cursor = 'pointer';
      bs.background = '#ef4444'; bs.color = '#fff'; bs.font = 'inherit'; bs.flex = 'none';
      btn.addEventListener('click', function(ev){
        ev.stopPropagation();
        if (window.__dbxCollectStop) return;
        window.__dbxCollectStop = true;
        span.textContent = 'Đang huỷ…';
        try { console.log(${json(AI_BUSY_CANCEL_MARK)}); } catch(_){}
      }, true);
      var swallow = function(ev){
        if (ev.target === btn) return;
        ev.stopPropagation();
        if (ev.cancelable) ev.preventDefault();
        if (ev.type === 'pointerdown') { try { console.log(${json(AI_BUSY_FOCUS_MARK)}); } catch(_){} }
      };
      ['pointerdown','mousedown','mouseup','click','dblclick','contextmenu','wheel','touchstart','dragstart'].forEach(function(t){
        wrap.addEventListener(t, swallow, { capture: true, passive: false });
      });
      card.appendChild(span); card.appendChild(btn); wrap.appendChild(card); root.appendChild(wrap);
      host.__dbx = { wrap: wrap, span: span };
      (document.body || document.documentElement).appendChild(host);
    }
    var p = host.__dbx;
    host.setAttribute('data-mode', MODE);
    host.style.pointerEvents = MODE === 'lock' ? 'auto' : 'none';
    host.style.opacity = '1';
    p.wrap.style.background = MODE === 'lock' ? 'rgba(15,23,42,.16)' : 'transparent';
    p.wrap.style.cursor = MODE === 'lock' ? 'not-allowed' : 'default';
    if (!window.__dbxCollectStop) p.span.textContent = TEXT;
    if (MODE === 'lock') { try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch(_){} }
    return true;
  } catch(_){ return false; }
})()`;
}

/** Tạm nhả / bật lại việc nuốt chuột của lớp khoá — quanh một cú LĂN CHUỘT THẬT của app. */
export const guestBusyPauseJs = (paused: boolean) => `(function(){
  var h = document.getElementById('dbx-ai-busy');
  if (h) h.style.pointerEvents = ${paused ? "'none'" : "(h.getAttribute('data-mode') === 'lock' ? 'auto' : 'none')"};
  return true;
})()`;

/** Ẩn / hiện lớp báo (vẫn khoá) — quanh một lần CHỤP màn hình để ảnh không dính thẻ báo. */
export const guestBusyVisibleJs = (visible: boolean) => `(function(){
  var h = document.getElementById('dbx-ai-busy');
  if (h) h.style.opacity = ${visible ? "'1'" : "'0'"};
  return true;
})()`;

// ── Danh sách hội thoại (cả phần khuất phía dưới) ────────────────────────────

export interface ChatRow {
  name: string;
  /** Nhãn giờ tin cuối đúng như Zalo ghi: "9 phút", "3 giờ", "Hôm qua", "2 ngày", "30/11". */
  time: string;
  /** Số tin chưa đọc trên dòng (0 = đã đọc; -1 = không rõ). */
  unread: number;
  group: boolean;
  /** Chữ xem trước của tin cuối (đã cắt ngắn). */
  preview: string;
}

/**
 * Đọc danh sách hội thoại của guest chat: danh sách là react-virtualized (chỉ ~13 dòng có trong
 * DOM) nên phải TỰ CUỘN danh sách trong trang để thấy phần khuất, gom dần, rồi trả về đầu.
 * `maxPages` màn hình; dừng sớm khi `stopAfterOlder` dòng liên tiếp có nhãn giờ khớp `olderRe`
 * (vd đã qua hết các hội thoại của hôm nay). Chỉ đọc + cuộn danh sách, không bấm gì.
 */
export function buildListChatsScript(
  dir: { listSelectors?: string[]; itemSelectors?: string[]; nameSelectors?: string[] },
  opts: { maxPages: number; olderRe?: string; stopAfterOlder?: number },
): string {
  return `(async function(){
  var R = { ok:false, error:'', rows:[], ended:false, pages:0 };
  try {
    var ITEM = ${json(dir.itemSelectors ?? [])}, NAME = ${json(dir.nameSelectors ?? [])};
    var MAXP = ${Math.max(1, Math.min(60, Math.floor(opts.maxPages)))}, OLDER = ${json(opts.olderRe ?? '')}, STOPN = ${Math.max(1, Math.floor(opts.stopAfterOlder ?? 6))};
    var olderRe = OLDER ? new RegExp(OLDER, 'i') : null;
    var sleep = function(ms){ return new Promise(function(r){ setTimeout(r, ms); }); };
    var tidy = function(s){ return String(s||'').replace(/\\s+/g,' ').trim(); };
    function rows(){
      for (var i=0;i<ITEM.length;i++){ try { var r = document.querySelectorAll(ITEM[i]); if (r.length) return r; } catch(_){} }
      return [];
    }
    function scroller(){
      var c = document.querySelector('.ReactVirtualized__Grid__innerScrollContainer') || document.querySelector('.virtualized-scroll') || document.querySelector('.ReactVirtualized__Grid');
      var g = 0;
      while (c && g++ < 6) { if (c.scrollHeight > c.clientHeight + 20) return c; c = c.parentElement; }
      return null;
    }
    function nameOf(row){
      for (var i=0;i<NAME.length;i++){ try { var n = row.querySelector(NAME[i]); if (n) { var t = tidy(n.textContent); if (t) return t; } } catch(_){} }
      return '';
    }
    function unreadOf(row){
      try {
        var leaves = row.querySelectorAll('*');
        for (var i=0;i<leaves.length;i++){
          if (leaves[i].children.length) continue;
          if (leaves[i].closest('[class*="avatar"], .preview-time, .z-conv-message, .conv-item-body')) continue;
          var t = String(leaves[i].textContent||'').replace(/\\s+/g,'');
          if (/^\\d{1,3}\\+?$/.test(t)) return parseInt(t, 10) || 1;
        }
        if (/unread/i.test(String(row.className||'')) || row.querySelector('[class*="unread"]')) return 1;
        return 0;
      } catch(_){ return -1; }
    }
    // Danh sách ở nền có thể chưa vẽ dòng nào → "hâm" bằng sự kiện cuộn.
    for (var w=0; w<20 && !rows().length; w++){
      var s0 = scroller();
      if (s0) { try { s0.scrollTop = 0; s0.dispatchEvent(new Event('scroll', { bubbles:true })); } catch(_){} }
      await sleep(300);
    }
    if (!rows().length) { R.error = 'danh sách hội thoại chưa hiện dòng nào'; return R; }
    var sc = scroller();
    if (sc) { sc.scrollTop = 0; sc.dispatchEvent(new Event('scroll', { bubbles:true })); await sleep(350); }
    var seen = {}, older = 0, waits = 0;
    for (var p=0; p<MAXP; p++){
      R.pages = p + 1;
      var rs = rows();
      for (var i=0;i<rs.length;i++){
        var nm = nameOf(rs[i]);
        if (!nm || seen[nm]) continue;
        seen[nm] = 1;
        var pt = rs[i].querySelector('.preview-time');
        var time = pt ? tidy(pt.textContent) : '';
        var pv = rs[i].querySelector('.z-conv-message, .conv-item-body');
        R.rows.push({ name: nm, time: time, unread: unreadOf(rs[i]), group: !!rs[i].querySelector('.zavatar-multi'), preview: pv ? tidy(pv.textContent).slice(0, 80) : '' });
        if (olderRe && time) { if (olderRe.test(time)) older++; else older = 0; }
      }
      if (olderRe && older >= STOPN) break;
      if (!sc) { R.ended = true; break; }
      if (sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 4) {
        // Zalo nạp thêm hội thoại cũ khi chạm đáy — chờ xem danh sách có dài ra không.
        if (waits >= 3) { R.ended = true; break; }
        var h = sc.scrollHeight; waits++;
        await sleep(800);
        if (sc.scrollHeight <= h) { R.ended = true; break; }
        continue;
      }
      sc.scrollTop = sc.scrollTop + Math.max(120, Math.floor(sc.clientHeight * 0.8));
      await sleep(280);
    }
    if (sc) { try { sc.scrollTop = 0; sc.dispatchEvent(new Event('scroll', { bubbles:true })); } catch(_){} }
    R.ok = true;
    return R;
  } catch(e){ R.error = 'lỗi trong trang: ' + (e && e.message ? e.message : String(e)); return R; }
})()`;
}

// ── Ghép các lần đọc + mốc ngày (chạy ở renderer, thuần hàm — có test) ───────

const tidy = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Chữ thừa của giao diện Zalo lẫn trong innerText khung tin (ĐO ĐƯỢC 02/12/2026): mã các nút
 *  thả cảm xúc ẩn dưới mỗi tin, và trạng thái gửi. Không phải nội dung chat. */
const UI_NOISE = /^(\/-strong|\/-heart|:>|:o|:-\(\(|:-h|Đã nhận|Đã gửi|Đã xem)$/;

/** Bỏ dòng trống + chữ thừa của giao diện, gọn khoảng trắng. */
export function cleanLines(raw: string[]): string[] {
  const out: string[] = [];
  for (const l of raw) { const t = tidy(l); if (t && !UI_NOISE.test(t)) out.push(t); }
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
  // Neo = một cụm dòng liên tiếp của phần đã gom, tìm lại trong lần đọc mới. ĐO ĐƯỢC trên
  // chat.zalo.me (02/12/2026): vài dòng ĐẦU của phần đã gom hay đổi giữa hai lần đọc (ảnh nạp
  // dần, trạng thái "Đã nhận"…) → chỉ thử neo ở đầu thì hụt và cả đoạn bị chép lặp. Nên trượt
  // neo xuống sâu dần (tới 60 dòng), bỏ neo quá ngắn chữ (dòng lặp "ok", giờ… dễ khớp nhầm).
  const maxStart = Math.min(60, Math.max(0, acc.length - 2));
  for (let s = 0; s <= maxStart; s++) {
    const len = Math.min(4, acc.length - s);
    if (len < 2) break;
    let chars = 0;
    for (let i = 0; i < len; i++) chars += acc[s + i].length;
    if (chars < 24 && s < maxStart) continue;
    // Lấy chỗ khớp CUỐI CÙNG trong snap: đoạn nối thật ở gần cuối lần đọc mới.
    for (let p = snap.length - len; p >= 0; p--) {
      let same = true;
      for (let i = 0; i < len; i++) if (snap[p + i] !== acc[s + i]) { same = false; break; }
      if (!same) continue;
      // snap còn dài hơn phần đã gom kể từ điểm nối (khung giữ hết tin + có tin mới tới) → lấy snap.
      if (snap.length - p >= acc.length - s) return { lines: snap, gap: false };
      return { lines: [...snap.slice(0, p), ...acc.slice(s)], gap: false };
    }
  }
  // Không nối được. Lần đọc mới dài hơn hẳn → khung giữ hết tin trong DOM, nó đã bao trọn phần
  // cũ: lấy nó, đừng chép lặp. Ngắn hơn (danh sách ảo) thì mới ghép kèm dấu hụt.
  if (snap.length >= acc.length) return { lines: snap, gap: true };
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
