// Browser Workspace Framework — Electron main process.
//
// This is the desktop SHELL around the existing Next.js DevBox. The main window
// simply loads the DevBox web UI (http://localhost:3000 by default); every
// existing tab (Redis/Kafka/Mongo/…) runs unchanged. The NEW capability is the
// "Workspace" tab: the renderer mounts Electron <webview> guests, one per
// plugin, each with its own persistent session partition.
//
// Responsibilities here (the "Browser Engine" + "Workspace Manager" layers of
// zalo-embed.md):
//   • create the window with webviewTag enabled + a hardened preload
//   • harden every <webview> guest (contextIsolation on, nodeIntegration off)
//   • per-partition permission allow-list, download policy, popup policy
//   • lifecycle logging (created / navigate / fail / crash / destroyed)
//   • clearSession IPC (the workspace "Logout")
//
// It knows NOTHING about Zalo specifically — plugins are declared in the
// renderer (lib/workspace/plugins.ts). Nothing here is hardcoded per website.

const { app, BrowserWindow, session, ipcMain, shell, Menu, safeStorage, clipboard, net, dialog, webContents, WebContentsView, Notification } = require('electron');
const { spawn, spawnSync, execFile } = require('child_process');
const fs = require('fs');
const http = require('http');
// `net` của Electron đã chiếm tên ở dòng trên — module net của Node vào tên khác.
const nodeNet = require('net');
const os = require('os');
const path = require('path');

// DESKTOP_PORT: chạy một bản thứ hai (test) tự dựng server ở cổng khác mà
// không đụng app đang mở trên :3000. DESKTOP_URL thì tắt hẳn việc tự dựng.
const APP_URL = process.env.DESKTOP_URL || `http://localhost:${Number(process.env.DESKTOP_PORT) || 3000}`;

// ── Mở file từ Explorer ("Open with → VHS DevBox") ─────────────────────────
//
// scripts/install-shortcuts.ps1 đăng ký vào registry HKCU một lệnh dạng
//
//   electron.exe "<repo>" "%1"
//
// nên đường dẫn file người dùng bấm vào tới đây qua process.argv. Chuột phải
// một file .xlsx trong Explorer → app bật lên (hoặc app đang chạy nhảy lên
// trước) và mở đúng file đó ở tab Office / tab Tools.
//
// Đuôi file được nhận PHẢI khớp với những gì renderer mở nổi — xem
// onOpenLocalFile trong app/page.tsx. Thêm đuôi ở đây mà renderer không hiểu
// thì file mở ra chỉ để trống.
//
// Danh sách này RỘNG HƠN danh sách mà install-shortcuts.ps1 đăng ký vào menu
// chuột phải, và như thế là đúng: menu "Open with" chỉ nên nhận những đuôi hay
// gặp, còn ở đây thì cứ mở được là mở — vì file còn tới bằng đường khác (kéo
// vào shortcut, dòng lệnh).
const OPENABLE_EXTS = new Set([
  '.xlsx', '.xlsm', '.csv', // tab Office → Bảng tính
  '.docx', '.doc', // tab Office → Văn bản (.doc qua Word / LibreOffice trên máy)
  '.md', '.markdown', '.mdown', '.mkd', '.mdx', // tab Tools → Markdown
  '.json', '.xml', '.svg', '.html', '.htm', // tab Tools → JSON/XML/HTML
  '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff', '.gif', '.avif', // tab Ảnh
]);

/**
 * Nhặt đường dẫn file mở-được ra khỏi một mảng argv.
 *
 * Phải lọc kỹ vì argv còn lẫn: đường dẫn electron.exe, thư mục app ('.' hoặc
 * repo root mà launcher truyền vào), và các cờ `--ws-config=…`/`--inspect`.
 * Chỉ nhận đúng một file có thật, đuôi nằm trong danh sách trên.
 */
function fileFromArgv(argv) {
  for (const raw of argv.slice(1)) {
    if (typeof raw !== 'string' || raw.startsWith('-')) continue;
    const ext = path.extname(raw).toLowerCase();
    if (!OPENABLE_EXTS.has(ext)) continue;
    try {
      const abs = path.resolve(raw);
      if (fs.statSync(abs).isFile()) return abs;
    } catch {}
  }
  return null;
}

/**
 * File Explorer yêu cầu mở nhưng renderer CHƯA sẵn sàng nhận.
 *
 * Khởi động nguội là ca chính: `next dev` biên dịch mất vài chục giây, trong
 * lúc đó chưa có trang nào để gửi IPC tới. Giữ đường dẫn ở đây rồi bắn đi khi
 * did-finish-load. Chỉ giữ MỘT — bấm mở nhiều file trong lúc app đang khởi
 * động thì file cuối thắng, chấp nhận được vì lần mở nguội là hiếm.
 */
let pendingOpenFile = null;

/**
 * Gửi đường dẫn xuống renderer; renderer chưa nạp xong thì xếp hàng chờ.
 *
 * Nhánh xếp hàng chỉ an toàn khi có người sẽ đọc lại: did-finish-load của cửa
 * sổ. Cửa sổ chưa tồn tại (app vừa mới ready) thì createWindow() sắp chạy và
 * sẽ nối listener đó — vẫn tới đích. Cửa sổ đang nạp lại (F5) cũng vậy, vì
 * listener sống theo webContents chứ không theo lượt nạp.
 */
function dispatchOpenFile(abs) {
  if (!abs) return;
  const win = BrowserWindow.getAllWindows()[0];
  if (!win || win.isDestroyed() || win.webContents.isLoading()) {
    pendingOpenFile = abs;
    log('OpenFileQueued', abs);
    return;
  }
  win.webContents.send('desktop:openLocalFile', abs);
  log('OpenFile', abs);
}

// ── In-app console ────────────────────────────────────────────────────────
// Every line the desktop shell prints (its own lifecycle log + the output of
// the `next dev` server it spawns) is mirrored into this ring buffer and
// streamed to the renderer over IPC. The UI shows it in a hidden-by-default
// Console drawer (components/DesktopConsole.tsx), so the app no longer needs
// a separate terminal window to be inspectable.
const LOG_LIMIT = 2000;
const logBuffer = [];
let logSeq = 0;

function pushLog(source, line) {
  const entry = { id: ++logSeq, ts: Date.now(), source, line };
  logBuffer.push(entry);
  if (logBuffer.length > LOG_LIMIT) logBuffer.splice(0, logBuffer.length - LOG_LIMIT);
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('desktop:log', entry);
  }
  // Still echo to the terminal when launched from one. When launched from the
  // desktop shortcut there is no console attached — swallow the write error.
  const text = `[${source} ${new Date(entry.ts).toISOString()}] ${line}\n`;
  try {
    process.stdout.write(text);
  } catch {}
  // Lines from the spawned server already land in devserver.log; persist the
  // shell's own lifecycle log so a bad launch (black window) can be diagnosed
  // AFTER the user closed it — the ring buffer dies with the process.
  if (source === 'shell') writeShellLog(text);
}

// shell.log = this launch, shell.prev.log = the one before (rotated at first
// write). Startup failures get reported after a relaunch, so the previous
// launch's log is the one that matters.
let shellLogFd = null;
function writeShellLog(text) {
  try {
    if (shellLogFd === null) {
      const dir = app.getPath('userData');
      const cur = path.join(dir, 'shell.log');
      try { fs.renameSync(cur, path.join(dir, 'shell.prev.log')); } catch { /* lần đầu */ }
      shellLogFd = fs.openSync(cur, 'a');
    }
    fs.writeSync(shellLogFd, text);
  } catch {
    shellLogFd = -1; // disk issue — give up silently, the in-app console still has it
  }
}

// Keep every workspace's browser profile (cookies/localStorage/IndexedDB/cache)
// inside the project at data/browser/ — machine-specific, gitignored — so
// logins persist across restarts and are easy to locate/wipe. Must run before
// app is ready. Persistent partitions land under data/browser/Partitions/.
app.setPath('userData', path.join(app.getAppPath(), 'data', 'browser'));

// ── User-Agent: nói thật là Chrome, đừng khoe là Electron ─────────────────
//
// UA mặc định của Electron có thêm token `Electron/43.2.0` ở giữa `Chrome/…` và
// `Safari/537.36`. Đúng về kỹ thuật (bên dưới là Chromium thật), nhưng các web
// app của Meta soi UA rất chặt:
//   • WhatsApp Web → "WhatsApp works with Google Chrome 100+" và CHẶN LUÔN, dù
//     Chromium bên dưới là 140. Nó không đọc nổi phiên bản khi gặp token lạ.
//   • Messenger / Facebook → luồng đăng nhập bị coi là "trình duyệt nhúng
//     không an toàn", nhập xong không vào được (nên phiên chẳng có gì để lưu).
//
// Bỏ token `Electron/x.y.z` là hết: phần còn lại của chuỗi đã là UA Chrome hợp
// lệ, không bịa thêm phiên bản nào cả — chỉ ngừng tự khai thêm. Đặt qua
// `userAgentFallback` nên áp cho MỌI session/partition (cửa sổ chính lẫn từng
// <webview> guest) mà không phải sửa từng chỗ. Plugin nào cần UA riêng vẫn
// override được bằng `plugin.userAgent` (lib/workspace/types.ts).
app.userAgentFallback = app.userAgentFallback.replace(/ Electron\/[\d.]+/i, '');

const DEFAULT_CONFIG = {
  persistSession: true,
  lazyLoad: true,
  maxActiveWorkspace: 3,
  keepAlive: true,
  allowDownload: true,
  enableDevTools: true,
  // 'ask' = hỏi nơi lưu mỗi lần tải (như Chrome) · 'auto' = tự lưu, không hỏi.
  downloadMode: 'ask',
  // Thư mục cố định cho download; '' = Downloads của máy / chỗ lưu lần trước.
  downloadDir: '',
};

// Web APIs a workspace guest is allowed to request. Everything else is denied.
// (Screen capture, geolocation, HID/serial/USB, MIDI are NOT granted.)
// Guest bị ẨN THÔNG BÁO theo cấu hình Workspace (🔕 toàn cục / từng tài khoản).
// Renderer đẩy trạng thái xuống qua workspace:setNotifMuted; hai handler quyền
// trong configurePartition hỏi lại MỖI LẦN trang xin/hiện notification — nên
// bật/tắt ăn ngay, không cần nạp lại guest. Chỉ quản partition Workspace
// (ws-*): browser/links/google không có nút 🔕, không bị đụng.
const notifMuted = { all: false, parts: new Set() };
const notifPartKey = (part) => String(part || '').replace(/^persist:/, '');
function notifAllowed(part) {
  const key = notifPartKey(part);
  if (!key.startsWith('ws-')) return true;
  return !notifMuted.all && !notifMuted.parts.has(key);
}

const ALLOWED_PERMISSIONS = new Set([
  'notifications',
  'media', // mic + camera for voice/video calls
  'fullscreen',
  'pointerLock',
  'clipboard-read',
  'clipboard-sanitized-write',
  'persistent-storage', // IndexedDB durability — Zalo needs it to hold state
]);

function log(tag, msg) {
  pushLog('shell', `${tag}${msg ? ' — ' + msg : ''}`);
}

/**
 * Tab Workspace (Zalo/Telegram/... — partition `persist:ws-{plugin}-{acct}`).
 *
 * Workspace la MOT APP DONG TRONG APP: quet QR, dang nhap, doi subdomain, bam
 * link trong tin nhan — tat ca phai dien ra NGAY TRONG cua so do. DevBox khong
 * chan, khong hoi, khong day URL di dau ca.
 *
 * Phai phan biet voi cac <webview> con lai vi chung la TRINH XEM da nang va co
 * luat rieng: tab Links (persist:links-*), tab Browser, viewer Google
 * (persist:ws-google-viewer) — khong ap luat cua workspace vao chung.
 */
const WORKSPACE_PARTITION = /^(persist:)?ws-(?!google-viewer\b)[a-z0-9-]+$/i;

/**
 * Tab Browser (trinh duyet da tab trong app — partition `persist:browser-*`,
 * xem bmPartition trong lib/bookmarks.ts).
 *
 * Rieng o day, target=_blank / window.open phai mo TAB MOI TRONG APP chu khong
 * day ra Chrome/Edge: phien dang nhap cua profile nam trong partition nay,
 * browser ngoai khong co cookie do nen link se ra trang login.
 */
const BROWSER_PARTITION = /^(persist:)?browser-[a-z0-9-]+$/i;

/**
 * Tab "Zalo API" (thu nghiem) — partition rieng `persist:zaloapi-*`.
 *
 * Tach han khoi WORKSPACE_PARTITION vi day la nhanh THU NGHIEM: tai su dung API
 * noi bo cua Zalo Web sau khi quet QR. Duoc cap cung quyen guest (permission +
 * sendKey) nhu workspace, nhung nhan dien rieng de log/kiem toan khong lan voi
 * luong DOM cu. Doc cookie HttpOnly cua phien nay la buoc rieng — xem handler
 * `zaloapi:readCookies` ben duoi.
 */
const ZALOAPI_PARTITION = /^(persist:)?zaloapi-[a-z0-9-]+$/i;

/** Guest partition duoc dieu khien tu ngoai (workspace cu HOAC nhanh Zalo API). */
const CONTROLLABLE_PARTITION = (p) =>
  typeof p === 'string' && (WORKSPACE_PARTITION.test(p) || ZALOAPI_PARTITION.test(p));

/**
 * Cua so an tra cho `window.open()` cua guest song bao lau truoc khi bi huy.
 *
 * Khong phai con so tuy y: web app do popup co bi chan hay khong bang cach soi
 * `w.closed` SAU khi goi window.open (Zalo kiem lai sau mot nhip), nen cua so
 * phai con song luc do — huy ngay la `closed === true` va app bao "popup bi
 * chan". 10s du rong cho moi kieu kiem tra tre ma van khong giu rac lai lau.
 */
const POPUP_STUB_TTL_MS = 10_000;

/**
 * Bao renderer mo URL thanh TAB MOI trong tab Browser, KEM NGU CANH TAB CHA.
 *
 * Vi sao khong gui moi URL tran: tab moi la mot <webview> hoan toan moi, nen no
 * khong co gi cua tab cha — khong Referer, khong sessionStorage. Rat nhieu trang
 * giu bo loc / so trang trong sessionStorage roi doc lai o trang sau; mat no thi
 * bam sang trang 2 ra ket qua rong, hoac trang coi la truy cap truc tiep va da
 * ve trang mac dinh. Doc san o day roi gui kem, LinkViewer dung lai truoc khi
 * trang dich chay (xem prop `opener` cua LinkViewer).
 *
 * `sessionStorage` phai doc TAI DAY, luc guest cha con dang o dung trang do —
 * mot nhip sau la nguoi dung co the da dieu huong di.
 *
 * Doc that bai (origin chan storage, guest vua chet) thi van gui URL: mat bo loc
 * con hon khong mo duoc tab.
 */
function sendOpenInBrowserTab(win, guest, url) {
  const openerUrl = (() => {
    try { return guest.getURL() || ''; } catch { return ''; }
  })();
  const send = (session) => {
    if (win.isDestroyed()) { shell.openExternal(url); return; }
    win.webContents.send('workspace:openInBrowserTab', { url, opener: openerUrl, session });
    log('OpenInBrowserTab', `${url} · ss=${session.length}`);
  };
  // `sessionStorage` la cua MAIN FRAME cua tab cha — link bam trong iframe van
  // lay storage cua trang chu, dung nhu trinh duyet that.
  //
  // try/catch DONG BO bao ngoai .catch(): guest da bi huy thi executeJavaScript
  // nem ngay tai cho, khong tra ve promise nao de bat — khong bao la ca cu mo
  // tab im lang khong xay ra.
  try {
    guest
      .executeJavaScript('(() => { try { return Object.entries(sessionStorage); } catch { return []; } })()', false)
      .then((entries) => send(Array.isArray(entries) ? entries : []))
      .catch(() => send([]));
  } catch {
    send([]);
  }
}

/**
 * Hai host co cung "domain dang ky" (bo subdomain) → coi la CUNG MOT APP.
 * chat.zalo.me vs id.zalo.me → cung zalo.me. Tho nhung du: chi dung de phan biet
 * "URL cua chinh app nay" voi "link nguoi ta gui trong tin nhan".
 */
function sameApp(a, b) {
  const reg = (h) => h.toLowerCase().split('.').slice(-2).join('.');
  return !!a && !!b && reg(a) === reg(b);
}

/** Host cua mot URL, '' neu khong parse duoc. */
function hostOf(u) {
  try {
    return new URL(u).hostname;
  } catch {
    return '';
  }
}

/**
 * Bam link trong tin nhan workspace → HOI nguoi dung mo o dau. Renderer dung
 * modal hai lua chon (tab Links / tab Browser) roi tu mo, xem
 * components/OpenLinkDialog.tsx.
 *
 * Main process khong ve duoc UI nen chi day URL qua IPC. Neu khong con cua so
 * nao (dang tat app) thi danh mo browser ngoai — luc do khong con tab Links hay
 * tab Browser nao ton tai de mo vao, va de mat hut link con te hon.
 */
function askOpenTarget(url) {
  const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
  if (!win) {
    shell.openExternal(url);
    log('OpenExternal', `${url} (no window)`);
    return;
  }
  win.webContents.send('workspace:openRequest', url);
  log('OpenRequest', url);
}

/** Duong dan file cau hinh — dung chung boi loadConfig va IPC downloadPrefs:set. */
const configFile = () => path.join(app.getPath('userData'), 'workspace.config.json');

/** Merge userData/workspace.config.json over the defaults. Missing file = defaults. */
function loadConfig() {
  try {
    const file = configFile();
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const cfg = raw && typeof raw === 'object' && raw.workspace ? raw.workspace : raw;
    log('ConfigLoaded', file);
    return { ...DEFAULT_CONFIG, ...(cfg || {}) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

let CONFIG = { ...DEFAULT_CONFIG };
/** Partitions we've already wired handlers onto (idempotency). */
const configuredPartitions = new Set();

/**
 * Partition cua mot guest ('' neu chua biet) — dung de biet guest nay co phai
 * tab Workspace hay khong.
 *
 * Doc bang DANH TINH session chu khong bang bien tam cua `will-attach-webview`:
 * `session.fromPartition(p)` luon tra ve dung mot object cho moi partition, nen
 * phep so sanh nay khong the lan hai guest voi nhau. Neu chot theo bien tam thi
 * co the lech, vi `will-attach-webview` va `did-attach-webview` la hai event roi
 * nhau — nhieu webview mount cung mot nhip render (Zalo + Telegram + tab Links)
 * la thu tu xen vao nhau, va luat cua workspace se ap sai guest.
 */
/** Live guest webContents by partition — for main-process input injection. */
const guestByPartition = new Map();

function partitionOf(guest) {
  for (const part of configuredPartitions) {
    try {
      if (session.fromPartition(part) === guest.session) return part;
    } catch {
      /* partition khong con — bo qua */
    }
  }
  return '';
}

/** Attach permission / download / popup policy to a guest partition once. */
// Google chan dang nhap trong embedded browser ("This browser or app may not
// be secure") bang cach soi User-Agent/headers o FLOW DANG NHAP. Workaround
// pho bien: rieng cac host dang nhap Google, trinh UA Firefox (Google khong
// ap heuristic "embedded Chrome" cho Firefox) va bo header Sec-CH-UA* (Firefox
// khong gui client hints nen giu lai la tu mau thuan). Moi trang khac giu
// nguyen UA Chrome cua guest. Dang nhap lot mot lan la cookie luu ben trong
// partition — tu do Docs/Sheets editor day du chay ngay trong app.
const GOOGLE_LOGIN_HOSTS = /(^|\.)accounts\.google\.com$|(^|\.)gds\.google\.com$/;
const FIREFOX_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:131.0) Gecko/20100101 Firefox/131.0';

// ── Client Hints: khai thuong hieu "Google Chrome" ────────────────────────
//
// Bo token `Electron/...` khoi UA (xem app.userAgentFallback o tren) VAN CHUA
// DU cho WhatsApp Web — no khong doc chuoi UA ma doc User-Agent Client Hints.
// Electron khai brand la "Chromium" chu khong phai "Google Chrome", nen check
// "co phai Chrome that khong" cua WhatsApp truot, va no bao "WhatsApp works
// with Google Chrome 100+" du Chromium ben duoi la 140.
//
// Hai mat trong cung mot su that phai khop nhau, thieu mat nao cung truot:
//   1. HEADER `Sec-CH-UA*` gui kem moi request (xu ly ngay duoi day)
//   2. `navigator.userAgentData` doc trong trang (xem CLIENT_HINTS_PATCH)
// Ca hai deu lay so phien ban tu chinh UA that, khong hardcode — nang Electron
// len la tu dong dung theo, khong con cho nao phai sua tay.
const CHROME_MAJOR = (() => {
  const m = /Chrome\/(\d+)/.exec(app.userAgentFallback || '');
  return m ? m[1] : '140';
})();
const CHROME_FULL = (() => {
  const m = /Chrome\/([\d.]+)/.exec(app.userAgentFallback || '');
  return m ? m[1] : `${CHROME_MAJOR}.0.0.0`;
})();

// Thu tu brand + chuoi "Not?A_Brand" la dung khuon Chrome that gui, giu nguyen
// de khong tao ra mot dau van tay la hoac.
const SEC_CH_UA = `"Chromium";v="${CHROME_MAJOR}", "Google Chrome";v="${CHROME_MAJOR}", "Not?A_Brand";v="99"`;
const SEC_CH_UA_FULL = `"Chromium";v="${CHROME_FULL}", "Google Chrome";v="${CHROME_FULL}", "Not?A_Brand";v="99.0.0.0"`;

/**
 * Nhung host soi Client Hints de chan "trinh duyet nhung". Chi ap cho dung may
 * host nay — moi trang khac giu nguyen hanh vi mac dinh cua Electron, khong
 * dung den mot dong nao cua lop nay.
 */
const CHROME_BRAND_HOSTS = /(^|\.)(whatsapp\.com|messenger\.com|facebook\.com|fbcdn\.net)$/i;

/**
 * Host duoc phep "thang cap" cookie phien thanh cookie luu ben (xem
 * wireSessionCookiePersistence).
 *
 * Rancher phat `R_SESS` KHONG co Expires tru khi tick "Keep me logged in", nen
 * Chromium giu no trong RAM va mat sach khi dong app — dung mot lan la phai go
 * lai user/pass. Chrome that che giau dieu nay bang "Continue where you left
 * off" (hoi sinh session cookie qua cac lan khoi dong); Electron khong co, nen
 * ta lam phan tuong duong nhung CO GIOI HAN: chi cho dung nhung host noi bo
 * duoc liet ke o day.
 *
 * KHONG mo rong thanh ".*": cookie phien la lua chon co chu dich cua trang web
 * ("het phien thi dang xuat"). Ghi de no cho MOI trang la bien mot may dung
 * chung thanh may luon-dang-nhap-san — chi lam voi cong cu noi bo cua minh.
 */
const PERSIST_SESSION_HOSTS =
  /(^|\.)(rancher[a-z0-9-]*\.omicrm\.services|jenkins[a-z0-9-]*\.(omicrm\.services|vihatsoftware\.com)|gitlab\.vihatgroup\.com)$/i;

/** Cookie phien duoc gia han bao lau khi thang cap thanh luu ben. */
const SESSION_COOKIE_TTL_DAYS = 30;

/**
 * Thang cap cookie PHIEN (khong Expires) thanh cookie luu ben cho cac host o
 * PERSIST_SESSION_HOSTS.
 *
 * `cookies.set` lai chinh cookie do kem `expirationDate` — Chromium ghi de ban
 * ghi cu (cung domain+path+name) va lan nay ghi xuong dia. Viec set nay lai
 * phat them mot su kien 'changed', nhung vong lap dung ngay: cookie moi co
 * `session === false` nen lan hai bi loc o dieu kien dau.
 *
 * `cause === 'expired'|'evicted'|'expired-overwrite'` va `removed` deu bi bo
 * qua: do la cookie dang bi go, dung lai la hoi sinh thu da chet.
 */
function wireSessionCookiePersistence(ses, part) {
  ses.cookies.on('changed', (_evt, cookie, cause, removed) => {
    if (removed || cookie.session !== true) return;
    if (cause !== 'explicit' && cause !== 'overwrite') return;
    if (!PERSIST_SESSION_HOSTS.test(cookie.domain || '')) return;

    // Cookie co domain bat dau bang '.' la cookie ap cho ca subdomain; URL de
    // set phai la host that, nen bo dau cham di.
    const host = (cookie.domain || '').replace(/^\./, '');
    const url = `${cookie.secure ? 'https' : 'http'}://${host}${cookie.path || '/'}`;

    ses.cookies
      .set({
        url,
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        sameSite: cookie.sameSite,
        expirationDate: Date.now() / 1000 + SESSION_COOKIE_TTL_DAYS * 24 * 3600,
      })
      .then(() => log('CookiePersist', `${part} · ${host} · ${cookie.name}`))
      .catch((err) => log('CookiePersistError', `${part} · ${host} · ${cookie.name} · ${err && err.message}`));
  });
}

/**
 * Va lai `navigator.userAgentData` trong trang cho khop voi header o tren.
 *
 * Chay o `document-start` nen no vao truoc moi script cua trang — WhatsApp doc
 * userAgentData rat som, sua sau khi trang chay la muon. `getHighEntropyValues`
 * cung phai tra ve dung bo do: WhatsApp goi ham nay chu khong chi doc `brands`.
 */
const CLIENT_HINTS_PATCH = `
(function(){
  try{
    var brands = [
      { brand: 'Chromium', version: '${CHROME_MAJOR}' },
      { brand: 'Google Chrome', version: '${CHROME_MAJOR}' },
      { brand: 'Not?A_Brand', version: '99' }
    ];
    var high = {
      architecture: 'x86', bitness: '64', model: '',
      platform: 'Windows', platformVersion: '15.0.0',
      uaFullVersion: '${CHROME_FULL}', wow64: false,
      fullVersionList: [
        { brand: 'Chromium', version: '${CHROME_FULL}' },
        { brand: 'Google Chrome', version: '${CHROME_FULL}' },
        { brand: 'Not?A_Brand', version: '99.0.0.0' }
      ]
    };
    var data = {
      brands: brands, mobile: false, platform: 'Windows',
      getHighEntropyValues: function(hints){
        var out = { brands: brands, mobile: false, platform: 'Windows' };
        (hints||[]).forEach(function(h){ if(h in high) out[h] = high[h]; });
        return Promise.resolve(out);
      },
      toJSON: function(){ return { brands: brands, mobile: false, platform: 'Windows' }; }
    };
    Object.defineProperty(navigator, 'userAgentData', { get: function(){ return data; }, configurable: true });
  }catch(e){}
})();
`;


// ── Chrome extension cho tab Browser ─────────────────────────────────────────
//
// CHI AP CHO `persist:browser-*`. Workspace (Zalo/Telegram), Links, Google
// viewer, Zalo API deu KHONG nap extension: cac tab do la APP-TRONG-APP dang
// dang nhap that, mot content script hong la hong phien lam viec cua nguoi
// dung — con tab Browser thi von la trinh duyet, hong thi dong tab la xong.
//
// ELECTRON HO TRO DEN DAU (doc ky truoc khi ky vong):
//   ✓ content script  — chen JS/CSS vao trang. Day la thu chay TOT NHAT, va la
//     ly do chinh de co tinh nang nay.
//   ✓ chrome.storage, chrome.runtime (messaging co ban), i18n
//   ✓ MV3 service worker — ho tro MOT PHAN
//   ✗ chrome.tabs, chrome.webRequest, declarativeNetRequest
//   ✗ browser action / popup toolbar / options page / devtools page
//
// He qua: extension TU VIET dang content script chay ngon. Extension tai ve tu
// Chrome Web Store (uBlock Origin, trinh quan ly mat khau...) phan lon KHONG
// chay dung vi chung song bang chrome.tabs/webRequest va cai nut tren thanh
// cong cu. Ta van nap, nhung bao truoc trong UI chu khong hua hen.
//
// CHI NAP THU MUC DA GIAI NEN. File .crx la zip da ky, Electron khong doc —
// nguoi dung tu giai nen roi tro vao thu muc.
//
// NAP LAI MOI LAN CHAY: Electron khong nho extension qua cac lan khoi dong,
// nen danh sach nam trong extensions.json va duoc nap lai khi partition duoc
// cau hinh lan dau.

/** Thu muc chua extension + file khai bao. Nam trong userData (gitignored). */
const extDir = () => path.join(app.getPath('userData'), 'extensions');
const extManifestFile = () => path.join(extDir(), 'extensions.json');

/**
 * Danh sach extension da dang ky: [{ id, path, name, version, enabled }].
 * `id` la id do Electron cap luc nap — doi moi lan nap nen KHONG dung lam khoa
 * ben vung; khoa that su la `path`.
 */
function readExtRegistry() {
  try {
    const raw = fs.readFileSync(extManifestFile(), 'utf8');
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list.filter((e) => e && typeof e.path === 'string') : [];
  } catch {
    return [];
  }
}

function writeExtRegistry(list) {
  try {
    fs.mkdirSync(extDir(), { recursive: true });
    fs.writeFileSync(extManifestFile(), JSON.stringify(list, null, 2), 'utf8');
    return true;
  } catch (err) {
    log('ExtRegistryError', String((err && err.message) || err));
    return false;
  }
}

/**
 * Chon icon hop nhat cho thanh cong cu: uu tien 32-48px (thanh cong cu nho),
 * khong co thi lay cai nao cung duoc. Tra ve duong dan TUONG DOI trong
 * extension — UI ghep voi chrome-extension://<id>/ de hien.
 */
function pickIcon(m) {
  const a = m.action || m.browser_action || m.page_action || {};
  const sets = [a.default_icon, m.icons].filter((x) => x && typeof x === 'object');
  for (const set of sets) {
    for (const size of ['32', '48', '16', '64', '128']) {
      if (typeof set[size] === 'string') return set[size];
    }
    const first = Object.values(set).find((v) => typeof v === 'string');
    if (first) return first;
  }
  // default_icon co the la mot chuoi don thay vi map.
  if (typeof a.default_icon === 'string') return a.default_icon;
  return '';
}

/**
 * Doc manifest.json cua mot thu muc extension.
 * Tra ve null neu khong phai extension hop le — UI dung cai nay de tu choi
 * NGAY luc nguoi dung chon thu muc, thay vi de Electron nem loi kho hieu.
 */
function readExtManifest(dir) {
  try {
    const raw = fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8');
    const m = JSON.parse(raw);
    if (!m || typeof m !== 'object') return null;
    return {
      name: typeof m.name === 'string' ? m.name : path.basename(dir),
      version: typeof m.version === 'string' ? m.version : '?',
      manifestVersion: m.manifest_version === 2 ? 2 : 3,
      // Cac field bao hieu extension se KHONG chay dung tren webview.
      wantsTabs: JSON.stringify(m.permissions || []).includes('tabs'),
      wantsWebRequest: /webRequest|declarativeNetRequest/.test(JSON.stringify(m.permissions || [])),
      hasAction: !!(m.action || m.browser_action || m.page_action),
      hasContentScripts: Array.isArray(m.content_scripts) && m.content_scripts.length > 0,
      /** Cac mau URL extension nay chay tren — UI hien de nguoi dung biet phai
       *  mo trang nao thi no moi lam gi. Thieu thong tin nay thi "cai xong khong
       *  thay gi" trong nhu loi, du that ra chi la dang dung sai trang. */
      matches: (Array.isArray(m.content_scripts) ? m.content_scripts : [])
        .flatMap((c) => (Array.isArray(c && c.matches) ? c.matches : []))
        .filter((x) => typeof x === 'string'),
      // Thanh cong cu trong DevBox can 3 thu nay: trang popup, icon, tooltip.
      popupPage: (() => {
        const a = m.action || m.browser_action || m.page_action || {};
        return typeof a.default_popup === 'string' ? a.default_popup : '';
      })(),
      actionTitle: (() => {
        const a = m.action || m.browser_action || m.page_action || {};
        return typeof a.default_title === 'string' ? a.default_title : '';
      })(),
      icon: pickIcon(m),
    };
  } catch {
    return null;
  }
}

/** Cac session `persist:browser-*` da cau hinh — de nap/go extension nong. */
const browserSessions = new Set();

/**
 * Nap mot extension vao MOT session. Nuot loi va tra ve ket qua thay vi nem:
 * mot extension hong khong duoc phep lam chet ca tab Browser.
 */
async function loadExtInto(ses, entry) {
  try {
    const ext = await ses.extensions.loadExtension(entry.path, { allowFileAccess: false });
    return { ok: true, id: ext.id, name: ext.name, version: ext.version };
  } catch (err) {
    const msg = String((err && err.message) || err);
    log('ExtLoadError', `${entry.path} · ${msg}`);
    return { ok: false, error: msg };
  }
}

/** Nap moi extension dang bat vao mot session browser vua duoc tao. */
async function loadEnabledExtensions(ses) {
  const list = readExtRegistry().filter((e) => e.enabled !== false);
  // Cai DA NAP roi thi bo qua — ham nay duoc goi lai moi lan mot guest browser
  // gan vao (xem did-attach-webview), nen phai idempotent, khong duoc nap chong.
  let already = new Set();
  try {
    already = new Set(ses.extensions.getAllExtensions().map((x) => path.resolve(x.path)));
  } catch {
    /* session moi tinh — chua co gi */
  }
  for (const entry of list) {
    if (already.has(path.resolve(entry.path))) continue;
    if (!fs.existsSync(entry.path)) {
      log('ExtMissing', entry.path);
      continue;
    }
    const r = await loadExtInto(ses, entry);
    if (r.ok) log('ExtLoaded', `${r.name} ${r.version} · ${entry.path}`);
  }
}

/** Go mot extension khoi moi session browser (theo duong dan thu muc). */
function unloadExtEverywhere(dirPath) {
  const target = path.resolve(dirPath);
  for (const ses of browserSessions) {
    try {
      for (const ext of ses.extensions.getAllExtensions()) {
        if (path.resolve(ext.path) === target) ses.extensions.removeExtension(ext.id);
      }
    } catch {
      /* session da chet — bo qua */
    }
  }
}
function configurePartition(part) {
  if (!part || configuredPartitions.has(part)) return;
  configuredPartitions.add(part);
  const ses = session.fromPartition(part);

  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    try {
      const host = new URL(details.url).hostname;
      // [TAM THOI - CHAN DOAN] In moi document request toi Google de biet host
      // that su cua trang dang nhap. Go sau khi da chot regex GOOGLE_LOGIN_HOSTS.
      if (details.resourceType === 'mainFrame' && /google|youtube/i.test(host)) {
        log('GAuthProbe', `${GOOGLE_LOGIN_HOSTS.test(host) ? 'UA-FIREFOX' : 'UA-CHROME '} ${host} ${details.url.slice(0, 120)}`);
      }
      if (GOOGLE_LOGIN_HOSTS.test(host)) {
        const headers = { ...details.requestHeaders };
        headers['User-Agent'] = FIREFOX_UA;
        for (const k of Object.keys(headers)) {
          if (/^sec-ch-ua/i.test(k)) delete headers[k];
        }
        callback({ requestHeaders: headers });
        return;
      }
      // Meta (WhatsApp / Messenger / Facebook): khai brand "Google Chrome".
      // GHI DE chu khong xoa — xoa het Sec-CH-UA* thi trang coi nhu trinh duyet
      // khong ho tro client hints, cung roi vao dung nhanh "hay dung Chrome".
      if (CHROME_BRAND_HOSTS.test(host)) {
        const headers = { ...details.requestHeaders };
        headers['sec-ch-ua'] = SEC_CH_UA;
        headers['sec-ch-ua-mobile'] = '?0';
        headers['sec-ch-ua-platform'] = '"Windows"';
        // Chi gui cac hint "entropy cao" khi trang da hoi den — tu dinh them
        // vao moi request la mot dau van tay khac Chrome that.
        if ('sec-ch-ua-full-version-list' in headers) headers['sec-ch-ua-full-version-list'] = SEC_CH_UA_FULL;
        if ('sec-ch-ua-full-version' in headers) headers['sec-ch-ua-full-version'] = `"${CHROME_FULL}"`;
        callback({ requestHeaders: headers });
        return;
      }
    } catch {
      /* URL la ve (chrome-extension:, data:, ...) — bo qua */
    }
    callback({ requestHeaders: details.requestHeaders });
  });

  // `notifications` hỏi thêm notifAllowed(part): tài khoản đang 🔕 thì trang
  // đọc được "denied" và Windows không hiện toast — đánh giá mỗi lần gọi nên
  // đổi cờ là ăn ngay.
  ses.setPermissionRequestHandler((_wc, permission, callback) => {
    const ok = ALLOWED_PERMISSIONS.has(permission)
      && (permission !== 'notifications' || notifAllowed(part));
    if (!ok) log('PermissionDenied', `${part} · ${permission}`);
    callback(ok);
  });

  // Synchronous permission CHECKS (e.g. Notification.permission, navigator
  // .storage.persisted()) must agree with the request handler, otherwise apps
  // read "denied" and never show notifications.
  ses.setPermissionCheckHandler((_wc, permission) =>
    ALLOWED_PERMISSIONS.has(permission)
      && (permission !== 'notifications' || notifAllowed(part)));

  wireDownloadPolicy(ses, part);
  wireSessionCookiePersistence(ses, part);

  // Extension CHI cho tab Browser. Cac partition khac (Workspace/Links/Google/
  // Zalo API) la app-trong-app dang dang nhap that — khong chen script la vao.
  if (BROWSER_PARTITION.test(part)) {
    browserSessions.add(ses);
    void loadEnabledExtensions(ses);
  }
}

/**
 * Nhớ thư mục tải về giữa các lần chọn — userData/download-state.json.
 *
 * Chỉ một trường `lastDir`: lần sau hộp thoại Save mở đúng chỗ vừa lưu,
 * không bắt người dùng lần mò lại cây thư mục. Lỗi ghi thì bỏ qua — không để việc
 * lưu state làm chệch luồng tải file.
 */
const downloadStateFile = () => path.join(app.getPath('userData'), 'download-state.json');

function readLastDownloadDir() {
  try {
    const raw = JSON.parse(fs.readFileSync(downloadStateFile(), 'utf8'));
    const dir = raw && typeof raw.lastDir === 'string' ? raw.lastDir : '';
    if (dir && fs.existsSync(dir)) return dir;
  } catch {
    /* chưa có state / file hỏng — dùng mặc định */
  }
  return '';
}

function writeLastDownloadDir(dir) {
  try {
    fs.writeFileSync(downloadStateFile(), JSON.stringify({ lastDir: dir }, null, 2), 'utf8');
  } catch (err) {
    log('DownloadStateError', err && err.message);
  }
}

/**
 * Thư mục mặc định khi tải: `downloadDir` trong config → chỗ vừa lưu lần trước
 * → Downloads của máy.
 */
function defaultDownloadDir() {
  const configured = typeof CONFIG.downloadDir === 'string' ? CONFIG.downloadDir.trim() : '';
  if (configured && fs.existsSync(configured)) return configured;
  return readLastDownloadDir() || app.getPath('downloads');
}

/** Tên file không đạp file cũ: trùng thì đánh số " (n)". */
function uniquePath(dir, file) {
  const ext = path.extname(file);
  const base = path.basename(file, ext);
  let target = path.join(dir, file);
  for (let i = 1; fs.existsSync(target); i++) target = path.join(dir, `${base} (${i})${ext}`);
  return target;
}

/**
 * BAO LOI TAI FILE CHO NGUOI DUNG THAY — khong chi ghi log terminal.
 *
 * VI SAO CAN: truoc day moi nhanh hong cua `will-download` deu ket thuc bang
 * `item.cancel()` + mot dong `log(...)`. Log chay ra terminal, ma nguoi dung
 * binh thuong KHONG mo terminal — nen bam nut tai file thi "khong co gi xay
 * ra", khong biet tai sao, khong biet co phai minh bam hut khong. Dung mot
 * trieu chung voi "mo lien ket khong duoc" da sua o tren: that bai im lang.
 *
 * Dung `dialog.showMessageBox` chu khong dung mot kenh toast rieng: main
 * process chua co duong bao trang thai nao sang renderer (chi co cac kenh
 * 'workspace:open*'), va dung dialog thi thong bao van hien ke ca khi renderer
 * chua mount hay dang ket. Cung ly do da chon dialog cho Save o duoi.
 *
 * KHONG truyen cua so cha — cung ly do nhu `saveDialogOptions`: hop thoai modal
 * gan vao cua so bi <webview> native che mat, ket phia sau va khong bam duoc.
 */
function notifyDownloadFailed(title, detail) {
  try {
    dialog.showMessageBox({
      type: 'warning',
      title: 'Tải file không thành công',
      message: title,
      detail,
      buttons: ['Đóng'],
      noLink: true,
    }).catch(() => {});
  } catch {
    /* dialog khong dung duoc (app dang thoat) — da co log o noi goi */
  }
}

/**
 * Download policy for ONE session — dùng chung cho session mặc định (UI DevBox,
 * vd nút ⬇ tab Google) lẫn partition của từng webview guest.
 *
 * Mặc định HỎI NƠI LƯU như Chrome, bằng `dialog.showSaveDialog` của app. Khác
 * với hộp thoại Save MẶC ĐỊNH của Electron (bật lên khi KHÔNG ai đặt savePath)
 * — cái đó từng làm app crash văng ra ngoài.
 *
 * Lưu ý then chốt: `will-download` là ĐỒNG BỘ. Handler trả về mà chưa gọi
 * `setSavePath` thì Electron đã tự chốt đường dẫn (Downloads) và bật hộp thoại
 * Save riêng của nó — gọi `setSavePath` sau `await` là vô hiệu, `item.pause()`
 * cũng không hoãn được quyết định đó. Nên luồng ở đây là: chốt ngay một file
 * tạm trong userData/downloads-tmp, hỏi nơi lưu song song, rồi CHUYỂN file sang
 * chỗ người dùng chọn khi tải xong. Bấm Cancel → `item.cancel()` + dọn file tạm.
 *
 * Đặt `downloadMode: "auto"` trong userData/workspace.config.json để quay về
 * nếp cũ (tự lưu, không hỏi); `downloadDir` để chỉ định thư mục cố định.
 */
const wiredDownloadSessions = new WeakSet();
function wireDownloadPolicy(ses, label) {
  if (wiredDownloadSessions.has(ses)) return;
  wiredDownloadSessions.add(ses);
  ses.on('will-download', (_event, item) => {
    if (!CONFIG.allowDownload) {
      const blocked = item.getFilename() || 'file';
      log('DownloadBlocked', blocked);
      item.cancel();
      // Noi ro DANG TAT O DAU — nguoi dung tu bat lai duoc, khong phai di hoi.
      notifyDownloadFailed(
        `Tính năng tải file đang tắt nên "${blocked}" không được tải về.`,
        'Bật lại: đặt "allowDownload": true trong userData/workspace.config.json rồi mở lại app.',
      );
      return;
    }
    const file = item.getFilename() || 'download';
    const dir = defaultDownloadDir();

    if (CONFIG.downloadMode === 'auto') {
      try {
        finishDownload(item, uniquePath(dir, file), label);
      } catch (err) {
        log('DownloadError', err && err.message);
        item.cancel();
        notifyDownloadFailed(
          `Không lưu được "${file}".`,
          `Thư mục tải về: ${dir}

Lý do: ${(err && err.message) || 'không rõ'}`,
        );
      }
      return;
    }

    // `will-download` la DONG BO: khi handler return ma chua goi setSavePath thi
    // Electron da chot xong duong dan cua no (Downloads) va bat hop thoai Save
    // mac dinh. `item.pause()` KHONG hoan quyet dinh do — setSavePath sau await
    // la vo hieu. Vi vay: chot ngay mot file tam trong userData/downloads-tmp,
    // hoi noi luu song song, roi CHUYEN file sang cho nguoi dung chon khi tai xong.
    const stagePath = stageDownloadPath(file);
    try {
      item.setSavePath(stagePath);
    } catch (err) {
      log('DownloadError', err && err.message);
      item.cancel();
      notifyDownloadFailed(
        `Không chuẩn bị được chỗ tải tạm cho "${file}".`,
        `Thư mục tạm: ${path.dirname(stagePath)}

Lý do: ${(err && err.message) || 'không rõ'}`,
      );
      return;
    }
    log('DownloadStaged', `${label || 'default'} · ${file}`);

    // Cho ca hai: nguoi dung chon cho luu, va file tai xong. Ai xong truoc cung duoc.
    const asked = dialog.showSaveDialog(saveDialogOptions(dir, file));
    const finished = new Promise((resolve) => item.once('done', (_e, state) => resolve(state)));

    // KHONG truyen cua so cha — cung ly do nhu browserExt:pickDir: hop thoai
    // modal gan vao cua so bi <webview> native (Zalo/Telegram/Links) giu input
    // che mat, ket phia sau va khong bam duoc gi. Ma tai file thi gan nhu LUC
    // NAO cung dang o trong mot webview. Dialog dung mot minh thi noi len tren.
    asked.then(async ({ canceled, filePath }) => {
      if (canceled || !filePath) {
        log('DownloadCanceled', file);
        item.cancel();
        // Da tai xong roi thi khong huy duoc nua — don file tam cho sach.
        await finished.catch(() => {});
        removeQuietly(stagePath);
        return;
      }
      writeLastDownloadDir(path.dirname(filePath));
      const state = await finished;
      if (state !== 'completed') {
        log('DownloadDone', `${file} · ${state}`);
        removeQuietly(stagePath);
        // Nguoi dung DA chon cho luu roi moi hong — im lang o day la te nhat:
        // ho se ra thu muc do tim mot file khong bao gio toi.
        notifyDownloadFailed(
          `Tải "${file}" không xong.`,
          state === 'interrupted'
            ? 'Kết nối bị ngắt giữa chừng. Thử tải lại.'
            : `Trạng thái: ${state}`,
        );
        return;
      }
      try {
        moveFile(stagePath, filePath);
        log('DownloadDone', `${path.basename(filePath)} · completed`);
        shell.showItemInFolder(filePath);
      } catch (err) {
        log('DownloadError', `${file} · ${err && err.message}`);
        // File tai XONG nhung khong chuyen sang cho nguoi dung chon duoc (o dia
        // day, khong co quyen ghi, file dang bi mo...). Bao ro — va giu file tam
        // lai, khong `removeQuietly`, de con cuu duoc.
        notifyDownloadFailed(
          `Đã tải xong "${file}" nhưng không lưu được vào chỗ bạn chọn.`,
          `Chỗ chọn: ${filePath}
Bản tạm còn ở: ${stagePath}

Lý do: ${(err && err.message) || 'không rõ'}`,
        );
      }
    }).catch(async (err) => {
      log('DownloadError', err && err.message);
      item.cancel();
      await finished.catch(() => {});
      removeQuietly(stagePath);
      notifyDownloadFailed(
        `Không tải được "${file}".`,
        `Lý do: ${(err && err.message) || 'không rõ'}`,
      );
    });
  });
}

/** File tam khi dang cho nguoi dung chon noi luu — userData/downloads-tmp. */
let stageSeq = 0;
function stageDownloadPath(file) {
  const dir = path.join(app.getPath('userData'), 'downloads-tmp');
  fs.mkdirSync(dir, { recursive: true });
  stageSeq += 1;
  return path.join(dir, `${process.pid}-${stageSeq}-${path.basename(file)}`);
}

function removeQuietly(target) {
  try {
    if (target && fs.existsSync(target)) fs.rmSync(target, { force: true });
  } catch {
    /* file tam — xoa khong duoc thi thoi */
  }
}

/** Don file tam sot lai tu lan chay truoc (app bi kill giua chung khi dang tai). */
function purgeDownloadStage() {
  try {
    fs.rmSync(path.join(app.getPath('userData'), 'downloads-tmp'), { recursive: true, force: true });
  } catch {
    /* khong don duoc thi thoi — file tam khong chan luong nao */
  }
}

/** rename() truoc; khac o dia thi copy roi xoa. */
function moveFile(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if (err && err.code !== 'EXDEV') throw err;
    fs.copyFileSync(from, to);
    fs.rmSync(from, { force: true });
  }
}

/** Options của hộp thoại Save — lọc theo đuôi file đang tải cho dễ nhìn. */
function saveDialogOptions(dir, file) {
  const ext = path.extname(file).replace(/^\./, '');
  const filters = ext
    ? [{ name: `${ext.toUpperCase()} file`, extensions: [ext] }, { name: 'Tất cả file', extensions: ['*'] }]
    : [{ name: 'Tất cả file', extensions: ['*'] }];
  return {
    title: 'Lưu file tải về',
    defaultPath: path.join(dir, file),
    buttonLabel: 'Lưu',
    filters,
    properties: ['createDirectory', 'showOverwriteConfirmation'],
  };
}

/** Gắn savePath + log/mở Explorer khi xong. */
function finishDownload(item, target, label) {
  item.setSavePath(target);
  log('DownloadStarted', `${label || 'default'} · ${target}`);
  item.once('done', (_e, state) => {
    log('DownloadDone', `${path.basename(target)} · ${state}`);
    if (state === 'completed') shell.showItemInFolder(target);
  });
}

/**
 * Phím tắt của KHUNG APP cần chạy kể cả khi con trỏ đang ở trong <webview>.
 * Trả về tên phím tắt, hoặc null nếu tổ hợp không phải của app.
 *
 * Nhận diện theo `input.code` (vị trí phím vật lý) đúng như host page làm, để
 * layout AZERTY/JIS vẫn bấm đúng ngón — riêng Tab thì `key` mới ổn định.
 */
function appShortcutOf(input) {
  if (!input.control || input.alt || input.meta) return null;
  if (!input.shift && input.code === 'Backquote') return 'quickTabs';
  if (!input.shift && input.key === 'Tab') return 'prevTab';
  if (input.shift && input.code === 'KeyU') return 'ultraView';
  return null;
}

/**
 * Phím tắt kiểu Chrome của TAB BROWSER bấm khi con trỏ ở trong trang web
 * (Ctrl+T/W/L/F/D/P, Ctrl+±/0, Alt+←/→, F5…). Phím trong guest không nổi lên
 * host nên bắt hộ ở đây rồi gửi 'browser:key' về renderer.
 *
 * BẢN SAO của lib/browserKeys.ts · browserKeyOf (renderer là TS, main là CJS
 * nên không dùng chung được) — sửa một bên phải sửa cả bên kia;
 * scripts/check-browser-keys.ts so hai bảng.
 */
function browserKeyOf(input) {
  const ctrl = !!(input.control || input.meta);
  const k = input.key || '';
  const c = input.code || '';
  if (!ctrl && !input.alt) {
    if (k === 'F5') return input.shift ? 'hardReload' : 'reload';
    if (k === 'F6') return 'focusOmni';
    if (k === 'F3') return input.shift ? 'findPrev' : 'findNext';
    return null;
  }
  if (input.alt && !ctrl) {
    if (input.shift) return null;
    if (k === 'ArrowLeft') return 'back';
    if (k === 'ArrowRight') return 'forward';
    if (c === 'KeyD') return 'focusOmni';
    return null;
  }
  if (input.alt) return null;
  if (input.shift) {
    switch (c) {
      case 'KeyT': return 'reopenTab';
      case 'KeyR': return 'hardReload';
      case 'KeyA': return 'tabSearch';
      case 'KeyB': return 'toggleMarks';
      case 'KeyG': return 'findPrev';
      default: break;
    }
    if (k === '+') return 'zoomIn';
    return null;
  }
  switch (c) {
    case 'KeyT': return 'newTab';
    case 'KeyW': return 'closeTab';
    case 'KeyL': return 'focusOmni';
    case 'KeyF': return 'find';
    case 'KeyG': return 'findNext';
    case 'KeyR': return 'reload';
    case 'KeyD': return 'bookmark';
    case 'KeyP': return 'print';
    case 'KeyH': return 'history';
    case 'PageDown': return 'nextTab';
    case 'PageUp': return 'prevTab';
    case 'F5': return 'hardReload';
    default: break;
  }
  if (/^Digit[1-8]$/.test(c)) return `tab${c.slice(5)}`;
  if (c === 'Digit9') return 'lastTab';
  if (k === '=' || k === '+' || c === 'NumpadAdd') return 'zoomIn';
  if (k === '-' || c === 'NumpadSubtract') return 'zoomOut';
  if (k === '0' || c === 'Numpad0') return 'zoomReset';
  return null;
}

/** Phím GIỮ CHẶT, như danh sách "reserved" của Chrome — chặn ở đây, trang
 *  không bao giờ thấy. Phím khác (Ctrl+F/P/D/H/L, Ctrl+±…) phải tới TRANG
 *  TRƯỚC: Google Docs, Monaco/VS Code web… tự dùng chúng. Trang bỏ qua thì
 *  LinkViewer bắt lại ở cuối chuỗi sự kiện. Bản sao của lib/browserKeys.ts ·
 *  RESERVED_KEYS. */
const BROWSER_RESERVED_KEYS = new Set([
  'newTab', 'closeTab', 'reopenTab', 'nextTab', 'prevTab',
  // Tải lại / thu phóng cũng phải chặn ở đây: app không đặt menu riêng nên menu
  // MẶC ĐỊNH của Electron còn sống với Ctrl+R, Ctrl+Shift+R, Ctrl+±, Ctrl+0 —
  // phím trang bỏ qua sẽ nổi lên cửa sổ và tải lại / phóng to CẢ KHUNG APP.
  'reload', 'hardReload', 'zoomIn', 'zoomOut', 'zoomReset',
]);

/**
 * Phím KHÔNG giữ chặt: để trang xử lý trước, trang bỏ qua thì mới làm việc
 * của trình duyệt. Listener cắm trong ISOLATED WORLD riêng (không phải world
 * của trang): nhiều site thay console.log bằng hàm rỗng — dùng console của
 * trang là mất hết phím. Thêm token ngẫu nhiên vào tiền tố để trang không giả
 * được dòng log (world của trang không đọc được mã của world này).
 */
const BK_WORLD = 1772;
const BK_MARK = `[dbx-key:${require('crypto').randomBytes(6).toString('hex')}] `;
const BK_SCRIPT = `(() => {
  if (window.__dbxKeysArmed) return;
  window.__dbxKeysArmed = true;
  window.addEventListener('keydown', (e) => {
    if (e.isComposing || e.repeat && !(e.ctrlKey || e.metaKey)) return;
    const fk = /^F[0-9]{1,2}$/.test(e.key);
    if (!(e.ctrlKey || e.metaKey || e.altKey || fk)) return;
    const info = JSON.stringify({ key: e.key, code: e.code, control: e.ctrlKey, shift: e.shiftKey, alt: e.altKey, meta: e.metaKey });
    // Đọc defaultPrevented SAU KHI mọi handler của trang đã chạy.
    setTimeout(() => { if (!e.defaultPrevented) console.log(${JSON.stringify(BK_MARK)} + info); }, 0);
  }, true);
})()`;

/** Hành động cần BÀN PHÍM ở host (gõ vào ô địa chỉ / hộp thoại) — phải rứt
 *  focus khỏi guest trước khi báo. */
const BROWSER_KEYS_NEED_HOST = new Set(['newTab']);

/** Harden + instrument each <webview> guest as it attaches to the window. */
function wireWebviewHardening(win) {
  const wc = win.webContents;

  // Enforce safe webPreferences on every guest BEFORE it is created.
  wc.on('will-attach-webview', (_event, prefs, params) => {
    // Renderer KHONG duoc tu chon preload cho guest — xoa sach roi main process
    // tu quyet dinh. Ngoai le duy nhat: POPUP CUA EXTENSION.
    //
    // Popup nap bang chinh URL chrome-extension:// nen no o dung origin cua
    // extension (chrome.storage/runtime la hang that). Nhung Electron khong
    // cap chrome.tabs/chrome.cookies cho guest, ma popup song bang hai thu do.
    // Preload nay va vao — duong dan do CHINH MAIN PROCESS dat, khong phai
    // chuoi tu renderer, nen khong co gi de loi dung.
    delete prefs.preload;
    const src = String(params.src || '');
    if (/^chrome-extension:\/\//i.test(src) && BROWSER_PARTITION.test(String(params.partition || ''))) {
      prefs.preload = path.join(__dirname, 'ext-popup-preload.cjs');
      log('ExtPopupPreload', src.slice(0, 90));
    }
    prefs.nodeIntegration = false;
    prefs.contextIsolation = true;
    prefs.sandbox = true;
    // Keep hidden workspaces (background tabs) running full-speed so new
    // messages / notifications arrive promptly even when not the active tab.
    prefs.backgroundThrottling = false;
    if (params.partition) configurePartition(params.partition);
    log('WebViewCreating', `${params.partition || 'default'} · ${params.src || ''}`);
  });

  wc.on('did-attach-webview', (_event, guest) => {
    const partition = partitionOf(guest);
    const isWorkspaceApp = WORKSPACE_PARTITION.test(partition);
    log('WebViewCreated', `${partition || 'default'} · ${guest.getURL()}`);

    // Track the guest's webContents by partition so `workspace:sendKey` can
    // reach it. A background webview cannot receive a trusted key from the
    // renderer's element-level sendInputEvent; the main process can focus this
    // webContents and inject the key regardless of which tab is showing.
    // NAP LAI EXTENSION moi lan mot guest browser gan vao.
    //
    // configurePartition chi chay MOT LAN cho moi partition (co cai gac
    // configuredPartitions o dau ham), nen neu chi dua vao no thi: dong het tab
    // roi mo lai tab cung profile → partition da cau hinh → khong nap gi ca, va
    // extension coi nhu bien mat. Dung trieu chung nguoi dung gap: "vao khong
    // co, an nap lai cung khong co, phai mo tab khac moi co".
    // loadEnabledExtensions da idempotent nen goi lai o day khong nap chong.
    if (BROWSER_PARTITION.test(partition)) {
      const ses = session.fromPartition(partition);
      browserSessions.add(ses);
      void loadEnabledExtensions(ses);
    }

    // POPUP EXTENSION KHONG BAO GIO TU DIEU HUONG.
    //
    // Popup la mot o nho treo duoi thanh cong cu — no phai day URL RA TAB
    // BROWSER, khong duoc tu bien thanh trinh duyet trong chinh no. Nguoi dung
    // gap dung canh do: bam Submit xong trang OMICALL hien ra BEN TRONG popup
    // 420px, con tab Browser van nam o trang login cu.
    //
    // Chan o TANG DIEU HUONG chu khong chi va chrome.tabs: popup co the di
    // bang <a href>, form submit, location.href hay meta refresh — va OTool
    // dung mot trong nhung duong do chu khong phai chrome.tabs (da kiem chung:
    // tabs.update khong he duoc goi). Chan o day thi moi duong deu quy ve mot
    // moi.
    // Nhan dien popup extension bang PARTITION + URL: luc did-attach-webview
    // guest.getURL() co the con rong (chua tai xong), nen kiem tra ca trong
    // handler thay vi chot mot lan o day.
    if (BROWSER_PARTITION.test(partition)) {
      guest.on('will-navigate', (e, url) => {
        // Chi ap cho POPUP EXTENSION, khong dung toi tab web binh thuong —
        // tab Browser phai duoc tu do dieu huong.
        let from = '';
        try { from = guest.getURL() || ''; } catch { from = ''; }
        if (!from.startsWith('chrome-extension://')) return;
        // Di trong chinh extension (doi trang popup, router noi bo) → cho phep.
        if (url.startsWith('chrome-extension://')) return;
        e.preventDefault();
        if (/^https?:\/\//i.test(url)) {
          const host = BrowserWindow.fromWebContents(guest.hostWebContents || guest)
            || BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
          if (host && !host.isDestroyed()) host.webContents.send('browserExt:navigate', url);
          log('ExtPopupNavOut', url.slice(0, 100));
        } else {
          log('ExtPopupNavBlocked', url.slice(0, 100));
        }
      });
    }

    if (partition) {
      guestByPartition.set(partition, guest);
      guest.on('destroyed', () => {
        if (guestByPartition.get(partition) === guest) guestByPartition.delete(partition);
      });
    }

    // Popups (target=_blank, window.open) → khong bao gio de mo mot cua so roi
    // trong app.
    //
    // TAB WORKSPACE: link trong tin nhan Zalo/Telegram di qua duong nay (Zalo
    // dung handler JS + window.open chu khong phai <a href> thuong — nen popup
    // bi chan la click "khong an gi"). Hoi nguoi dung mo o tab Links hay tab
    // Browser, roi renderer tu mo. CA HAI deu o TRONG app.
    //
    // TUYET DOI KHONG goi guest.loadURL(url) o day. Lan sua truoc lam vay va no
    // dieu huong CHINH cai webview dang chay Zalo sang trang link — Zalo bien
    // mat, mat khung chat, quay lai phai load lai tu dau. Guest phai duoc giu
    // NGUYEN VEN: van dang nhap, van o dung cuoc hoi thoai.
    //
    // Cung khong dung lai lop chan will-navigate/will-redirect (da go o dedeb7c):
    // no bat luon dieu huong cua chinh app — quet QR xong Zalo tu chuyen trang
    // va bi chan lai. Chan o dung tang window.open la du.
    //
    // Cac webview khac (tab Links, tab Browser, viewer Google) giu nguyen luat
    // cu: popup ra trinh duyet that cua may.
    //
    // TRA VE 'deny' LA CAI BAY: window.open() trong guest se tra ve null, va
    // Zalo KIEM TRA gia tri do — thay null la no ket luan popup bi chan roi
    // hien toast "Co loi xay ra khi mo popup moi, vui long kiem tra lai quyen
    // mo popup cua trang web". Link van mo dung, chi rieng bao loi la sai.
    //
    // Vi vay cho phep tao that mot cua so AN (khong bao gio hien) de guest nhan
    // duoc object khac null. Cua so nay bi chan tai trang (`stop()` o
    // did-create-window) nen URL that khong he duoc request lan hai — quan trong
    // voi link dung mot lan / link xac nhan qua email — nhung PHAI SONG mot luc,
    // xem POPUP_STUB_TTL_MS.
    guest.setWindowOpenHandler(({ url, disposition }) => {
      if (!/^https?:\/\//i.test(url)) {
        // mailto: / tel: / msteams: ... — Chrome giao cho HE DIEU HANH mo bang
        // app tuong ung. Truoc day 'deny' tran o day nuot im lang: bam vao mot
        // dia chi email trong trang thi KHONG CO GI xay ra, khong bao loi, dung
        // trieu chung "mo lien ket khong duoc".
        //
        // Chan lai dung hai thu that su nguy hiem: javascript: (chay code trong
        // ngu canh trang) va data: (duong quen de nhet HTML gia mao). Con lai
        // day sang OS — no la ben quyet dinh mo bang gi, giong het Chrome.
        if (!/^(javascript|data|blob|file):/i.test(url)) {
          shell.openExternal(url).catch(() => {});
          log('OpenExternalScheme', url.slice(0, 120));
        } else {
          log('OpenBlockedScheme', url.slice(0, 120));
        }
        return { action: 'deny' };
      }

      if (isWorkspaceApp) {
        // URL CUA CHINH APP (zalo.me → zalo.me): day la app tu dieu huong, dien
        // hinh la quet QR xong Zalo mo lai app cua no bang window.open. Phai cho
        // no chay NGAY TRONG webview nay — hoi "mo o dau" o day la be luon luong
        // dang nhap. Chi link THAT SU ra ngoai domain moi dem ra hoi.
        // guest.getURL() la URL DANG chay cua guest — dung o thoi diem popup nay
        // no chinh la trang Zalo hien tai, khong can bien tam nao (xem chu thich
        // cua partitionOf ve viec KHONG chot theo bien cua will-attach-webview).
        if (sameApp(hostOf(url), hostOf(guest.getURL()))) {
          setImmediate(() => {
            if (!guest.isDestroyed()) guest.loadURL(url).catch(() => {});
          });
          log('OpenInWorkspace', url);
        } else {
          askOpenTarget(url);
        }
      } else if (BROWSER_PARTITION.test(partition)) {
        // TAB BROWSER: day la trinh duyet trong app, nen target=_blank /
        // window.open phai ra TAB MOI NGAY TRONG TAB BROWSER — dung nhu trinh
        // duyet that. Truoc day day ra Chrome/Edge ngoai, roi khoi phien dang
        // nhap cua profile (cookie nam trong partition cua app, browser ngoai
        // khong co) — bam link la thanh trang login.
        //
        // Gui thang 'workspace:openInBrowserTab' (khong qua askOpenTarget) vi
        // o day khong con gi de hoi: nguoi dung dang O TRONG tab Browser.
        //
        // GUI KEM URL CUA TAB CHA (`opener`) — khong phai URL tran nhu truoc.
        // Tab moi o day la mot <webview> HOAN TOAN MOI: khong opener, khong
        // Referer, khong sessionStorage cua tab cha. Rat nhieu trang co phan
        // trang / bo loc giu trang thai o sessionStorage roi doc lai o trang
        // sau; mat no thi bam sang trang 2 ra ket qua rong hoac bi da ve trang
        // mac dinh. LinkViewer dung `opener` de dung lai hai thu lay lai duoc:
        // Referer va sessionStorage (xem prop `opener` cua LinkViewer).
        //
        // window.opener THAT thi KHONG the giu: cua so con do window.open sinh
        // ra co du opener + sessionStorage, nhung Electron 43 khong cho gan no
        // vao khung tab — `new WebContentsView({ webContents })` luon nem
        // "options.webContents is already attached to a window" (da do bang
        // harness, ca khi tab la <webview> lan khi tab la WebContentsView).
        // Duong duy nhat giu opener song la de no lam cua so OS rieng, tuc
        // khong con la tab nua.
        if (!win.isDestroyed()) {
          sendOpenInBrowserTab(win, guest, url);
        } else {
          shell.openExternal(url);
        }
      } else if (
        disposition === 'background-tab' &&
        (/^persist:links-/.test(partition) || partition === 'persist:ws-google-viewer')
      ) {
        // CTRL+CLICK / CHUỘT GIỮA trong tab Links hay viewer Google
        // (disposition 'background-tab'): người dùng chủ ý muốn TAB MỚI TRONG
        // APP, không phải trình duyệt ngoài — mở thành tab mới ở tab Links
        // (viewer Google không có dải tab nên cũng gửi sang Links). Click
        // target=_blank thường (foreground-tab/new-window) giữ luật cũ: ra
        // trình duyệt ngoài.
        if (!win.isDestroyed()) {
          win.webContents.send('workspace:openInLinksTab', url);
          log('OpenInLinksTab', url);
        } else {
          shell.openExternal(url);
        }
      } else {
        shell.openExternal(url);
        log('OpenExternal', url);
      }

      return {
        action: 'allow',
        overrideBrowserWindowOptions: { show: false, width: 1, height: 1 },
        outlivesOpener: false,
      };
    });

    // Cua so an sinh ra tu setWindowOpenHandler o tren: URL da duoc xu ly xong
    // nen chan tai trang, roi de no SONG mot luc truoc khi huy.
    //
    // KHONG DUOC HUY NGAY. Zalo khong chi kiem `w !== null` — no con kiem LAI
    // sau mot nhip, va phep kiem chuan cua web la:
    //     if (!w || w.closed || typeof w.closed === 'undefined') → "popup bi chan"
    // Huy ngay thi lan kiem sau thay `w.closed === true` va toast "Co loi xay ra
    // khi mo popup moi" van hien, du link da mo dung. Da do bang harness
    // Electron (webview + dung phep kiem tren):
    //     huy ngay      → sync OK, async BLOCKED (closed=true)   ← dung loi nay
    //     giu roi huy   → sync OK, async OK      (closed=false)
    // Giu cua so an (1x1, show:false, da stop nen trang trang) vai giay khong ton
    // gi, va het TTL la huy nen khong ro ri.
    guest.on('did-create-window', (child) => {
      try {
        child.webContents.on('will-navigate', (e) => e.preventDefault());
        child.webContents.stop();
      } catch {
        /* da dong roi */
      }
      setTimeout(() => {
        try {
          if (!child.isDestroyed()) child.destroy();
        } catch {
          /* Electron da tu don khi opener dieu huong (outlivesOpener: false) */
        }
      }, POPUP_STUB_TTL_MS);
    });

    // Surface the guest's own diagnostics (`[ws-unread]`, `[ws-diag]`, `[ws-size]`)
    // in THIS terminal so you don't have to open the webview's DevTools to see
    // them. Electron 43 emits console-message as a structured event
    // (event.message); older versions passed (event, level, message). Support
    // both so the forwarding can't silently go dark again.
    guest.on('console-message', (...args) => {
      const ev = args[0];
      // Nút "文 Dịch" cạnh vùng chọn (TF_SELECTION_SCRIPT) báo chữ cần dịch.
      const tr = [ev && ev.message, args[2], args[1]].find(
        (v) => typeof v === 'string' && v.startsWith(TF_MARK),
      );
      if (tr) {
        try { tfOpenWith(win, JSON.parse(tr.slice(TF_MARK.length))); } catch { /* dòng giả / hỏng */ }
        return;
      }
      // Phím tắt trang bỏ qua (BK_SCRIPT) → làm việc của trình duyệt.
      const bkm = [ev && ev.message, args[2], args[1]].find(
        (v) => typeof v === 'string' && v.startsWith(BK_MARK),
      );
      if (bkm) {
        let bk = null;
        try { bk = browserKeyOf(JSON.parse(bkm.slice(BK_MARK.length))); } catch { /* dòng hỏng */ }
        if (bk && !BROWSER_RESERVED_KEYS.has(bk) && BROWSER_PARTITION.test(partition) && !win.isDestroyed()) {
          win.webContents.send('browser:key', { key: bk, id: guest.id });
        }
        return;
      }
      const msg = [ev && ev.message, args[2], args[1]].find(
        (v) => typeof v === 'string' && v.startsWith('[ws-'),
      );
      if (msg) log('Guest', msg);
    });

    // Client Hints cho cac host cua Meta: va `navigator.userAgentData` cho khop
    // voi header Sec-CH-UA* da ghi de o configurePartition().
    //
    // Phai chay o `did-start-navigation` chu khong phai `dom-ready`: WhatsApp
    // doc userAgentData ngay trong script dau tien cua trang, den luc DOM xong
    // thi no da ket luan "khong phai Chrome" va ve man hinh chan roi. Chi dong
    // vao dung cac host trong CHROME_BRAND_HOSTS, trang khac khong bi anh huong.
    guest.on('did-start-navigation', (e) => {
      try {
        if (!e.isMainFrame) return;
        if (!CHROME_BRAND_HOSTS.test(new URL(e.url).hostname)) return;
        guest.executeJavaScript(CLIENT_HINTS_PATCH, false).catch(() => {});
      } catch {
        /* URL la ve — bo qua */
      }
    });

    // Keep wheel/touch scrolling INSIDE the guest: when its inner scroller hits
    // an edge (e.g. pulling old chat history), Chromium would bubble the rest of
    // the gesture out to the host page and drift the whole DevBox frame.
    guest.on('dom-ready', () => {
      guest.insertCSS('html,body{overscroll-behavior:none}').catch(() => {});
      // Nút "文 Dịch" khi bôi đen chữ — isolated world, trang không đụng tới được.
      guest.executeJavaScriptInIsolatedWorld(TF_WORLD, [{ code: TF_SELECTION_SCRIPT }]).catch(() => {});
      // Phím tắt kiểu Chrome mà trang bỏ qua — chỉ tab Browser (không popup extension).
      if (BROWSER_PARTITION.test(partition) && !(guest.getURL() || '').startsWith('chrome-extension://')) {
        guest.executeJavaScriptInIsolatedWorld(BK_WORLD, [{ code: BK_SCRIPT }]).catch(() => {});
      }
    });

    // DevTools cho guest — debug trang đang xem (Network/Console/Elements):
    //   · F12 (hoặc Ctrl+Shift+I) NGAY TRONG webview → DevTools của guest, DOCK
    //     đáy khung như Chrome khi host có pane (LinkViewer); fallback cửa sổ
    //     rời cho guest không có pane — xem requestEmbeddedDevTools.
    //     (phím trong guest không bubble ra host nên phải bắt ở before-input-event).
    //   · Chuột phải → menu Cut/Copy/Paste + "Inspect element" đúng vị trí click
    //     (webview mặc định không có context menu nào).
    //
    // Cùng lý do đó, PHÍM TẮT CỦA APP (Ctrl+` · Ctrl+Tab · Ctrl+Shift+U) cũng
    // chết khi con trỏ đang nằm trong webview: đang chat Zalo thì phím đi thẳng
    // vào trang Zalo, host page không bao giờ thấy keydown. Bắt hộ ở đây rồi
    // chuyển cho renderer — chỉ đúng ba tổ hợp này, phím khác vẫn để guest xử lý
    // nguyên vẹn.
    guest.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      if (input.key === 'F12' || (input.control && input.shift && (input.key === 'I' || input.key === 'i'))) {
        // (F12 bấm khi con trỏ Ở TRONG frontend DevTools được bắt riêng trên
        // webContents của view — xem 'devtools:open'; frontend không phải
        // webview nên không đi qua handler này.)
        if (closeDockedDevTools(guest)) return; // đang dock → F12 là đóng
        if (guest.isDevToolsOpened()) guest.closeDevTools(); // đang mở RỜI (fallback cũ)
        else requestEmbeddedDevTools(win, guest);
        return;
      }
      // Dịch nhanh: main tự bật bảng nổi (và lấy chữ đang bôi đen trong trang này).
      if (isTranslateKey(input)) { event.preventDefault(); if (!win.isDestroyed()) void tfToggle(win, guest); return; }
      // Phím GIỮ CHẶT kiểu Chrome của tab Browser (Ctrl+T/W/Shift+T/PageUp/
      // PageDown) — CHỈ guest của tab Browser (popup extension cũng chung
      // partition nhưng chạy chrome-extension://, để yên).
      if (BROWSER_PARTITION.test(partition)) {
        let onExt = false;
        try { onExt = (guest.getURL() || '').startsWith('chrome-extension://'); } catch { /* guest vừa chết */ }
        const bk = onExt ? null : browserKeyOf(input);
        // Giữ Ctrl+Shift+T không được mở lại cả loạt tab trong một cú.
        if (bk === 'reopenTab' && input.isAutoRepeat) { event.preventDefault(); return; }
        if (bk && BROWSER_RESERVED_KEYS.has(bk)) {
          event.preventDefault();
          if (win.isDestroyed()) return;
          if (BROWSER_KEYS_NEED_HOST.has(bk)) { win.focus(); win.webContents.focus(); }
          win.webContents.send('browser:key', { key: bk, id: guest.id });
          return;
        }
      }
      const shortcut = appShortcutOf(input);
      if (!shortcut) return;
      event.preventDefault(); // guest không nhận phím này nữa
      if (win.isDestroyed()) return;
      // Kéo focus về host TRƯỚC khi báo: overlay tiếp cận nhanh có ô tìm kiếm,
      // focus còn kẹt trong guest thì mở ra cũng không gõ được. Cùng cặp lệnh
      // với ipc 'workspace:focusHost' — chỉ win.webContents.focus() đôi khi
      // không rứt nổi focus khỏi frame của guest.
      win.focus();
      win.webContents.focus();
      win.webContents.send('desktop:shortcut', shortcut);
    });
    guest.on('context-menu', (_e, params) => {
      const isBrowser = BROWSER_PARTITION.test(partition);
      const nav = guest.navigationHistory;
      const sel = String(params.selectionText || '').replace(/\s+/g, ' ').trim();
      // Phần riêng của tab Browser, theo menu chuột phải của Chrome:
      //   · bấm vào chỗ trống của trang → Quay lại / Tiến tới / Tải lại;
      //   · bôi đen chữ → "Tìm Google cho «…»" mở tab mới;
      //   · bấm vào ảnh → mở ảnh trong tab mới / chép địa chỉ ảnh.
      // Mở tab đi chung đường sendOpenInBrowserTab với target=_blank.
      const browserItems = !isBrowser ? [] : [
        ...(!params.linkURL && !sel && !params.isEditable && params.mediaType !== 'image' ? [
          { label: 'Quay lại', accelerator: 'Alt+Left', enabled: !!nav && nav.canGoBack(), click: () => { try { nav.goBack(); } catch { /* guest vừa chết */ } } },
          { label: 'Tiến tới', accelerator: 'Alt+Right', enabled: !!nav && nav.canGoForward(), click: () => { try { nav.goForward(); } catch { /* guest vừa chết */ } } },
          { label: 'Tải lại', accelerator: 'Ctrl+R', click: () => { try { guest.reload(); } catch { /* guest vừa chết */ } } },
          { type: 'separator' },
        ] : []),
        ...(sel && !win.isDestroyed() ? [{
          label: `Tìm Google cho “${sel.length > 32 ? `${sel.slice(0, 32)}…` : sel}”`,
          click: () => sendOpenInBrowserTab(win, guest, `https://www.google.com/search?q=${encodeURIComponent(sel)}`),
        }, { type: 'separator' }] : []),
        ...(params.mediaType === 'image' && /^https?:\/\//i.test(params.srcURL || '') ? [{
          label: 'Mở hình ảnh trong tab mới',
          click: () => { if (!win.isDestroyed()) sendOpenInBrowserTab(win, guest, params.srcURL); },
        }, {
          label: 'Sao chép địa chỉ hình ảnh',
          click: () => { require('electron').clipboard.writeText(params.srcURL); },
        }, { type: 'separator' }] : []),
      ];
      const menu = Menu.buildFromTemplate([
        ...browserItems,
        // Bôi đen chữ (vd tin nhắn Zalo) → đổ vào bảng dịch nổi.
        ...tfMenuItems(win, params.selectionText),
        { label: 'Cắt', role: 'cut', enabled: params.editFlags.canCut },
        { label: 'Sao chép', role: 'copy', enabled: params.editFlags.canCopy },
        { label: 'Dán', role: 'paste', enabled: params.editFlags.canPaste },
        { type: 'separator' },
        // CHUỘT PHẢI TRÊN MỘT LIÊN KẾT — như trình duyệt thật.
        //
        // "Mở trong tab mới" chỉ có ở tab BROWSER: đó là nơi duy nhất có dải
        // tab để mở thêm vào. Tab Links / viewer Google không có dải tab riêng
        // nên bỏ mục này đi, khỏi hứa một chỗ mở không tồn tại (Ctrl+click ở
        // đó vẫn đi đường 'workspace:openInLinksTab' như cũ).
        //
        // Gửi thẳng 'workspace:openInBrowserTab' — cùng kênh mà
        // target=_blank/window.open đang dùng (xem setWindowOpenHandler), nên
        // renderer không phải học thêm đường nào: BrowserTabWorkspace mở tab
        // NỀN, giữ nguyên trang đang đọc, đúng thói quen "mở ngầm đọc sau".
        ...(params.linkURL && BROWSER_PARTITION.test(partition) ? [{
          label: '⊞ Mở liên kết trong tab mới',
          click: () => {
            if (win.isDestroyed()) { shell.openExternal(params.linkURL); return; }
            // Kem ngu canh tab cha nhu nhanh window.open o tren — chuot phai
            // "mo trong tab moi" cung phai giu duoc bo loc/phan trang.
            sendOpenInBrowserTab(win, guest, params.linkURL);
          },
        }] : []),
        ...(params.linkURL ? [{
          label: '↗ Mở liên kết bằng trình duyệt ngoài',
          click: () => { shell.openExternal(params.linkURL); },
        }, {
          label: 'Sao chép địa chỉ liên kết',
          click: () => { require('electron').clipboard.writeText(params.linkURL); },
        }, { type: 'separator' }] : []),
        {
          label: '🔍 Inspect element (DevTools)',
          click: () => {
            // DevTools đang mở (dock hay rời) → nhảy thẳng tới element; chưa mở
            // → nhờ host dock trong khung, toạ độ đi kèm để inspect sau khi attach.
            // isDevToolsOpened() mù với frontend ngoài — dock phải tra map riêng.
            if (dockedDevTools.has(guest.id) || guest.isDevToolsOpened()) {
              try { guest.inspectElement(params.x, params.y); } catch { /* guest vừa chết */ }
              return;
            }
            requestEmbeddedDevTools(win, guest, { x: params.x, y: params.y });
          },
        },
      ]);
      menu.popup();
    });

    guest.on('did-navigate', (_e, url) => log('Navigate', url));
    guest.on('render-process-gone', (_e, details) =>
      log('Crash', `${guest.getURL()} · ${details.reason}`),
    );
    guest.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
      if (isMainFrame && code !== -3 /* ABORTED */) log('NetworkError', `${code} ${desc} · ${url}`);
    });
    guest.on('destroyed', () => log('WebViewClosed', ''));
  });
}

// ── Next server lifecycle ─────────────────────────────────────────────────
// So the user only needs ONE command (`npm run desktop`): if nothing is
// serving the DevBox UI yet, start the Next server ourselves and shut it down
// when the app closes. If a server is already up (they ran `npm run dev`
// separately) we reuse it and start nothing.
//
// MẶC ĐỊNH CHẠY PRODUCTION (`next build` một lần + `next start`): dev server
// giữ toàn bộ cache biên dịch webpack/HMR trong RAM (~3GB đo thực tế trên máy
// này) trong khi server production chỉ tốn vài trăm MB — giao diện không khác
// gì, còn mở trang nhanh hơn vì không phải biên dịch lần đầu. Ai sửa code và
// cần hot reload thì chọn chế độ dev/turbo ở nút footer (lưu server-mode.json),
// đặt DESKTOP_DEV=1 (npm run desktop:dev), hoặc tự chạy `npm run dev` trước
// rồi mở app (probe :3000 sẽ dùng lại server đó).
let devServer = null;

/** Cổng của APP_URL — cần để hỏi "cổng có trống không", việc mà probe HTTP không trả lời được. */
function appPort() {
  try {
    const u = new URL(APP_URL);
    return Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  } catch {
    return 3000;
  }
}

/**
 * Cổng này có THẬT SỰ trống không.
 *
 * Khác hẳn probe(): probe hỏi "có ai trả lời HTTP không", còn đây hỏi "có ai
 * đang giữ cổng không". Hai câu trả lời có thể ngược nhau, và đúng cái kẽ đó
 * là chỗ app chết: một server cũ treo vẫn GIỮ cổng nhưng KHÔNG trả lời — probe
 * bảo "trống, cứ dựng đi", rồi `next start` chết vì EADDRINUSE.
 */
function portFree(port) {
  // Phải thử CẢ IPv4 lẫn IPv6: Next nghe trên `::`, và trên Windows bind 0.0.0.0
  // vẫn thành công dù [::]:3000 đang bị giữ → tưởng trống, dựng server thứ hai;
  // `next dev` thấy 3000 bận thì lặng lẽ chạy 3001 và HAI server cùng ghi một
  // thư mục build, xoá file của nhau (ENOENT .next-dev/server/app/page.js).
  const tryHost = (host) => new Promise((resolve) => {
    const srv = nodeNet.createServer();
    srv.once('error', (err) => resolve(host === '::' && !!err && (err.code === 'EAFNOSUPPORT' || err.code === 'EADDRNOTAVAIL')));
    srv.once('listening', () => srv.close(() => resolve(true)));
    try {
      srv.listen({ port, host, ipv6Only: host === '::' });
    } catch {
      resolve(false);
    }
  });
  return tryHost('0.0.0.0').then((v4) => (v4 ? tryHost('::') : false));
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** Resolve true if something answers an HTTP GET on url within 1s. */
function probe(url) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      res.destroy();
      resolve(true);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(1000, () => {
      req.destroy();
      resolve(false);
    });
  });
}

/**
 * Chỗ ghi PID của `next dev` do CHÍNH DevBox khởi động.
 *
 * Cần vì server có thể sống lâu hơn app (khi thoát mà còn phiên terminal). Lần
 * mở sau, ensureDevServer() thấy :3000 đã có người trả lời nên không spawn nữa
 * — nếu không nhớ PID ở đâu đó thì tiến trình ấy thành mồ côi VĨNH VIỄN: mọi
 * lần thoát sau đều `devServer == null` và không ai dọn nó.
 *
 * Ghi ra file thay vì giữ trong bộ nhớ vì cái cần sống sót ở đây chính là việc
 * app đã tắt. File nằm cùng chỗ dữ liệu máy-này (data/), gitignored.
 */
// Hàm chứ không phải hằng: app.getPath() chỉ dùng được sau khi app ready, mà
// module này chạy trước đó.
const devServerPidFile = () => path.join(app.getPath('userData'), 'devserver.pid');

function rememberDevServerPid(pid) {
  try {
    const f = devServerPidFile();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, String(pid), 'utf8');
  } catch (err) {
    log('DevServerPidWriteError', err && err.message);
  }
}

/**
 * PID đã ghi lần trước, nếu tiến trình đó CÒN SỐNG **và đúng là server của ta**.
 *
 * `process.kill(pid, 0)` chỉ trả lời "có tiến trình nào mang PID này không" —
 * sau một lần khởi động lại máy, PID được cấp lại cho tiến trình khác là
 * chuyện thường. Nhận nhầm rồi taskkill /T thì ta giết oan tiến trình của
 * người khác. Nên PID chỉ được nhận nuôi khi file pid còn MỚI HƠN lần boot gần
 * nhất: cùng một phiên chạy của máy thì PID chưa thể bị tái sử dụng cho thứ
 * khác sau khi ta ghi nó.
 */
function adoptedDevServerPid() {
  let pid;
  let writtenAt;
  try {
    const f = devServerPidFile();
    pid = Number(fs.readFileSync(f, 'utf8').trim());
    writtenAt = fs.statSync(f).mtimeMs;
  } catch {
    return 0;
  }
  if (!Number.isInteger(pid) || pid <= 0) return 0;

  // Máy đã khởi động lại kể từ lúc ghi file → PID trong đó vô nghĩa.
  const bootedAt = Date.now() - os.uptime() * 1000;
  if (writtenAt < bootedAt) {
    log('DevServerPidStale', 'file pid có từ trước lần khởi động máy gần nhất — bỏ qua');
    forgetDevServerPid();
    return 0;
  }

  try {
    process.kill(pid, 0); // tín hiệu 0 = chỉ hỏi "còn sống không"
    return pid;
  } catch {
    forgetDevServerPid();
    return 0;
  }
}

function forgetDevServerPid() {
  try {
    fs.unlinkSync(devServerPidFile());
  } catch { /* chưa có file — kệ */ }
  try {
    fs.unlinkSync(devServerModeFile());
  } catch { /* chưa có file — kệ */ }
}

// ── Chế độ server: prod / dev / turbo ──────────────────────────────────────
//
// Chọn trong app (nút ở footer) và LƯU RA ĐĨA, vì shortcut desktop chạy thẳng
// electron.exe — không qua npm script nên không có DESKTOP_DEV/DESKTOP_TURBO.
//   prod  = next build (khi code đổi) + next start — nhẹ RAM, mở nhanh
//   dev   = next dev (webpack) — hot reload
//   turbo = next dev --turbopack — hot reload, biên dịch nhanh hơn nhiều
// Biến môi trường vẫn THẮNG file (ai chạy `npm run desktop:dev` là muốn dev
// ngay lúc đó) — UI báo rõ khi đang bị biến môi trường ép.
const SERVER_MODES = ['prod', 'dev', 'turbo'];
const serverModeFile = () => path.join(app.getPath('userData'), 'server-mode.json');
/** Chế độ của server ĐANG chạy do DevBox dựng — sống qua lần app thoát để
 *  lần sau nhận lại server cũ (còn phiên terminal) vẫn biết nó chạy gì. */
const devServerModeFile = () => path.join(app.getPath('userData'), 'devserver.mode');

function savedServerMode() {
  try {
    const m = String(JSON.parse(fs.readFileSync(serverModeFile(), 'utf8')).mode || '');
    return SERVER_MODES.includes(m) ? m : '';
  } catch {
    return '';
  }
}

function envServerMode() {
  if (/^(1|true)$/i.test(process.env.DESKTOP_TURBO || '')) return 'turbo';
  if (/^(1|true)$/i.test(process.env.DESKTOP_DEV || '')) return 'dev';
  return '';
}

/** Chế độ lần dựng server tới sẽ dùng. */
function wantedServerMode() {
  return envServerMode() || savedServerMode() || 'prod';
}

/** Chế độ server đang phục vụ app: prod/dev/turbo, 'external' (server không do
 *  DevBox dựng), hoặc '' khi chưa biết. */
let runningServerMode = '';
/** next build lần này thất bại (epoch ms) → đang chạy dev THAY prod. Footer báo đỏ, không để lặng lẽ chậm. */
let buildFailedAt = 0;

function readDevServerMode() {
  try {
    const m = fs.readFileSync(devServerModeFile(), 'utf8').trim();
    return SERVER_MODES.includes(m) ? m : '';
  } catch {
    return '';
  }
}

/** PID của server mà lần chạy TRƯỚC để lại và lần này dùng lại. */
let adoptedPid = 0;

/**
 * Dọn XÁC server DevBox để lại: cái còn giữ cổng nhưng đã thôi trả lời.
 *
 * Ca có thật, và là ca app không mở được: `next start` của lần chạy trước còn
 * sống, socket vẫn LISTENING, nhưng tiến trình đã treo nên mọi request đều
 * timeout. probe() thấy không ai trả lời → tưởng cổng trống → dựng server mới →
 * EADDRINUSE → app mở ra mà không có backend, và lần nào bật cũng vậy.
 *
 * CHỈ giết tiến trình DevBox tự khởi động (pid nằm trong devserver.pid, đã
 * kiểm còn sống và ghi sau lần boot gần nhất). Server `npm run dev` người dùng
 * tự chạy trong terminal thì KHÔNG đụng tới — nó chỉ đang biên dịch lâu, giết
 * đi là phá đúng thứ người ta đang chờ.
 */
/**
 * PID của server `next` DevBox tự dựng đang giữ `port` — tra từ chính cổng, không
 * cần devserver.pid. File pid có thể mất trong khi server vẫn sống (vd. một lần
 * spawn hụt vì EADDRINUSE ghi đè rồi xoá file khi thoát): khi đó server thành mồ
 * côi, app không nhận lại cũng không dọn được, cứ dùng tiếp một server hỏng.
 *
 * "Của DevBox" = chạy bằng CHÍNH electron.exe này (spawnNextServer dùng
 * process.execPath) với next của CHÍNH thư mục app. `npm run dev` người dùng tự
 * chạy đi bằng node.exe nên không bao giờ khớp — vẫn giữ nguyên luật không đụng
 * tới server của người khác. Trả về pid tiến trình `next dev|start` (cha của
 * start-server.js) để taskkill /T dọn cả cây. 0 = không có / không phải của ta.
 */
async function findOwnServerPidOnPort(port) {
  const norm = (s) => String(s || '').replace(/\//g, '\\').toLowerCase();
  const exe = norm(process.execPath);
  const nextDir = norm(path.join(app.getAppPath(), 'node_modules', 'next', 'dist'));
  const isOurs = (p) => p && norm(p.exe) === exe && norm(p.cmd).includes(nextDir);
  const isCli = (p) => norm(p.cmd).includes(`${nextDir}\\bin\\next`);
  let procs = [];
  try {
    if (process.platform === 'win32') {
      const ps =
        `$ErrorActionPreference='SilentlyContinue';` +
        `$o=(Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen | Select-Object -First 1).OwningProcess;` +
        `if($o){$p=Get-CimInstance Win32_Process -Filter "ProcessId=$o";` +
        `$q=Get-CimInstance Win32_Process -Filter "ProcessId=$($p.ParentProcessId)";` +
        `@($p,$q)|Where-Object{$_}|ForEach-Object{[pscustomobject]@{pid=$_.ProcessId;exe=$_.ExecutablePath;cmd=$_.CommandLine}}|ConvertTo-Json -Compress}`;
      const out = await execFileText('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], 10000);
      const parsed = out.trim() ? JSON.parse(out) : [];
      procs = Array.isArray(parsed) ? parsed : [parsed];
    } else {
      const pid = Number((await execFileText('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], 5000)).split('\n')[0]);
      if (!pid) return 0;
      for (const id of [pid, Number((await execFileText('ps', ['-o', 'ppid=', '-p', String(pid)], 5000)).trim())]) {
        if (!id) continue;
        const cmd = (await execFileText('ps', ['-o', 'command=', '-p', String(id)], 5000)).trim();
        procs.push({ pid: id, exe: cmd.split(' ')[0], cmd: cmd.replace(/\//g, '\\') });
      }
    }
  } catch (err) {
    log('DevServerLookupError', err && err.message);
    return 0;
  }
  const [owner, parent] = procs;
  if (!isOurs(owner)) return 0;
  return isOurs(parent) && isCli(parent) ? Number(parent.pid) : Number(owner.pid);
}

function execFileText(file, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });
}

async function reclaimStaleServer() {
  let pid = adoptedDevServerPid();
  if (!pid) {
    pid = await findOwnServerPidOnPort(appPort());
    if (pid) log('DevServerOrphan', `mất devserver.pid nhưng cổng ${appPort()} do server DevBox (pid ${pid}) giữ → nhận lại để dọn`);
  }
  if (!pid) return false;
  log('DevServerStale', `cổng ${appPort()} không trả lời nhưng server lần trước (pid ${pid}) vẫn sống → dọn để lấy lại cổng`);
  killDevServerTree(pid, null);
  // taskkill / SIGTERM là bất đồng bộ: cổng chỉ trống sau khi tiến trình chết
  // hẳn. Chờ tới 10s rồi mới chịu thua — dựng server mới lúc cổng chưa trống
  // là quay lại đúng EADDRINUSE vừa gỡ.
  for (let i = 0; i < 40; i++) {
    if (await portFree(appPort())) return true;
    await delay(250);
  }
  log('DevServerStaleStuck', `pid ${pid} không chết hẳn, cổng ${appPort()} vẫn bị giữ`);
  return false;
}

// ── Log của Next server: ghi ra FILE, không qua ống ────────────────────────
//
// Trước đây stdout/stderr của server là hai `pipe` do Electron đọc. Server lại
// được cố ý để sống lâu hơn app (còn phiên terminal thì không giết — xem
// stopDevServer), nên có lúc nó chạy mà KHÔNG còn ai đọc ống. Ống đầy (~64KB
// trên Windows) là lần ghi log tiếp theo của server block vĩnh viễn: tiến
// trình đứng hình, cổng vẫn giữ, HTTP câm — đúng cái xác mà reclaimStaleServer
// phải đi dọn.
//
// Ghi thẳng ra file thì server không bao giờ phụ thuộc vào việc có ai đọc hay
// không. App còn sống thì tail file này vào Console trong app; app chết thì
// server cứ ghi tiếp, và lần sau mở lên vẫn đọc lại được nó đã nói gì.

const devServerLogFile = () => path.join(app.getPath('userData'), 'devserver.log');

let tailTimer = null;
let tailPos = 0;
let tailAcc = '';

/** Đọc phần mới của devserver.log rồi đẩy vào Console trong app, theo dòng. */
function readServerLogChunk() {
  let fd;
  try {
    const size = fs.statSync(devServerLogFile()).size;
    // File nhỏ đi = server mới spawn đã ghi đè → đọc lại từ đầu.
    if (size < tailPos) { tailPos = 0; tailAcc = ''; }
    if (size === tailPos) return;
    const len = size - tailPos;
    const buf = Buffer.alloc(len);
    fd = fs.openSync(devServerLogFile(), 'r');
    const read = fs.readSync(fd, buf, 0, len, tailPos);
    tailPos += read;
    tailAcc += buf.subarray(0, read).toString('utf8');
    let nl;
    while ((nl = tailAcc.indexOf('\n')) !== -1) {
      const line = tailAcc.slice(0, nl).replace(/\r$/, '');
      tailAcc = tailAcc.slice(nl + 1);
      if (line.trim()) pushLog('next', line);
    }
  } catch {
    /* chưa có file, hoặc đang bị ghi dở — vòng sau đọc lại */
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* kệ */ } }
  }
}

/** Bắt đầu theo dõi log server. `fromStart` = đọc cả phần server cũ đã ghi. */
function startServerLogTail(fromStart) {
  stopServerLogTail();
  if (fromStart) { tailPos = 0; tailAcc = ''; }
  readServerLogChunk();
  tailTimer = setInterval(readServerLogChunk, 500);
  if (tailTimer.unref) tailTimer.unref();
}

function stopServerLogTail() {
  if (tailTimer) { clearInterval(tailTimer); tailTimer = null; }
}

/** Đổ một stream (stdout/stderr của tiến trình con) vào Console trong app, theo dòng. */
function forwardStream(stream, source) {
  if (!stream) return;
  let acc = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    acc += chunk;
    let nl;
    while ((nl = acc.indexOf('\n')) !== -1) {
      const line = acc.slice(0, nl).replace(/\r$/, '');
      acc = acc.slice(nl + 1);
      if (line.trim()) pushLog(source, line);
    }
  });
  stream.on('end', () => {
    if (acc.trim()) pushLog(source, acc.trimEnd());
    acc = '';
  });
}

// ── Production build ───────────────────────────────────────────────────────
//
// `next start` chỉ phục vụ được code ĐÃ build, nên trước khi start phải trả
// lời được "build trong .next có phải code hiện tại không?". "Code hiện tại"
// là CODE LOCAL TRÊN ĐĨA — không phải git HEAD: người dùng sửa dở chưa commit
// thì app vẫn phải chạy đúng bản đang sửa. (Phiên bản đầu so HEAD với
// build-info.json — bẫy kinh điển: sửa code mà app không đổi vì HEAD không
// đổi.) Git chỉ còn một vai: badge nút "Cập nhật" báo có bản mới, người dùng
// tự chọn kéo về; kéo xong file local đổi → fingerprint lệch → tự build lại.
//
// Cách trả lời: fingerprint = sha1 của (đường dẫn + size + mtime) mọi file
// nguồn mà `next build` ăn vào, ghi lại lúc build thành công (build-info.json
// cạnh devserver.pid), lần khởi động sau tính lại rồi so. Lệch là build lại.

const buildInfoFile = () => path.join(app.getPath('userData'), 'build-info.json');

// Nguồn vào của `next build`. KHÔNG gồm electron/ (vỏ desktop, không qua next
// build) và public/monaco (bản copy từ node_modules — scripts/copy-monaco.cjs
// tự lo, postinstall đã chạy nó nên đổi version monaco vẫn lộ ra qua mtime).
const BUILD_SRC_DIRS = ['app', 'components', 'lib', 'public'];
const BUILD_SRC_FILES = [
  'package.json', 'package-lock.json', 'next.config.js', 'tsconfig.json',
  '.env', '.env.local', '.env.production',
];
const BUILD_SRC_SKIP = new Set(['public/monaco']);

/** Fingerprint code local: `<sha1>·<số file>`. `·0` nghĩa là không đọc được nguồn. */
function buildFingerprint(appPath) {
  const hash = require('crypto').createHash('sha1');
  let files = 0;
  const addFile = (abs, rel) => {
    try {
      const st = fs.statSync(abs);
      hash.update(`${rel}|${st.size}|${Math.round(st.mtimeMs)}\n`);
      files++;
    } catch { /* file khai trong danh sách nhưng không có (.env tuỳ máy) — bỏ qua */ }
  };
  const walk = (dir, rel) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (!BUILD_SRC_SKIP.has(r)) walk(path.join(dir, e.name), r);
      } else if (e.isFile()) {
        addFile(path.join(dir, e.name), r);
      }
    }
  };
  for (const d of BUILD_SRC_DIRS) walk(path.join(appPath, d), d);
  for (const f of BUILD_SRC_FILES) addFile(path.join(appPath, f), f);
  return `${hash.digest('hex')}·${files}`;
}

/** Commit HEAD hiện tại của repo app — đọc thẳng .git, không spawn git. '' nếu không đọc được. */
function gitHead(appPath) {
  try {
    const gitDir = path.join(appPath, '.git');
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    const m = /^ref: (.+)$/.exec(head);
    if (!m) return head; // detached HEAD — chính nó đã là hash
    const refFile = path.join(gitDir, ...m[1].split('/'));
    if (fs.existsSync(refFile)) return fs.readFileSync(refFile, 'utf8').trim();
    // Ref đã bị pack (git gc) → tra trong packed-refs.
    const packed = fs.readFileSync(path.join(gitDir, 'packed-refs'), 'utf8');
    for (const raw of packed.split('\n')) {
      const line = raw.trim();
      if (line.endsWith(' ' + m[1])) return line.split(/\s+/)[0];
    }
  } catch {
    /* không phải repo / thiếu quyền — coi như không biết */
  }
  return '';
}

function savedBuildFingerprint() {
  try {
    return String(JSON.parse(fs.readFileSync(buildInfoFile(), 'utf8')).fingerprint || '');
  } catch {
    return '';
  }
}

function rememberBuild(fingerprint, head) {
  try {
    fs.mkdirSync(path.dirname(buildInfoFile()), { recursive: true });
    // head chỉ để người debug liếc build-info.json biết build từ commit nào —
    // quyết định build lại hay không dựa hoàn toàn vào fingerprint.
    fs.writeFileSync(buildInfoFile(), JSON.stringify({ fingerprint, head, at: Date.now() }), 'utf8');
  } catch (err) {
    log('BuildInfoWriteError', err && err.message);
  }
}

/**
 * Chạy một script Node bằng Node đóng gói trong Electron (không phụ thuộc
 * node/npm trên PATH), output đổ vào Console trong app. Trả về exit code
 * (khác 0 khi lỗi hoặc quá timeoutMs).
 */
function runNode(appPath, args, timeoutMs, source) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: appPath,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    forwardStream(child.stdout, source);
    forwardStream(child.stderr, source);
    const timer = setTimeout(() => {
      log('BuildTimeout', `${args[args.length - 1]} quá ${Math.round(timeoutMs / 60000)} phút — dừng`);
      try {
        // next build còn spawn worker con — giết cả cây, như killDevServerTree.
        if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']);
        else child.kill('SIGKILL');
      } catch {
        /* đã chết rồi */
      }
    }, timeoutMs);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code == null ? 1 : code);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      log('BuildSpawnError', err && err.message);
      resolve(1);
    });
  });
}

/** Đảm bảo .next chứa build production của ĐÚNG code local hiện tại. true = dùng được. */
async function ensureProdBuild(appPath, nextBin) {
  // BUILD_ID chỉ tồn tại sau `next build` — .next của `next dev` không có nó.
  const hasBuild = fs.existsSync(path.join(appPath, '.next', 'BUILD_ID'));
  // Fingerprint tính TRƯỚC khi build: nếu người dùng sửa code trong lúc build
  // chạy thì lần khởi động sau vẫn thấy lệch và build lại — không nuốt mất sửa.
  const fp = buildFingerprint(appPath);
  if (hasBuild && fp.endsWith('·0')) return true; // không đọc được nguồn → đành tin build sẵn có
  if (hasBuild && savedBuildFingerprint() === fp) return true;

  log(
    'BuildStarting',
    `next build (${hasBuild ? 'file nguồn local đã đổi so với lần build trước' : 'chưa có build production'}) — có thể mất vài phút`,
  );
  // Hook `prebuild` của npm không chạy khi spawn thẳng next bin → tự gọi
  // copy-monaco (idempotent, chỉ copy khi thiếu/đổi version).
  await runNode(appPath, [path.join(appPath, 'scripts', 'copy-monaco.cjs')], 2 * 60_000, 'build');
  const code = await runNode(appPath, [nextBin, 'build'], 15 * 60_000, 'build');
  if (code === 0) {
    rememberBuild(fp, gitHead(appPath));
    log('BuildDone', 'build production sẵn sàng');
    return true;
  }
  log('BuildFailed', `next build thoát mã ${code}`);
  buildFailedAt = Date.now();
  return false;
}

async function ensureServer() {
  // Pointed at an external server (prod/staging URL) → never auto-start.
  if (process.env.DESKTOP_URL) {
    runningServerMode = 'external';
    log('DevServerSkip', `DESKTOP_URL set → dùng server ngoài (${APP_URL})`);
    return;
  }
  if (await probe(APP_URL)) {
    // Có thể là server của lần chạy trước mà ta cố ý để lại (còn phiên
    // terminal). Nhận lại quyền dọn dẹp nó, nếu không nó mồ côi mãi mãi.
    adoptedPid = adoptedDevServerPid();
    if (!adoptedPid) {
      // Mất devserver.pid nhưng đúng là server DevBox để lại → nhận lại và ghi pid,
      // nếu không "Nạp lại sạch"/khởi động lại không bao giờ dọn được nó.
      adoptedPid = await findOwnServerPidOnPort(appPort());
      if (adoptedPid) rememberDevServerPid(adoptedPid);
    }
    // Server cũ giữ nguyên chế độ của nó — không giết để đổi chế độ, vì nó bị
    // để lại chính là để giữ phiên terminal. UI báo lệch, chọn "khởi động lại".
    runningServerMode = adoptedPid ? readDevServerMode() : 'external';
    log(
      'DevServerFound',
      adoptedPid
        ? `${APP_URL} là server DevBox để lại lần trước (pid ${adoptedPid}) — dùng lại, vẫn giữ quyền dọn`
        : `${APP_URL} đã chạy sẵn — dùng lại, không tự khởi động`,
    );
    // Server cũ vẫn ghi vào devserver.log — nối Console trong app vào đó.
    if (adoptedPid) startServerLogTail(false);
    return;
  }

  // Không ai TRẢ LỜI, nhưng chưa chắc cổng đã TRỐNG. Phải hỏi riêng câu đó
  // trước khi spawn: nếu cứ dựng bừa thì `next start` chết vì EADDRINUSE và
  // app mở ra không có backend — mà lỗi ấy chỉ nằm trong log, người dùng chỉ
  // thấy màn hình chờ mãi không xong.
  if (!(await portFree(appPort()))) {
    if (!(await reclaimStaleServer())) {
      log(
        'PortBusy',
        `cổng ${appPort()} đang bị một tiến trình KHÔNG phải của DevBox giữ (hoặc server cũ không chịu chết) và nó không trả lời HTTP. ` +
          'DevBox chỉ tự dọn server do chính nó khởi động — hãy tắt tiến trình đang giữ cổng rồi mở lại app.',
      );
      return;
    }
  }

  const appPath = app.getAppPath();
  // Next's JS CLI entry — run it with Electron's bundled Node (no next.cmd /
  // PATH / path-with-spaces pitfalls).
  const nextBin = path.join(appPath, 'node_modules', 'next', 'dist', 'bin', 'next');
  if (!fs.existsSync(nextBin)) {
    log('DevServerMissing', `không thấy ${nextBin} — chạy \`npm install\` trước`);
    return;
  }

  // Chế độ chọn trong app (server-mode.json), DESKTOP_DEV/DESKTOP_TURBO thắng
  // nếu có. Mặc định production.
  const wanted = wantedServerMode();
  log('ServerMode', `${wanted}${envServerMode() ? ' (ép bởi biến môi trường)' : ''}`);
  if (wanted === 'prod') {
    if (await ensureProdBuild(appPath, nextBin)) {
      spawnNextServer(appPath, nextBin, 'start');
      return;
    }
    // Build hỏng (code đang dở, lỗi type…) thì thà chạy dev còn hơn không có
    // app — và log rõ để biết vì sao RAM cao trở lại.
    log('BuildFallback', 'build thất bại → tạm chạy next dev để app vẫn dùng được');
  }
  spawnNextServer(appPath, nextBin, 'dev', wanted === 'turbo');
}

/** Spawn `next dev` hoặc `next start` với cùng một bộ luật vòng đời/pid/log. */
function spawnNextServer(appPath, nextBin, mode, turbo = false) {
  log(
    'ServerStarting',
    mode === 'dev'
      ? 'next dev — lần đầu biên dịch có thể mất ~10-30s'
      : 'next start — production, nhẹ RAM hơn hẳn dev',
  );
  // stdout/stderr ra FILE chứ không ra ống: server sống lâu hơn app là chuyện
  // bình thường ở đây, mà ống không có ai đọc thì server treo cứng (xem khối
  // ghi chú ở devServerLogFile). 'w' = mỗi lần dựng server là một log mới, khỏi
  // phình vô hạn.
  let outFd = 'ignore';
  try {
    fs.mkdirSync(path.dirname(devServerLogFile()), { recursive: true });
    outFd = fs.openSync(devServerLogFile(), 'w');
  } catch (err) {
    log('DevServerLogOpenError', err && err.message);
  }
  // turbo → `next dev --turbopack`: chỉ biên dịch module thật sự được
  // request, nên khởi động nguội nhanh hơn webpack nhiều lần (webpack dev
  // từng mất ~17s cho trang / và tới ~40s cho mỗi API route lần đầu).
  // Chỉ áp dụng cho dev — `next build`/`next start` vẫn đi đường webpack.
  turbo = turbo && mode === 'dev';
  if (turbo) log('ServerTurbopack', 'next dev chạy bằng Turbopack');
  // `-p` tường minh: cổng bận thì Next CHẾT (EADDRINUSE) thay vì tự nhảy sang
  // 3001 — app chỉ nói chuyện với APP_URL, server ở 3001 chỉ là một bản thứ hai
  // âm thầm giẫm lên thư mục build của bản đang chạy.
  const args = [nextBin, mode, '-p', String(appPort())];
  if (turbo) args.push('--turbopack');
  devServer = spawn(process.execPath, args, {
    cwd: appPath,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', outFd, outFd], // → devserver.log, tail vào Console trong app
    // detached ở CẢ HAI nền tảng — không chỉ để có process group riêng trên
    // POSIX, mà còn để server SỐNG SÓT khi app thoát trong lúc còn phiên
    // terminal (xem stopDevServer). Trên Windows, con không detached nằm cùng
    // job object với Electron nên bị giết theo cha; detached thì thoát ra.
    // windowsHide: đừng để nháy lên một cửa sổ console đen khi khởi động.
    detached: true,
    windowsHide: true,
  });
  // Con đã giữ bản sao fd của nó rồi — cha đóng bản của mình, nếu không file
  // vẫn bị Electron neo và không giải phóng được khi app thoát.
  if (typeof outFd === 'number') { try { fs.closeSync(outFd); } catch { /* kệ */ } }
  startServerLogTail(true);
  rememberDevServerPid(devServer.pid);
  runningServerMode = mode === 'start' ? 'prod' : turbo ? 'turbo' : 'dev';
  try { fs.writeFileSync(devServerModeFile(), runningServerMode, 'utf8'); } catch { /* chỉ để hiển thị */ }
  const child = devServer;
  devServer.on('exit', (code) => {
    log('DevServerExited', String(code));
    // Chỉ xoá file pid nếu nó còn trỏ tới CHÍNH tiến trình này — không xoá nhầm
    // pid của server khác đã được ghi sau (server mồ côi: xem findOwnServerPidOnPort).
    let filePid = 0;
    try { filePid = Number(fs.readFileSync(devServerPidFile(), 'utf8').trim()); } catch { /* không có file */ }
    if (!filePid || filePid === child.pid) forgetDevServerPid();
    if (devServer === child) devServer = null;
  });
  devServer.on('error', (err) => log('DevServerError', err && err.message));
}

// ── Terminal còn sống thì ĐỪNG tắt Next server ────────────────────────────
//
// Phiên terminal là con của tiến trình `next dev`, không phải của cửa sổ. Vậy
// nên "đóng app mà phiên vẫn còn" chỉ thành sự thật nếu lúc thoát ta KHÔNG
// giết server. Đóng app khi không còn phiên nào thì vẫn dọn sạch như trước —
// không để lại tiến trình rác.
//
// `before-quit` chạy ĐỒNG BỘ nên không hỏi HTTP tại chỗ được. Thay vào đó giữ
// một con số cập nhật sẵn: poll /api/term nhẹ nhàng trong lúc app chạy, lúc
// thoát chỉ việc đọc biến. Poll thất bại (server đã chết / chưa lên) thì coi
// như 0 — không có gì để giữ.
let liveTerminals = 0;
let termPollTimer = null;

/** Hỏi server xem còn bao nhiêu phiên terminal đang sống. */
function pollTerminals() {
  let url;
  try {
    url = new URL('/api/term', APP_URL);
  } catch {
    return;
  }
  const req = http.request(
    { hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST',
      headers: { 'content-type': 'application/json' } },
    (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try {
          const data = JSON.parse(body);
          const list = Array.isArray(data.sessions) ? data.sessions : [];
          liveTerminals = list.filter((s) => s && !s.exited).length;
        } catch {
          liveTerminals = 0;
        }
      });
    },
  );
  req.on('error', () => { liveTerminals = 0; });
  req.setTimeout(1500, () => { req.destroy(); });
  req.end(JSON.stringify({ action: 'list' }));
}

function startTerminalPoll() {
  if (termPollTimer) return;
  termPollTimer = setInterval(pollTerminals, 5000);
  pollTerminals();
}

/** Giết cả cây tiến trình của `next dev` (nó còn spawn compile worker). */
function killDevServerTree(pid, child) {
  log('DevServerStopping', String(pid));
  try {
    if (process.platform === 'win32') {
      // ĐỒNG BỘ, có chủ đích. Bản bất đồng bộ cũ để app thoát trước khi taskkill
      // xong: mở lại nhanh thì instance mới thấy server cũ CÒN trả lời → nhận
      // lại nó → vài giây sau nó chết → app chạy mà không có backend (bắt được
      // trong shell.log 2026-11-23: DevServerFound rồi :3000 câm). Thường <1s.
      const r = spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { timeout: 8000, windowsHide: true });
      if (r.error) log('DevServerStopError', r.error.message);
    } else {
      try {
        process.kill(-pid, 'SIGTERM'); // negative pid = the process group
      } catch {
        if (child) child.kill('SIGTERM');
        else process.kill(pid, 'SIGTERM');
      }
    }
  } catch (err) {
    log('DevServerStopError', err && err.message);
  }
  forgetDevServerPid();
}

/**
 * Dọn dev server lúc thoát app — TRỪ KHI còn phiên terminal đang chạy.
 *
 * Giữ server sống chính là cách "đóng app mà phiên vẫn còn" hoạt động: shell là
 * con của `next dev`, không phải của cửa sổ. Server spawn `detached: true` nên
 * ở process group riêng, hệ điều hành không giết nó theo Electron. Mở app lại,
 * ensureDevServer() probe thấy :3000 có người trả lời nên không dựng cái thứ
 * hai, và tab Terminal hỏi 'list' là thấy lại đúng các phiên cũ.
 *
 * Hai đường vào: server do LẦN NÀY spawn (`devServer`), hoặc server do lần
 * trước để lại mà lần này nhận nuôi (`adoptedPid`). Cả hai đều phải dọn được,
 * nếu không tiến trình mồ côi sẽ tồn tại mãi.
 */
function stopDevServer() {
  // Dừng đọc log trước mọi nhánh: app đang thoát thì không còn Console nào để
  // đổ vào nữa. Server (nếu được giữ lại) vẫn ghi tiếp vào file như thường.
  stopServerLogTail();
  const pid = devServer && !devServer.killed ? devServer.pid : adoptedPid;
  if (!pid) return;

  if (liveTerminals > 0) {
    log(
      'DevServerKept',
      `còn ${liveTerminals} phiên terminal đang chạy → giữ next dev (pid ${pid}) sống để không mất phiên`,
    );
    // Cắt thứ duy nhất còn neo server vào tiến trình Electron: child handle.
    // stdio giờ là file nên không còn ống nào để phải destroy — mà cũng chính
    // vì thế server không thể treo khi không còn ai đọc.
    if (devServer) {
      try {
        devServer.unref();
      } catch { /* đang thoát — kệ */ }
    }
    // PID vẫn nằm trong file → lần mở sau nhận nuôi lại và vẫn dọn được.
    devServer = null;
    adoptedPid = 0;
    return;
  }

  killDevServerTree(pid, devServer);
  devServer = null;
  adoptedPid = 0;
}

// Splash tĩnh hiện trong lúc server (và có thể cả `next build`) khởi động —
// không có nó thì cửa sổ đen thui vài phút và người dùng tưởng app treo.
const SPLASH_HTML = `<body style="margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;background:#0b0e14;color:#9aa4b2;font:14px system-ui">
  <div style="width:28px;height:28px;border:3px solid #2a3242;border-top-color:#7aa2f7;border-radius:50%;animation:s 1s linear infinite"></div>
  <div>VHS DevBox đang khởi động…</div>
  <div style="font-size:12px;color:#5c6773">Lần đầu hoặc ngay sau khi cập nhật có thể mất vài phút (đang build).</div>
  <style>@keyframes s{to{transform:rotate(360deg)}}</style>
  ${consoleButtonHtml()}
</body>`;

// ── Console rời: xem log KHÔNG cần Next server ──────────────────────────────
//
// Nút Console trong footer là một phần của trang Next — server chưa lên, build
// hỏng, trang trả 500 thì nút đó không tồn tại, mà đó lại đúng là lúc cần log
// nhất. Cửa sổ này là trang data: do main tự dựng, đọc logBuffer qua preload
// (desktopConsole), nên mở được từ giây đầu tiên và trong mọi trường hợp:
//   • nút "Console" trên splash, trên trang lỗi, và chèn vào trang trả ≥ 400
//   • phím Ctrl+Shift+L ở cửa sổ chính, bất kể trang đang hiện là gì.

function consoleButtonHtml() {
  return `<button id="dbx-console-btn" title="Xem log shell + server (Ctrl+Shift+L)" onclick="window.desktopConsole&&window.desktopConsole.openWindow()" style="position:fixed;right:14px;bottom:14px;z-index:2147483647;padding:7px 14px;border:1px solid #2a3242;border-radius:8px;background:#151a24;color:#c0caf5;font:13px system-ui;cursor:pointer">🖥 Console</button>`;
}

const LOG_WINDOW_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>DevBox Console</title>
<style>
  :root{color-scheme:dark}
  body{margin:0;height:100vh;display:flex;flex-direction:column;background:#0b0e14;color:#c0caf5;font:12px ui-monospace,Consolas,monospace}
  #bar{display:flex;gap:8px;align-items:center;padding:6px 8px;border-bottom:1px solid #1f2533;background:#11151e;font-family:system-ui}
  #bar input[type=text]{flex:1;min-width:120px;background:#0b0e14;color:inherit;border:1px solid #2a3242;border-radius:6px;padding:4px 8px}
  #bar select,#bar button{background:#151a24;color:inherit;border:1px solid #2a3242;border-radius:6px;padding:4px 8px;cursor:pointer}
  #bar label{display:flex;gap:4px;align-items:center;color:#9aa4b2}
  #out{flex:1;overflow:auto;padding:6px 8px;white-space:pre-wrap;word-break:break-all}
  .l{line-height:1.45}.t{color:#5c6773}.s{display:inline-block;min-width:44px;color:#7aa2f7}.s.next{color:#9ece6a}
  .err{color:#f7768e}.warn{color:#e0af68}
</style></head><body>
<div id="bar">
  <input id="q" type="text" placeholder="Lọc theo chữ…">
  <select id="src"><option value="">Tất cả</option><option value="shell">shell</option><option value="next">server</option></select>
  <label><input id="follow" type="checkbox" checked>Bám cuối</label>
  <button id="copy">Sao chép</button>
  <button id="clear">Xoá màn hình</button>
  <span id="n" style="color:#5c6773"></span>
</div>
<div id="out"></div>
<script>
  const MAX = 5000;
  const out = document.getElementById('out'), q = document.getElementById('q'), src = document.getElementById('src');
  const follow = document.getElementById('follow'), n = document.getElementById('n');
  let all = [], cut = 0;
  const strip = (s) => String(s).replace(/\\u001b\\[[0-9;?]*[A-Za-z]/g, '');
  const cls = (s) => /error|⨯|failed|exception|ENOENT|EADDRINUSE/i.test(s) ? 'err' : /warn|⚠/i.test(s) ? 'warn' : '';
  const hhmmss = (ts) => new Date(ts).toTimeString().slice(0, 8);
  const match = (e) => (!src.value || e.source === src.value) && (!q.value || e.text.toLowerCase().includes(q.value.toLowerCase()));
  function row(e) {
    const d = document.createElement('div');
    d.className = 'l ' + cls(e.text);
    d.innerHTML = '<span class="t"></span> <span class="s"></span> <span class="m"></span>';
    d.children[0].textContent = hhmmss(e.ts);
    d.children[1].textContent = e.source === 'next' ? 'server' : e.source;
    if (e.source === 'next') d.children[1].classList.add('next');
    d.children[2].textContent = e.text;
    return d;
  }
  function render() {
    out.textContent = '';
    const f = document.createDocumentFragment();
    for (const e of all.slice(cut)) if (match(e)) f.appendChild(row(e));
    out.appendChild(f);
    stick();
  }
  function stick() { n.textContent = (all.length - cut) + ' dòng'; if (follow.checked) out.scrollTop = out.scrollHeight; }
  function add(entry) {
    const e = { ts: entry.ts, source: entry.source, text: strip(entry.line) };
    all.push(e);
    if (all.length > MAX) { all.splice(0, all.length - MAX); cut = Math.max(0, cut - 1); render(); return; }
    if (match(e)) out.appendChild(row(e));
    while (out.childElementCount > MAX) out.firstChild.remove();
    stick();
  }
  q.oninput = src.onchange = render;
  document.getElementById('clear').onclick = () => { cut = all.length; render(); };
  document.getElementById('copy').onclick = () => {
    const text = all.slice(cut).filter(match).map((e) => hhmmss(e.ts) + ' [' + e.source + '] ' + e.text).join('\\n');
    navigator.clipboard.writeText(text).catch(() => {});
  };
  out.onscroll = () => { follow.checked = out.scrollTop + out.clientHeight >= out.scrollHeight - 4; };
  const api = window.desktopConsole;
  if (!api) out.textContent = 'Không có cầu desktopConsole — cửa sổ này chỉ chạy trong app desktop.';
  else {
    const seen = new Set();
    const live = [];
    let ready = false;
    api.onLine((e) => { if (ready) { if (!seen.has(e.id)) add(e); } else live.push(e); });
    api.getAll().then((list) => {
      for (const e of list) { seen.add(e.id); all.push({ ts: e.ts, source: e.source, text: strip(e.line) }); }
      if (all.length > MAX) all.splice(0, all.length - MAX);
      render();
      ready = true;
      for (const e of live) if (!seen.has(e.id)) add(e);
    });
  }
</script></body></html>`;

let logWindow = null;

function openLogWindow() {
  if (logWindow && !logWindow.isDestroyed()) {
    if (logWindow.isMinimized()) logWindow.restore();
    logWindow.focus();
    return;
  }
  logWindow = new BrowserWindow({
    width: 1100,
    height: 640,
    title: 'DevBox Console',
    backgroundColor: '#0b0e14',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  logWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  logWindow.webContents.on('will-navigate', (e) => e.preventDefault());
  logWindow.on('closed', () => { logWindow = null; });
  void logWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(LOG_WINDOW_HTML));
}

ipcMain.handle('desktop:openLogWindow', () => { openLogWindow(); });

const isConsoleKey = (input) =>
  input.type === 'keyDown' && (input.control || input.meta) && input.shift && !input.alt && input.code === 'KeyL';

/**
 * Gắn vào cửa sổ chính: Ctrl+Shift+L luôn mở Console rời; trang của server trả
 * ≥ 400 (vd. "Internal Server Error" — không có React, không có footer) thì
 * chèn thêm nút Console nổi vào chính trang đó.
 */
function attachConsoleAccess(win) {
  let status = 0;
  win.webContents.on('before-input-event', (e, input) => {
    if (isConsoleKey(input)) { e.preventDefault(); openLogWindow(); }
  });
  win.webContents.on('did-navigate', (_e, _url, code) => { status = code || 0; });
  win.webContents.on('did-finish-load', () => {
    if (status < 400 || !win.webContents.getURL().startsWith(APP_URL)) return;
    const html = JSON.stringify(consoleButtonHtml());
    win.webContents
      .executeJavaScript(`(() => { if (!document.getElementById('dbx-console-btn') && document.body) document.body.insertAdjacentHTML('beforeend', ${html}); })()`)
      .catch(() => {});
  });
}

/**
 * win.loadURL with a deadline. A load that COMMITS but whose JS/CSS never
 * arrives (socket pool starved, server stalled mid-response) leaves the promise
 * pending forever — no failure, so no retry, and the window stays black with
 * no UI. That is the "first launch hangs, relaunch is fine" case: a relaunch
 * reloads with a warm cache. Stop + retry does the same thing in-process.
 * Dev mode compiles on first request (can take ~90s), so it gets longer.
 */
function loadUrlWithTimeout(win, url) {
  const ms = runningServerMode === 'dev' || runningServerMode === 'turbo' ? 180000 : 30000;
  let timer;
  return Promise.race([
    win.loadURL(url).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        try { if (!win.isDestroyed()) win.webContents.stop(); } catch { /* kệ */ }
        reject(Object.assign(new Error('load timeout'), { timeout: ms }));
      }, ms);
    }),
  ]);
}

/**
 * ensureServer() used to run exactly once. If the server it adopted died right
 * after (previous instance's taskkill still landing), or it gave up with
 * PortBusy, nothing ever started one and the splash waited ~10 minutes.
 * Every 15 failed attempts: nobody answering and nothing being built/spawned
 * → run it again.
 */
async function maybeRecoverServer(attempt) {
  if (process.env.DESKTOP_URL || attempt === 0 || attempt % 15 !== 0) return;
  if (ensureServerRunning || devServer) return; // đang build/dựng, hoặc server của ta còn sống
  if (await probe(APP_URL)) return;
  log('ServerRecover', `${APP_URL} không ai trả lời sau ${attempt}s và không có server nào đang chạy → khởi động lại server`);
  adoptedPid = 0; // pid cũ đã chết — đừng để stopDevServer taskkill nhầm một pid bị tái sử dụng
  await ensureServerGuarded();
}

let ensureServerRunning = null;
function ensureServerGuarded() {
  if (!ensureServerRunning) {
    ensureServerRunning = ensureServer()
      .catch((err) => log('ServerEnsureError', err && err.message))
      .finally(() => { ensureServerRunning = null; });
  }
  return ensureServerRunning;
}

/**
 * Server watchdog — runs for the whole session, not only during the first load.
 * If :3000 stops answering AND the port is free (the server is gone, not just
 * busy) AND we are not already building/spawning one, start a new server and
 * reload every DevBox page once it answers. Covers the adopted-server-dies
 * case, a crashed `next start`, or anything that kills it mid-session.
 */
let appLoadsInFlight = 0;
let watchFails = 0;
function probeHealth() {
  return new Promise((resolve) => {
    const req = http.get(`${APP_URL}/api/health`, (res) => { res.destroy(); resolve(true); });
    req.on('error', () => resolve(false));
    req.setTimeout(3000, () => { req.destroy(); resolve(false); });
  });
}
function startServerWatchdog() {
  if (process.env.DESKTOP_URL) return;
  setInterval(async () => {
    if (ensureServerRunning || appLoadsInFlight > 0 || devServer) { watchFails = 0; return; }
    if (await probeHealth()) { watchFails = 0; return; }
    if (++watchFails < 3) return; // ~15s câm liên tục mới tính
    if (!(await portFree(appPort()))) return; // còn ai giữ cổng → bận/treo, không phải chết; đừng giết
    watchFails = 0;
    log('ServerLost', `${APP_URL} đã chết giữa phiên (cổng trống) → dựng lại server`);
    adoptedPid = 0;
    await ensureServerGuarded();
    for (let i = 0; i < 600 && !(await probeHealth()); i++) await delay(1000);
    for (const wc of webContents.getAllWebContents()) {
      if (!wc.isDestroyed() && wc.getURL().startsWith(APP_URL)) wc.reload();
    }
    log('ServerRecovered', 'đã nạp lại các trang DevBox');
  }, 5000);
}

async function loadAppWithRetry(win) {
  appLoadsInFlight += 1;
  try {
    return await loadAppWithRetryInner(win);
  } finally {
    appLoadsInFlight -= 1;
  }
}

async function loadAppWithRetryInner(win) {
  // loadURL thất bại thì Chromium GIỮ trang đang hiện, nên splash sống qua
  // các lượt thử cho tới khi server trả lời.
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(SPLASH_HTML)).catch(() => {});
  // 600 lượt × 1s: đủ trùm qua một lượt `next build` dài, không chỉ dev compile.
  const t0 = Date.now();
  for (let i = 0; i < 600; i++) {
    if (win.isDestroyed()) return;
    try {
      await loadUrlWithTimeout(win, APP_URL);
      log('AppLoaded', `${APP_URL} (${Math.round((Date.now() - t0) / 1000)}s)`);
      return;
    } catch (err) {
      if (i === 0) log('AppWaiting', `${APP_URL} đang khởi động (next dev biên dịch lần đầu)…`);
      if (err && err.timeout) log('AppLoadTimeout', `trang treo quá ${err.timeout / 1000}s (chunk/CSS không về) → dừng và nạp lại`);
      await maybeRecoverServer(i);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  await win.loadURL(
    'data:text/html,' +
      encodeURIComponent(
        `<body style="font:16px system-ui;padding:2rem;color:#333">
           <h2>Không kết nối được DevBox</h2>
           <p>Không mở được <code>${APP_URL}</code>.</p>
           <p>Hãy chạy <code>npm run dev</code> trước, rồi <code>npm run desktop</code> lại.</p>
           ${consoleButtonHtml()}
         </body>`,
      ),
  );
}

// ── Dịch nhanh nổi (WebContentsView) ─────────────────────────────────────
//
// Chấm 文 + bảng dịch KHÔNG nằm trong DOM của trang chính: <webview> (Zalo,
// Browser…) vẽ ở tầng native, đè mọi HTML, nên muốn nổi lên trên webview thì
// trước đây phải đẩy cả webview ra ngoài màn hình — đang chat Zalo mà mở bảng
// dịch là Zalo biến mất. Ở đây bảng là một WebContentsView riêng chồng lên
// cửa sổ, kích thước ĐÚNG bằng phần đang vẽ (thu gọn = chỉ cái chấm), nên phần
// còn lại của cửa sổ vẫn bấm/gõ bình thường. Bấm vào bảng thì gõ vào bảng, bấm
// sang Zalo thì gõ vào Zalo; bảng chỉ ẩn khi bấm thu gọn (hoặc Ctrl+Shift+Y).
//
// Trang trong view: app/translate-float (components/TranslateFloat.tsx). Nó báo
// kích thước cần dùng qua 'tf:size'; main neo view theo khoảng cách tới mép
// PHẢI/DƯỚI của chấm (resize cửa sổ vẫn bám góc) và báo ngược lại hướng bung
// (flipX/flipY) để trang đặt chấm đúng góc khi chấm bị kéo sang nửa trái/trên.

const TF_DOT = 52; // chấm 38px + chỗ cho bóng đổ
const tfState = new WeakMap(); // BrowserWindow → state

function tfLayout(win) {
  const st = tfState.get(win);
  if (!st || win.isDestroyed()) return;
  const [fullW, ch] = win.getContentSize();
  // Dải bên phải đang bị bảng trợ lý AI chiếm ('tf:inset') → coi như mép phải
  // cửa sổ lùi vào chừng đó: chấm + bảng dịch nằm gọn trong phần còn lại,
  // không đè lên ô nhập của trợ lý.
  const cw = Math.max(fullW - tfInset(st, fullW), TF_DOT);
  // Vừa mở mà trang chưa kịp báo cỡ mới (vẫn là cỡ cái chấm) → dùng cỡ lần mở trước.
  const openW = st.w > TF_DOT ? st.w : st.openW || st.w;
  const openH = st.w > TF_DOT ? st.h : st.openH || st.h;
  const w = Math.min(Math.max(st.open ? openW : TF_DOT, TF_DOT), cw);
  const h = Math.min(Math.max(st.open ? openH : TF_DOT, TF_DOT), ch);
  // Điểm neo = góc ngoài của chấm. Chấm ở nửa phải → view bung sang TRÁI; ở
  // nửa dưới → bung LÊN. Kẹp trong vùng nội dung cửa sổ.
  const right = Math.min(Math.max(st.right, 0), cw - TF_DOT);
  const bottom = Math.min(Math.max(st.bottom, 0), ch - TF_DOT);
  const dotX = cw - right - TF_DOT;
  const dotY = ch - bottom - TF_DOT;
  const flipX = dotX + TF_DOT / 2 < cw / 2; // chấm ở nửa trái → bung sang phải
  const flipY = dotY + TF_DOT / 2 < ch / 2; // chấm ở nửa trên → bung xuống
  let x = flipX ? dotX : dotX + TF_DOT - w;
  let y = flipY ? dotY : dotY + TF_DOT - h;
  x = Math.min(Math.max(x, 0), cw - w);
  y = Math.min(Math.max(y, 0), ch - h);
  st.view.setBounds({ x: Math.round(x), y: Math.round(y), width: Math.round(w), height: Math.round(h) });
  // Báo trang khi hướng bung hoặc khung cửa sổ đổi (trang kẹp bảng theo khung).
  if (st.flipX !== flipX || st.flipY !== flipY || st.cw !== cw || st.ch !== ch) {
    st.flipX = flipX;
    st.flipY = flipY;
    st.cw = cw;
    st.ch = ch;
    tfSend(win);
  }
}

/** Bề rộng dải bên phải phải chừa ra, kẹp để luôn còn chỗ cho chấm + bảng dịch. */
function tfInset(st, fullW) {
  return Math.min(Math.max(st.inset || 0, 0), Math.max(fullW - 240, 0));
}

function tfSend(win, extra) {
  const st = tfState.get(win);
  if (!st || st.view.webContents.isDestroyed()) return;
  st.view.webContents.send('tf:state', tfPublic(st, extra));
}

function tfPublic(st, extra) {
  return { open: st.open, flipX: !!st.flipX, flipY: !!st.flipY, maxW: st.cw || 0, maxH: st.ch || 0, ...(extra || {}) };
}

/** Đưa view lên trên cùng (view thêm sau vẽ đè view thêm trước — vd DevTools dock). */
function tfRaise(win) {
  const st = tfState.get(win);
  if (!st || win.isDestroyed()) return;
  try {
    win.contentView.removeChildView(st.view);
    win.contentView.addChildView(st.view);
  } catch { /* đang đóng */ }
}

/** Mở/đóng bảng. `source` = webContents nơi bấm phím tắt: lấy chữ đang bôi đen ở đó điền sẵn. */
async function tfToggle(win, source) {
  const st = tfState.get(win);
  if (!st) return;
  st.open = !st.open;
  let prefill = '';
  if (st.open && source && !source.isDestroyed() && source !== st.view.webContents) {
    try {
      prefill = String(await source.executeJavaScript('String(window.getSelection ? window.getSelection() : "")', true) || '')
        .trim().slice(0, 2000);
    } catch { /* trang không cho chạy script — bỏ qua */ }
  }
  tfLayout(win);
  tfSend(win, prefill ? { prefill } : undefined);
  if (st.open) st.view.webContents.focus();
  else if (!win.isDestroyed()) win.webContents.focus();
}

/** Chuột phải → "Dịch": mở bảng (đang mở thì giữ nguyên) và đổ đoạn chữ vào ô
 *  dịch — dịch luôn với cặp ngôn ngữ đang chọn trong bảng. */
function tfOpenWith(win, text) {
  const st = tfState.get(win);
  const t = String(text || '').trim().slice(0, 2000);
  if (!st || win.isDestroyed() || !t) return;
  st.open = true;
  tfLayout(win);
  tfSend(win, { prefill: t });
  st.view.webContents.focus();
}

/** Mục "Dịch" cho menu chuột phải khi đang bôi đen chữ ([] nếu không có gì để dịch). */
function tfMenuItems(win, selectionText) {
  const t = String(selectionText || '').replace(/\s+/g, ' ').trim();
  if (!t || !tfState.has(win)) return [];
  const short = t.length > 32 ? `${t.slice(0, 32)}…` : t;
  return [{ label: `文 Dịch “${short}”`, click: () => tfOpenWith(win, selectionText) }, { type: 'separator' }];
}

/**
 * Nút "文 Dịch" nổi cạnh đoạn chữ vừa bôi đen — chèn vào MỌI webview.
 *
 * Vì sao không dựa vào menu chuột phải: Zalo (và nhiều web app) tự chặn chuột
 * phải để vẽ menu riêng (trả lời, chuyển tiếp…), Chromium không bao giờ phát
 * 'context-menu' nên mục "Dịch" của app không có chỗ hiện. Nút cạnh vùng chọn
 * thì trang nào cũng dùng được, không đụng menu của trang (kiểu Google Dịch).
 *
 * Chạy trong isolated world (TF_WORLD): JS của trang không thấy/không sửa được
 * biến và listener ở đây; nút nằm trong shadow root đóng nên CSS của trang
 * không làm méo nó. Webview không có preload → báo về main bằng một dòng
 * console có tiền tố TF_MARK (xem guest.on('console-message')). Trang tự in
 * dòng giả cũng chỉ làm bảng dịch mở với chữ đó — vô hại.
 */
const TF_WORLD = 1771;
const TF_MARK = '[devbox-translate]';
const TF_SELECTION_SCRIPT = `(() => {
  if (window.__devboxTranslateBubble) return;
  window.__devboxTranslateBubble = true;
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = '<style>button{all:initial;position:fixed;display:none;box-sizing:border-box;'
    + 'font:600 12px/1 system-ui,"Segoe UI",sans-serif;color:#fff;cursor:pointer;user-select:none;white-space:nowrap;'
    + 'padding:6px 10px;border-radius:999px;background:linear-gradient(135deg,#6366f1,#0ea5e9);'
    + 'box-shadow:0 4px 14px rgba(0,0,0,.3)}button:hover{filter:brightness(1.12)}</style>'
    + '<button type="button" title="Dịch đoạn đang bôi đen (Ctrl+Shift+Y)">文 Dịch</button>';
  const btn = root.querySelector('button');
  let text = '';
  const hide = () => { btn.style.display = 'none'; text = ''; };
  /** Chữ đang chọn + ô chữ nhật để neo nút. Ô nhập (input/textarea) không lộ
   *  vùng chọn qua getSelection() nên đọc thẳng selectionStart/End. */
  const current = () => {
    const el = document.activeElement;
    if (el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && /^(text|search|url|email)?$/i.test(el.type || '')))) {
      const s = el.selectionStart, e = el.selectionEnd;
      if (s == null || e == null || s === e) return null;
      return { t: el.value.slice(s, e), r: el.getBoundingClientRect() };
    }
    const sel = getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    const rects = range.getClientRects();
    return { t: String(sel), r: rects.length ? rects[rects.length - 1] : range.getBoundingClientRect() };
  };
  const show = () => {
    const c = current();
    const t = c && c.t.trim();
    if (!t || !c.r || (!c.r.width && !c.r.height)) return hide();
    if (!host.isConnected) (document.body || document.documentElement).appendChild(host);
    text = t;
    btn.style.display = 'block';
    const w = btn.offsetWidth || 64, h = btn.offsetHeight || 24;
    const x = Math.max(4, Math.min(c.r.right + 6, innerWidth - w - 4));
    const y = c.r.bottom + 6 + h > innerHeight - 4 ? Math.max(4, c.r.top - h - 6) : c.r.bottom + 6;
    btn.style.left = x + 'px';
    btn.style.top = y + 'px';
  };
  (document.body || document.documentElement).appendChild(host);
  const fromBubble = (e) => e.composedPath && e.composedPath().includes(host);
  document.addEventListener('mouseup', (e) => { if (!fromBubble(e) && e.button === 0) setTimeout(show, 0); }, true);
  document.addEventListener('keyup', (e) => { if (e.shiftKey || e.key === 'Shift' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a')) setTimeout(show, 0); }, true);
  document.addEventListener('mousedown', (e) => { if (!fromBubble(e)) hide(); }, true);
  document.addEventListener('scroll', hide, true);
  document.addEventListener('selectionchange', () => { if (text && !current()) hide(); });
  // Giữ nguyên vùng chọn khi bấm nút (mousedown mặc định sẽ xoá nó).
  btn.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (text) console.log(${JSON.stringify(TF_MARK)} + JSON.stringify(text));
    hide();
  });
})();`;

/** Ctrl+Shift+Y ở đâu cũng là bật/tắt dịch nhanh — trang chính, webview, chính bảng dịch. */
const isTranslateKey = (input) =>
  input.type === 'keyDown' && input.control && input.shift && !input.alt && !input.meta && input.code === 'KeyY';

function attachTranslateFloat(win) {
  if (tfState.has(win)) return;
  const view = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: ['--ws-config=' + JSON.stringify(CONFIG)],
    },
  });
  view.setBackgroundColor('#00000000'); // trong suốt: bo góc/bóng đổ không ra khung đen
  // openW/openH: cỡ bảng lần mở trước (mặc định ~ bảng 680px + đệm) — xem 'tf:size'.
  const st = { view, open: false, right: 22, bottom: 64, w: TF_DOT, h: TF_DOT, openW: 694, openH: 230, flipX: false, flipY: false, drag: null };
  tfState.set(win, st);
  win.contentView.addChildView(view);
  tfLayout(win);

  const PAGE = `${APP_URL}/translate-float`;
  const load = () => view.webContents.loadURL(PAGE).catch(() => {});
  load();
  // Server chưa lên lúc view nạp (khởi động nguội) → nạp lại khi UI chính đã nạp.
  win.webContents.on('did-finish-load', () => {
    if (!win.webContents.getURL().startsWith(APP_URL)) return;
    if (!view.webContents.getURL().startsWith(PAGE) || view.webContents.isCrashed()) load();
  });
  view.webContents.on('did-fail-load', (_e, code, _desc, _url, isMain) => {
    if (isMain && code !== -3) setTimeout(() => { if (!win.isDestroyed()) load(); }, 3000);
  });
  view.webContents.on('before-input-event', (e, input) => {
    if (isTranslateKey(input)) { e.preventDefault(); void tfToggle(win, view.webContents); }
  });
  win.webContents.on('before-input-event', (e, input) => {
    if (isTranslateKey(input)) { e.preventDefault(); void tfToggle(win, win.webContents); }
  });
  // Trang chính chưa có menu chuột phải nào: chỉ bật khi đang bôi đen chữ. Vùng
  // tự có menu riêng (Monaco, bảng tính, terminal) chặn contextmenu trong trang
  // nên Chromium không phát sự kiện này — không bị đè.
  win.webContents.on('context-menu', (_e, params) => {
    const items = tfMenuItems(win, params.selectionText);
    if (!items.length) return;
    Menu.buildFromTemplate([
      ...items,
      { label: 'Sao chép', role: 'copy', enabled: params.editFlags.canCopy },
      ...(params.isEditable ? [
        { label: 'Cắt', role: 'cut', enabled: params.editFlags.canCut },
        { label: 'Dán', role: 'paste', enabled: params.editFlags.canPaste },
      ] : []),
    ]).popup({ window: win });
  });
  // Bảng dịch không được điều hướng đi trang khác hay mở cửa sổ mới.
  view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  view.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(PAGE)) e.preventDefault(); });

  for (const ev of ['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) {
    win.on(ev, () => tfLayout(win));
  }
  win.on('closed', () => { try { view.webContents.close(); } catch { /* đã đóng */ } });
}

/** IPC từ trang trong view — chỉ nhận đúng view của một cửa sổ. */
function tfFromSender(evt) {
  for (const win of BrowserWindow.getAllWindows()) {
    const st = tfState.get(win);
    if (st && st.view.webContents === evt.sender) return { win, st };
  }
  return null;
}

ipcMain.handle('tf:init', (evt, pos) => {
  const t = tfFromSender(evt);
  if (!t) return null;
  if (pos && Number.isFinite(pos.right) && Number.isFinite(pos.bottom)) {
    t.st.right = Number(pos.right);
    t.st.bottom = Number(pos.bottom);
  }
  tfLayout(t.win);
  return tfPublic(t.st);
});
ipcMain.on('tf:size', (evt, w, h) => {
  const t = tfFromSender(evt);
  if (!t || !Number.isFinite(w) || !Number.isFinite(h)) return;
  t.st.w = Math.ceil(w);
  t.st.h = Math.ceil(h);
  // Cỡ lúc bảng MỞ được nhớ riêng: lần mở sau dùng ngay, không phải đợi trang
  // vẽ xong mới báo (cửa sổ bị che thì trang có thể chậm báo).
  if (t.st.open && t.st.w > TF_DOT) { t.st.openW = t.st.w; t.st.openH = t.st.h; }
  tfLayout(t.win);
});
ipcMain.on('tf:open', (evt, open) => {
  const t = tfFromSender(evt);
  if (!t || t.st.open === !!open) return;
  void tfToggle(t.win, null);
});
// Kéo chấm: trang gửi độ dời theo toạ độ MÀN HÌNH (view chạy theo con trỏ nên
// toạ độ trong view vô dụng); main dời điểm neo rồi xếp lại.
ipcMain.on('tf:dragStart', (evt) => {
  const t = tfFromSender(evt);
  if (t) t.st.drag = { right: t.st.right, bottom: t.st.bottom };
});
ipcMain.on('tf:dragMove', (evt, dx, dy) => {
  const t = tfFromSender(evt);
  if (!t || !t.st.drag || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
  const [fullW, ch] = t.win.getContentSize();
  const cw = fullW - tfInset(t.st, fullW);
  t.st.right = Math.min(Math.max(t.st.drag.right - dx, 0), cw - TF_DOT);
  t.st.bottom = Math.min(Math.max(t.st.drag.bottom - dy, 0), ch - TF_DOT);
  tfLayout(t.win);
});
// Trang CHÍNH báo bề rộng bảng trợ lý AI đang neo bên phải (0 = đã đóng).
// Chỉ nhận từ trang chính của cửa sổ, không nhận từ view dịch hay guest.
ipcMain.on('tf:inset', (evt, px) => {
  const win = BrowserWindow.fromWebContents(evt.sender);
  const st = win && tfState.get(win);
  if (!st || evt.sender !== win.webContents) return;
  st.inset = Math.max(Math.round(Number(px) || 0), 0);
  tfLayout(win);
});
ipcMain.handle('tf:dragEnd', (evt) => {
  const t = tfFromSender(evt);
  if (!t) return null;
  t.st.drag = null;
  return { right: t.st.right, bottom: t.st.bottom };
});

function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    backgroundColor: '#0b0e14',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      webviewTag: true, // enables <webview> in the renderer
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: ['--ws-config=' + JSON.stringify(CONFIG)],
      devTools: true,
    },
  });

  // window.open() tu chinh UI DevBox → MO TRONG APP, khong day ra Edge/Chrome.
  //
  // Day la CHO DUY NHAT moi `window.open(...)` tran trong renderer di qua (nut
  // "mo tren browser" o tab Google, bookmark tab Browser, link trong Mail...).
  // Truoc day no goi shell.openExternal thang, nen "mot so noi" bat ra trinh
  // duyet mac dinh cua may — dung thu ma nguoi dung khong muon.
  //
  // Gio gui sang renderer de no tu chon dich theo defaultTargetFor()
  // (lib/openTarget.ts): link Google can dang nhap → tab Links, con lai → tab
  // Browser. Van 'deny' vi khong bao gio duoc mo mot BrowserWindow roi.
  //
  // Renderer khong nghe duoc (chua mount) thi coi nhu mat link — nen fallback
  // shell.openExternal khi khong gui duoc.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      try {
        win.webContents.send('workspace:openInApp', url);
        log('OpenInApp', url);
      } catch {
        shell.openExternal(url);
        log('OpenExternal', `${url} (send failed)`);
      }
    }
    return { action: 'deny' };
  });

  // ── CHOT CUOI: khung app KHONG BAO GIO duoc dieu huong di noi khac ─────────
  //
  // TRIEU CHUNG NGUOI DUNG GAP: bam mot lien ket thi "ca trang bi F5", moi tab
  // Browser dang mo bien mat. Do la vi khung app (trang Next.js) bi dieu huong
  // THAT sang URL do — React state mat sach, moi <webview> bi huy theo.
  //
  // VI SAO setWindowOpenHandler O TREN KHONG DU: no CHI bat window.open /
  // target=_blank. Mot dieu huong TOP-LEVEL cung khung (`<a href>` khong co
  // target, form submit, location.assign, keo tha mot URL vao cua so) khong he
  // di qua no. Truoc chot nay khong co gi chan duong do — da do: win.webContents
  // chi co dung mot handler 'did-finish-load'.
  //
  // Chot o TANG ELECTRON chu khong di vá tung `<a onClick preventDefault>` trong
  // React: cac cho do da co san va van sot (vi du components/ResponseView.tsx
  // `<a href={url}>audio</a>` khong target khong onClick). Vá tung cho la tro
  // duoi bat, chi can mot cho moi quen la loi quay lai. Chan o day thi MOI
  // duong deu quy ve mot moi — dung cung ly le da dung cho popup extension
  // (xem guest.on('will-navigate') o tren).
  //
  // Dieu huong NOI BO cua chinh app (APP_URL) van cho qua: reload that, chuyen
  // route, HardReloadButton... deu phai chay binh thuong.
  // Chi CHINH APP moi duoc phep thay the khung. Moi thu khac deu bi chan:
  // http(s) ra ngoai, va ca `file:` — keo tha mot FILE vao vung trong cua giao
  // dien la Chromium dieu huong ca khung sang file do, mat sach app. Splash
  // (`data:`) va `about:blank` la trang thai noi bo cua chinh khung nen cho qua.
  const isAppUrl = (u) => {
    const str = String(u || '');
    if (/^about:blank/i.test(str) || /^data:/i.test(str)) return true;
    try {
      return new URL(str).origin === new URL(APP_URL).origin;
    } catch {
      // Khong phan giai duoc thi coi nhu khong phai app — chan cho chac.
      return false;
    }
  };
  const keepAppPut = (e, url) => {
    if (isAppUrl(url)) return;
    e.preventDefault();
    // Khong nuot lien ket: day no vao dung duong ma window.open dang dung, nen
    // nguoi dung van thay trang mo ra (tab Browser / tab Links theo
    // defaultTargetFor), chi khac la khung app khong bi keo di.
    if (/^https?:\/\//i.test(url)) {
      try {
        win.webContents.send('workspace:openInApp', url);
        log('NavGuard', `chan dieu huong khung app → mo trong app: ${url.slice(0, 120)}`);
      } catch {
        shell.openExternal(url);
        log('NavGuard', `chan dieu huong khung app → mo ngoai: ${url.slice(0, 120)}`);
      }
    } else if (/^(mailto|tel|sms|callto|msteams|zoommtg):/i.test(url)) {
      // mailto:/tel:/... — Chrome giao cho HE DIEU HANH mo bang app tuong ung.
      // Liet ke TUONG MINH chu khong phai "moi thu khong phai http": mot cu
      // keo tha file vao cua so cung roi vao nhanh nay, va `shell.openExternal`
      // mot duong dan `file:` bat ky la tu mo file tren may nguoi dung — viec
      // ma mot cu tha nham khong duoc phep gay ra.
      shell.openExternal(url).catch(() => {});
      log('NavGuard', `chan dieu huong khung app → OS: ${url.slice(0, 120)}`);
    } else {
      // `file:` (keo tha file/thu muc vao vung trong), `blob:`, scheme la...
      // Chan va KHONG lam gi them — khung app duoc giu nguyen, khong co file
      // nao tu dung mo ra.
      log('NavGuard', `chan dieu huong khung app (bo qua): ${url.slice(0, 120)}`);
    }
  };
  win.webContents.on('will-navigate', keepAppPut);
  // will-frame-navigate: iframe trong khung app (vi du form login nhung) cung
  // khong duoc keo ca khung di. Electron >= 25; khong co thi bo qua.
  try {
    win.webContents.on('will-frame-navigate', (e) => {
      if (e.isMainFrame) keepAppPut(e, e.url);
    });
  } catch { /* ban Electron cu khong co su kien nay */ }

  wireWebviewHardening(win);

  // File mà Explorer nhờ mở lúc app còn đang khởi động: bắn xuống ngay khi
  // trang đã nạp. Dùng did-finish-load chứ không phải ready-to-show — renderer
  // phải chạy rồi mới có listener nhận IPC.
  //
  // Đợi thêm một nhịp: sự kiện này bắn khi HTML nạp xong, mà listener nằm
  // trong useEffect của React nên đăng ký sau đó một chút. Gửi sớm quá thì
  // tin rơi vào khoảng trống và file im lặng không mở.
  win.webContents.on('did-finish-load', () => {
    if (!pendingOpenFile) return;
    // Splash (data:) cũng bắn did-finish-load — nó không có listener nhận IPC,
    // gửi vào đó là file lặng lẽ biến mất. Chỉ gửi khi đã nạp UI thật.
    if (!win.webContents.getURL().startsWith(APP_URL)) return;
    const abs = pendingOpenFile;
    pendingOpenFile = null;
    setTimeout(() => {
      if (win.isDestroyed()) return;
      win.webContents.send('desktop:openLocalFile', abs);
      log('OpenFile', abs);
    }, 400);
  });

  attachTranslateFloat(win);
  attachConsoleAccess(win);

  void loadAppWithRetry(win);
  return win;
}

// 🔕 Workspace: renderer báo tài khoản nào đang ẩn thông báo. Main chặn quyền
// notifications của đúng partition đó (xem notifAllowed) — notification
// Windows từ chính trang (chat.zalo.me…) im theo, không chỉ im chuông trong app.
ipcMain.handle('workspace:setNotifMuted', (_evt, partitions, allMuted) => {
  notifMuted.all = !!allMuted;
  notifMuted.parts = new Set(
    (Array.isArray(partitions) ? partitions : [])
      .filter((p) => typeof p === 'string')
      .map(notifPartKey),
  );
  log('NotifMuted', `all=${notifMuted.all} · ${[...notifMuted.parts].join(', ') || '(khong co)'}`);
  return { ok: true };
});

// Wipe a workspace session (the "Logout" button in the UI).
ipcMain.handle('workspace:clearSession', async (_evt, partition) => {
  if (typeof partition !== 'string' || !partition) {
    return { ok: false, error: 'partition required' };
  }
  try {
    const ses = session.fromPartition(partition);
    await ses.clearStorageData();
    await ses.clearCache();
    log('Logout', partition);
    return { ok: true };
  } catch (err) {
    log('LogoutError', `${partition} · ${err && err.message}`);
    return { ok: false, error: err && err.message };
  }
});

// Anh dai dien tai khoan: tai anh HO renderer, tra ve data URL.
//
// VI SAO PHAI O MAIN PROCESS: avatar duoc phuc vu tu CDN khac goc
// (s160-26-ava-talk.zadn.vn, scontent.*, cdn5.telesco.pe) va KHONG kem header
// CORS. Trong guest thi:
//   - fetch()      -> ERR_FAILED, vi khong co Access-Control-Allow-Origin
//   - canvas       -> toDataURL nem SecurityError, vi canvas bi "tainted"
// Ca hai duong deu chet dung voi loai anh ta can. `net.request` cua Electron
// chay o tang mang, KHONG co khai niem CORS — va di qua `session` cua partition
// nen van gui dung cookie, tai duoc anh rieng tu.
//
// CHI cho partition workspace (`ws-*`) va chi tra ve anh: day la mot cai fetch
// tuy y do renderer dieu khien, nen phai khoa lai bang partition + kiem
// Content-Type + gioi han kich thuoc, khong bien no thanh proxy chung.
const AVATAR_MAX_BYTES = 2 * 1024 * 1024; // 2MB — avatar that chi vai chuc KB

ipcMain.handle('workspace:fetchImage', async (_evt, partition, url) => {
  if (typeof partition !== 'string' || !WORKSPACE_PARTITION.test(partition)) {
    return { ok: false, error: 'partition khong hop le' };
  }
  let parsed;
  try {
    parsed = new URL(String(url || ''));
  } catch {
    return { ok: false, error: 'url khong hop le' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: 'chi ho tro http(s)' };
  }
  try {
    const ses = session.fromPartition(partition);
    const res = await new Promise((resolve, reject) => {
      const req = net.request({ url: parsed.toString(), session: ses, useSessionCookies: true });
      req.on('response', (r) => {
        const chunks = [];
        let size = 0;
        r.on('data', (c) => {
          size += c.length;
          if (size > AVATAR_MAX_BYTES) {
            try { r.destroy(); } catch { /* da dong */ }
            reject(new Error('anh qua lon'));
            return;
          }
          chunks.push(c);
        });
        r.on('end', () =>
          resolve({ status: r.statusCode, type: String(r.headers['content-type'] || ''), body: Buffer.concat(chunks) }),
        );
        r.on('error', reject);
      });
      req.on('error', reject);
      req.end();
    });
    if (res.status < 200 || res.status >= 300) return { ok: false, error: `http ${res.status}` };
    // Header co the la "image/jpeg; charset=..." — chi can tien to.
    const mime = (Array.isArray(res.type) ? res.type[0] : res.type).split(';')[0].trim();
    if (!/^image\//i.test(mime)) return { ok: false, error: `khong phai anh (${mime || 'trong'})` };
    return { ok: true, dataUrl: `data:${mime};base64,${res.body.toString('base64')}` };
  } catch (err) {
    return { ok: false, error: (err && err.message) || 'that bai' };
  }
});

// Zalo API (thu nghiem): doc cookie HttpOnly cua mot phien.
//
// VI SAO PHAI O MAIN PROCESS: zpsid / zpw_sek (va doi khi zpw_enk) la cookie
// HttpOnly — `document.cookie` trong guest KHONG doc duoc chung, do dinh nghia.
// Chi tang session cua Electron (`session.cookies.get`) moi thay. Day chinh la
// manh ma script trich xuat o renderer bao "phai lay o tang Electron".
//
// CHI cho partition zaloapi-* (nhanh thu nghiem da opt-in), khong mo cho moi
// partition — cookie phien la toan quyen tai khoan, khong phoi bua.
//
// Tra ve cac cookie theo TEN yeu cau (mask do ben renderer lo), kem danh sach
// ten cookie thay duoc de chan doan khi thieu manh nao.
ipcMain.handle('zaloapi:readCookies', async (_evt, partition, names) => {
  if (!ZALOAPI_PARTITION.test(String(partition || ''))) {
    return { ok: false, error: 'partition khong phai zaloapi-*' };
  }
  try {
    const ses = session.fromPartition(partition);
    // LAY MOI COOKIE cua session roi loc theo domain zalo — KHONG dung
    // `.get({domain:'zalo.me'})` vi Electron loc theo domain do BO SOT cookie
    // gan o subdomain nhu `.chat.zalo.me` (dac biet `zpw_sek` — cookie ky phien
    // HttpOnly). Thieu `zpw_sek` la Zalo tra 102 "session key improperly
    // submitted" — dung loi da gap. Lay het roi loc ten cho chac.
    const raw = await ses.cookies.get({});
    const all = raw.filter((c) => /(^|\.)zalo\.me$/i.test(c.domain || ''));
    const wanted = Array.isArray(names) && names.length ? names : ['zpsid', 'zpw_sek', 'zpw_enk', 'app.event.zalo.me', 'zoaw_sek'];
    const out = {};
    for (const c of all) {
      if (wanted.includes(c.name)) out[c.name] = c.value;
    }
    // `header`: TOAN BO cookie zalo ghep lai nhu trinh duyet gui di. Buoc dang
    // nhap server-side can nguyen chuoi nay — thieu mot cai la bi tu choi ca luot.
    // Trung ten (khac domain/path) thi giu cai DAU tien.
    const seenNames = new Set();
    const parts = [];
    for (const c of all) {
      if (seenNames.has(c.name)) continue;
      seenNames.add(c.name);
      parts.push(`${c.name}=${c.value}`);
    }
    const header = parts.join('; ');
    log('ZaloApiCookies', `${partition} · ${all.length}/${raw.length} cookie zalo · zpw_sek=${!!out['zpw_sek']}`);
    return { ok: true, cookies: out, header, seen: all.map((c) => `${c.name}@${c.domain}`) };
  } catch (err) {
    log('ZaloApiCookiesError', `${partition} · ${err && err.message}`);
    return { ok: false, error: err && err.message };
  }
});

// ── Cảnh báo critical của Monitor (components/monitor/CritBar) ─────────────
// Renderer báo khi có loại hạ tầng VỪA đỏ. Cửa sổ đang ở trước mặt thì thanh
// critical trong app là đủ; không thì nháy nút taskbar (tới khi người dùng
// quay lại) + toast hệ thống. Bấm toast → đưa app lên và mở tab Monitor.
// Toast làm ở main (không phải `new Notification` trong renderer): một lần
// một toast, có tên app, bấm được — xem ghi chú osNotify ở lib/automation/runtime.
const CRIT_TOAST_GAP_MS = 15_000;
let critToastAt = 0;
const critToasts = new Set(); // giữ tham chiếu: toast bị GC thì sự kiện click mất trên Windows
ipcMain.on('alert:critical', (evt, title, body) => {
  try {
    const win = BrowserWindow.fromWebContents(evt.sender);
    if (!win || win.isDestroyed()) return;
    if (win.isFocused() && !win.isMinimized()) return;
    win.flashFrame(true);
    win.once('focus', () => { if (!win.isDestroyed()) win.flashFrame(false); });
    // Chập chờn đỏ/xanh liên tục thì chỉ nháy taskbar, không xả toast.
    if (!Notification.isSupported() || Date.now() - critToastAt < CRIT_TOAST_GAP_MS) return;
    critToastAt = Date.now();
    const n = new Notification({ title: String(title || 'DevBox Monitor'), body: String(body || ''), urgency: 'critical' });
    critToasts.add(n);
    const drop = () => critToasts.delete(n);
    n.on('close', drop);
    n.on('click', () => {
      drop();
      if (win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      evt.sender.send('alert:open');
    });
    n.show();
  } catch (err) {
    log('CritAlert', err && err.message);
  }
});

// Tra focus ve host page — workaround Electron bug: huy <webview> dang giu
// focus xong host van tuong guest giu focus, moi input tren trang chet (nhin
// nhu bi disable) cho toi khi user click ra ngoai cua so. UI goi sau khi dong
// viewer nhung (GoogleDocViewer.onClose).
ipcMain.handle('workspace:focusHost', (evt) => {
  try {
    const win = BrowserWindow.fromWebContents(evt.sender);
    if (win) win.focus();
    evt.sender.focus();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message };
  }
});

// Chay mot doan JS trong MOI FRAME cua guest, khong chi main frame.
//
// Vi sao can: webview.executeJavaScript() chi cham tới main frame. Rat nhieu
// trang dat form login trong <iframe> (Keycloak/SSO nhung khung con), nen bay
// bat mat khau va autofill khong bao gio thay o password — thanh "Luu mat
// khau?" im lang tren dung nhung trang can no nhat. webFrameMain thi khong bi
// gioi han do: chay duoc trong ca frame khac origin.
//
// Tra ve mang ket qua cua tung frame (frame nao nem loi thi bo qua, khong lam
// chet ca luot) kem url cua frame — caller tu chon cai nao dung.
/**
 * Promise có HẠN: quá `ms` thì ra `fallback` (không ném) và ghi log. Các lệnh vào
 * guest (executeJavaScript, capturePage, fetch, CDP) có thể CHỜ MÃI khi trang bị
 * ẩn / đóng băng / đang tải dở — trợ lý AI chạy nền từng treo ~30 phút ở đúng
 * chỗ này. Lệnh gốc vẫn chạy tiếp ở nền, chỉ là không ai chờ nó nữa.
 */
function withDeadline(promise, ms, fallback, label) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((resolve) => {
      timer = setTimeout(() => {
        log('Deadline', `${label} quá ${ms} ms — bỏ qua`);
        resolve(fallback);
      }, ms);
    }),
  ]);
}

ipcMain.handle('workspace:execInFrames', (evt, targetId, code) => {
  try {
    const target = webContents.fromId(Number(targetId));
    if (!target || target.isDestroyed()) return { ok: false, error: 'gone' };
    // Chi nhan guest thuoc DUNG trang dang goi — renderer khong duoc tro vao
    // webContents tuy y (cua so khac, main window…). Cung mot phep gac nhu
    // devtools:open ben duoi.
    if (target.hostWebContents !== evt.sender) return { ok: false, error: 'not your guest' };
    if (typeof code !== 'string') return { ok: false, error: 'bad code' };

    const main = target.mainFrame;
    if (!main) return { ok: false, error: 'no frame' };
    // framesInSubtree gom ca main frame lan moi frame con long nhau.
    //
    // LOC va CHAN SO LUONG: trang tin/quang cao co the co vai chuc iframe
    // (ads, tracker, pixel) va ham nay bi goi lai sau MOI lan dieu huong. Chi
    // giu frame http(s) — form login khong bao gio nam trong about:blank hay
    // data: — va cat o 12 frame: chua thay trang login nao can hon the, con
    // trang ads thi khong co ly gi phai chay script vao tung o quang cao.
    const all = main.framesInSubtree || [main];
    const frames = all
      .filter((f) => {
        if (!f) return false;
        if (typeof f.isDestroyed === 'function' && f.isDestroyed()) return false;
        try { return /^https?:$/.test(new URL(f.url).protocol); } catch { return false; }
      })
      .slice(0, 12);
    // Loc sach tay (vd main frame la about:blank luc vua mo tab) → van chay
    // main frame, khong tra ve rong.
    if (frames.length === 0) frames.push(main);
    const jobs = frames.map((f) => {
      let url = '';
      try { url = f.url || ''; } catch { /* frame vua bi huy */ }
      return Promise.resolve()
        // Mỗi frame có hạn riêng: một iframe đứng im (đang tải, bị đóng băng) không
        // được giữ cả lượt — trước đây Promise.all chờ nó mãi.
        .then(() => withDeadline(f.executeJavaScript(code, true).then((v) => ({ v })), 6000, null, `execInFrames ${url.slice(0, 80)}`))
        .then((box) => (box === null ? Promise.reject(new Error('timeout')) : box.v))
        .then((value) => ({ url, value }))
        // Frame cross-origin bi chan, hoac frame bi huy giua duong: bo qua
        // rieng frame do. Mot frame chet khong duoc lam mat ket qua cua ca
        // trang — day chinh la truong hop pho bien nhat (iframe quang cao).
        .catch(() => null);
    });
    return Promise.all(jobs).then((out) => ({ ok: true, frames: out.filter(Boolean) }));
  } catch (err) {
    return { ok: false, error: err && err.message };
  }
});

// ── Trợ lý AI: chụp ảnh màn hình đang xem (lib/aiScreen.ts) ─────────────────
//
// Đọc chữ (innerText) không thấy được những gì VẼ bằng canvas — ô của Google
// Sheets, biểu đồ, bảng tính… Như Claude in Chrome, trợ lý được gửi kèm ẢNH
// CHỤP màn hình để model tự nhìn. Chụp:
//   · từng guest <webview> đang hiện (capturePage của chính guest — chắc chắn
//     có nội dung trang, không phụ thuộc cách host ghép lớp native), và
//   · vùng pane của cửa sổ chính khi không có webview.
// Chỉ nhận guest thuộc ĐÚNG trang đang gọi (như execInFrames). Ảnh thu nhỏ về
// tối đa 1400px ngang, JPEG — đủ đọc chữ mà không phình request.
ipcMain.handle('workspace:captureScreen', async (evt, rect, guestIds) => {
  const MAX_W = 1400;
  const encode = (img) => {
    if (!img || img.isEmpty()) return null;
    const { width } = img.getSize();
    const out = width > MAX_W ? img.resize({ width: MAX_W, quality: 'good' }) : img;
    return out.toJPEG(75).toString('base64');
  };
  const shots = [];
  try {
    for (const id of (Array.isArray(guestIds) ? guestIds : []).slice(0, 2)) {
      const target = webContents.fromId(Number(id));
      if (!target || target.isDestroyed() || target.hostWebContents !== evt.sender) continue;
      try {
        // capturePage chờ một khung hình MỚI — trang không vẽ (ẩn) là chờ mãi.
        const data = encode(await withDeadline(target.capturePage(), 8000, null, 'capturePage guest'));
        if (data) shots.push({ kind: 'web', url: target.getURL(), data });
      } catch { /* guest vừa đóng */ }
    }
    if (!shots.length && rect && rect.width > 0 && rect.height > 0) {
      const r = {
        x: Math.max(0, Math.round(rect.x)), y: Math.max(0, Math.round(rect.y)),
        width: Math.round(rect.width), height: Math.round(rect.height),
      };
      const data = encode(await withDeadline(evt.sender.capturePage(r), 8000, null, 'capturePage window'));
      if (data) shots.push({ kind: 'app', data });
    }
    return { ok: true, shots };
  } catch (err) {
    return { ok: false, error: err && err.message, shots };
  }
});

// ── Trợ lý AI: lấy dữ liệu XUẤT của Google Sheets / Docs / Slides đang mở ────
//
// Sheets vẽ ô bằng canvas: muốn đọc hết phải cuộn + chụp ảnh từng màn — chậm,
// và khi tab bị ẩn (người dùng đã chuyển menu, guest nằm ngoài khung nhìn)
// Chromium ngừng vẽ khung đó nên cuộn xong ảnh không đổi. Google có sẵn đường
// xuất CSV / TXT của đúng tài liệu đang mở: tải bằng session của CHÍNH guest đó
// (cookie đăng nhập của người dùng) là có toàn bộ dữ liệu, không cần cuộn, chạy
// nền vẫn được. Renderer KHÔNG được đưa URL vào: main tự dựng URL xuất từ URL
// guest đang mở và chỉ cho docs.google.com — không thành cầu fetch tuỳ ý mang
// cookie người dùng.
const GOOGLE_EXPORT_MAX = 3 * 1024 * 1024;
function googleExportUrl(pageUrl) {
  let u;
  try { u = new URL(pageUrl); } catch { return null; }
  if (u.protocol !== 'https:' || u.hostname !== 'docs.google.com') return null;
  // /u/1/ = tài khoản Google thứ 2… trong cùng phiên — giữ nguyên để xuất bằng đúng tài khoản đó.
  const m = /^\/(?:a\/[^/]+\/)?(spreadsheets|document|presentation)\/(u\/\d+\/)?d\/([\w-]{10,})/.exec(u.pathname);
  if (!m) return null;
  const [, kind, acct = '', id] = m;
  const base = `https://docs.google.com/${kind}/${acct}d/${id}`;
  if (kind === 'spreadsheets') {
    const gid = /(?:^|[#&?])gid=(\d+)/.exec(u.hash + '&' + u.search)?.[1];
    return { kind: 'sheet', url: `${base}/export?format=csv${gid ? `&gid=${gid}` : ''}` };
  }
  if (kind === 'document') return { kind: 'doc', url: `${base}/export?format=txt` };
  return { kind: 'slides', url: `${base}/export/txt` };
}
ipcMain.handle('workspace:exportGoogleDoc', async (evt, targetId) => {
  try {
    const target = webContents.fromId(Number(targetId));
    if (!target || target.isDestroyed()) return { ok: false, error: 'gone' };
    if (target.hostWebContents !== evt.sender) return { ok: false, error: 'not your guest' };
    const ex = googleExportUrl(target.getURL());
    if (!ex) return { ok: false, error: 'not a Google Sheets/Docs/Slides page' };
    const res = await target.session.fetch(ex.url, { redirect: 'follow', signal: AbortSignal.timeout(20000) });
    const type = res.headers.get('content-type') || '';
    if (!res.ok) return { ok: false, kind: ex.kind, error: `HTTP ${res.status}` };
    // Trang HTML = bị đẩy về trang đăng nhập / không có quyền tải xuống.
    if (/text\/html/i.test(type)) return { ok: false, kind: ex.kind, error: 'Google không cho tải xuống (chưa đăng nhập trong tab này hoặc chủ sở hữu tắt quyền tải xuống)' };
    const buf = Buffer.from(await res.arrayBuffer());
    const truncated = buf.length > GOOGLE_EXPORT_MAX;
    return { ok: true, kind: ex.kind, text: buf.subarray(0, GOOGLE_EXPORT_MAX).toString('utf8'), truncated };
  } catch (err) {
    return { ok: false, error: err && err.message };
  }
});

// ── Trợ lý AI: LINK ẨN trong Google Sheets / Docs (lib/aiScreen.ts) ─────────
//
// Ô Sheets có link thường chỉ HIỆN chữ (vd tên repo), đường dẫn thật nằm ẩn —
// CSV xuất ra không có, lưới vẽ bằng canvas nên DOM cũng không có <a>. Lấy bằng
// bản xuất có giữ link, dùng phiên đăng nhập của chính tab đó:
//   · Sheets → .xlsx (cả workbook; Next đọc link từng ô bằng ExcelJS — lib/aiLinks.ts);
//   · Docs   → .html, rút <a href> ngay tại đây (bỏ lớp chuyển hướng google.com/url?q=).
// Chỉ ĐỌC. Chỉ nhận guest thuộc đúng trang đang gọi.
const GOOGLE_LINKS_XLSX_MAX = 15 * 1024 * 1024;
ipcMain.handle('workspace:googleLinks', async (evt, targetId) => {
  try {
    const target = webContents.fromId(Number(targetId));
    if (!target || target.isDestroyed()) return { ok: false, error: 'gone' };
    if (target.hostWebContents !== evt.sender) return { ok: false, error: 'not your guest' };
    const ex = googleExportUrl(target.getURL());
    if (!ex || ex.kind === 'slides') return { ok: false, error: 'not a Google Sheets/Docs page' };
    const url = ex.kind === 'sheet'
      ? ex.url.replace(/export\?format=csv(&gid=\d+)?$/, 'export?format=xlsx')
      : ex.url.replace(/export\?format=txt$/, 'export?format=html');
    const res = await target.session.fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30000) });
    if (!res.ok) return { ok: false, kind: ex.kind, error: `HTTP ${res.status}` };
    const type = res.headers.get('content-type') || '';
    if (ex.kind === 'sheet') {
      if (/text\/html/i.test(type)) return { ok: false, kind: ex.kind, error: 'Google không cho tải xuống (chưa đăng nhập trong tab này hoặc chủ sở hữu tắt quyền tải xuống)' };
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > GOOGLE_LINKS_XLSX_MAX) return { ok: false, kind: ex.kind, error: `bảng tính quá lớn (${Math.round(buf.length / 1048576)} MB)` };
      return { ok: true, kind: ex.kind, xlsx: buf.toString('base64') };
    }
    const html = (await res.text()).slice(0, 8 * 1024 * 1024);
    const strip = (t) => t.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
    const links = [];
    const seen = new Set();
    for (const m of html.matchAll(/<a\b[^>]*\bhref="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
      let href = m[1].replace(/&amp;/g, '&');
      try {
        const u = new URL(href);
        if (u.hostname === 'www.google.com' && u.pathname === '/url' && u.searchParams.get('q')) href = u.searchParams.get('q');
      } catch { continue; }
      if (!/^https?:\/\//i.test(href) || seen.has(href)) continue;
      seen.add(href);
      links.push({ text: strip(m[2]).slice(0, 120), url: href });
      if (links.length >= 500) break;
    }
    return { ok: true, kind: ex.kind, links };
  } catch (err) {
    return { ok: false, error: err && err.message };
  }
});

// ── Trợ lý AI: cuộn bằng con lăn trong guest (lib/aiScreen.ts) ──────────────
//
// Trang tự vẽ (canvas, Google Sheets…) hoặc chặn scrollBy chỉ nghe sự kiện
// WHEEL thật. Bắn qua CDP Input.dispatchMouseEvent (deltaY > 0 = cuộn xuống,
// quy ước rõ ràng); không attach được debugger (đang bị client khác giữ) thì lùi
// về sendInputEvent — quy ước của Blink ngược dấu (deltaY < 0 = xuống).
// Chỉ nhận guest thuộc ĐÚNG trang đang gọi. Cuộn không đổi dữ liệu nên không
// cần hỏi người dùng.
ipcMain.handle('workspace:wheel', async (evt, targetId, x, y, dx, dy) => {
  try {
    const target = webContents.fromId(Number(targetId));
    if (!target || target.isDestroyed()) return { ok: false, error: 'gone' };
    if (target.hostWebContents !== evt.sender) return { ok: false, error: 'not your guest' };
    const px = Math.max(0, Math.round(Number(x) || 0));
    const py = Math.max(0, Math.round(Number(y) || 0));
    const ddx = Math.max(-5000, Math.min(5000, Number(dx) || 0));
    const ddy = Math.max(-5000, Math.min(5000, Number(dy) || 0));
    const dbg = target.debugger;
    let attached = false;
    try {
      if (!dbg.isAttached()) { dbg.attach('1.3'); attached = true; }
      const moved = await withDeadline(dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py }).then(() => true), 3000, false, 'wheel mouseMoved');
      if (!moved) throw new Error('cdp timeout');
      const wheeled = await withDeadline(dbg.sendCommand('Input.dispatchMouseEvent', {
        type: 'mouseWheel', x: px, y: py, deltaX: ddx, deltaY: ddy,
      }).then(() => true), 3000, false, 'wheel mouseWheel');
      if (!wheeled) throw new Error('cdp timeout');
      return { ok: true, via: 'cdp' };
    } catch {
      target.sendInputEvent({ type: 'mouseMove', x: px, y: py });
      target.sendInputEvent({
        type: 'mouseWheel', x: px, y: py, deltaX: -ddx, deltaY: -ddy, canScroll: true,
      });
      return { ok: true, via: 'input' };
    } finally {
      if (attached) { try { dbg.detach(); } catch { /* guest vừa đóng */ } }
    }
  } catch (err) {
    return { ok: false, error: err && err.message };
  }
});

// ── DevTools dock TRONG khung, như Chrome ──────────────────────────────────
//
// `openDevTools()` trên guest <webview> LUÔN bung CỬA SỔ RỜI: Electron ép dock
// state 'detach' cho type webview, tham số mode vô dụng. Muốn dock đáy khung
// thì tự nuôi frontend qua setDevToolsWebContents — nhưng chỗ ở KHÔNG THỂ là
// một <webview> khác: Chromium cấm guest view làm devtools (electron#14095;
// đã đo — frontend tải ra vỏ, không bao giờ nối target, devtools-opened không
// bắn). Chỗ ở phải là WebContentsView do main process đặt ĐÈ lên cửa sổ, tại
// đúng rect của pane mà renderer vẽ; renderer chỉ vẽ khung + thanh kéo + gửi
// rect, main lo view + nối frontend (đã xác minh bằng harness: Elements/
// inspectElement chạy đủ).
//
// Luồng F12 / chuột phải → Inspect trong guest:
//   main KHÔNG mở ngay → gửi 'devtools:request' cho host page → LinkViewer nào
//   nhận ra đúng webContentsId của mình thì 'devtools:claim' rồi dựng pane và
//   gọi 'devtools:open' kèm rect. Không ai claim trong 400ms (guest thuộc
//   WorkspaceView — Zalo/Telegram… không có pane dock) → fallback cửa sổ rời.
//
// LƯU Ý isDevToolsOpened(): với frontend NGOÀI (setDevToolsWebContents) nó trả
// false vĩnh viễn (đã đo) — trạng thái dock phải tự theo dõi (dockedDevTools).
const pendingDevToolsReq = new Map(); // guest webContents.id → timer fallback
const dockedDevTools = new Map(); // guest webContents.id → { view, host, win, undock }

/**
 * Bật MENU CHUỘT PHẢI cho frontend DevTools đang dock.
 *
 * Mặc định DevTools nhờ chỗ ở dựng menu native: nó gọi
 * `InspectorFrontendHost.showContextMenuAtPoint(x, y, items, doc)`. Với cửa sổ
 * DevTools do chính Electron mở thì Electron lo phần này; còn frontend NGOÀI
 * (WebContentsView của mình) chỉ nhận được một sự kiện 'context-menu' TRỐNG —
 * đã đo: params không kèm mục nào của DevTools — nên không ai dựng nổi menu.
 * Kết quả: chuột phải trong DevTools dock câm lặng, mất sạch Copy as cURL /
 * Copy payload / Copy response / Copy các dòng header.
 *
 * Cách chữa là bảo DevTools TỰ vẽ menu bằng HTML (soft menu) —
 * `DevToolsAPI.setUseSoftMenu(true)` là công tắc chính thức của frontend. Menu
 * do frontend vẽ nên đủ mọi mục của từng panel, và các lệnh Copy đi qua
 * `InspectorFrontendHost.copyText` → clipboard thật (đã đo trên Electron 43).
 *
 * Phải đợi frontend đăng ký `window.InspectorFrontendAPI` mới gọi được, mà
 * không có sự kiện nào báo đúng mốc đó (dom-ready còn sớm hơn một nhịp) → poll
 * ngắn ngay trong trang. Đo thực tế: ăn ở lần thử thứ hai, ~300ms sau dom-ready.
 */
const SOFT_MENU_SCRIPT = `(() => {
  let left = 25;
  const tick = () => {
    const api = globalThis.InspectorFrontendAPI;
    if (api && typeof api.setUseSoftMenu === 'function') {
      try { DevToolsAPI.setUseSoftMenu(true); return; } catch { /* chưa dựng xong, thử lại */ }
    }
    if (left-- > 0) setTimeout(tick, 300);
  };
  tick();
})()`;

/** Ép rect từ renderer về số nguyên an toàn rồi đặt cho view; null = ẩn
 *  (tab nền, popup/modal cần nổi trên vùng webview, hoặc đang kéo chiều cao —
 *  view là native layer nên DOM không che nó được, chỉ có ẩn đi). */
function applyDevToolsBounds(view, rect) {
  if (!rect) { view.setVisible(false); return; }
  const n = (v, lo) => Math.max(lo, Math.round(Number(v) || 0));
  view.setBounds({ x: n(rect.x, 0), y: n(rect.y, 0), width: n(rect.width, 1), height: n(rect.height, 1) });
  view.setVisible(true);
}

/** Đóng DevTools đang DOCK của guest. Đường đóng thật là huỷ webContents của
 *  view chỗ ở (frontend chết là phiên devtools chết theo) — closeDevTools()
 *  của Electron không đụng được frontend ngoài. Trả false nếu không dock. */
function closeDockedDevTools(guest) {
  const dock = dockedDevTools.get(guest.id);
  if (!dock) return false;
  dockedDevTools.delete(guest.id);
  guest.removeListener('devtools-closed', dock.undock);
  guest.removeListener('destroyed', dock.undock);
  try { if (!guest.isDestroyed()) guest.closeDevTools(); } catch { /* đã đóng */ }
  try { if (!dock.win.isDestroyed()) dock.win.contentView.removeChildView(dock.view); } catch { /* cửa sổ đang đóng */ }
  try { dock.view.webContents.close(); } catch { /* đã huỷ */ }
  if (!dock.host.isDestroyed()) dock.host.send('devtools:closed', guest.id);
  log('DevTools', `undock · wc#${guest.id}`);
  return true;
}

function requestEmbeddedDevTools(win, guest, point) {
  if (guest.isDestroyed()) return;
  const fallback = () => {
    try {
      if (guest.isDestroyed()) return;
      if (point) guest.inspectElement(point.x, point.y);
      else guest.openDevTools();
      log('DevTools', `detach fallback · wc#${guest.id}`);
    } catch { /* guest vừa chết */ }
  };
  if (win.isDestroyed()) { fallback(); return; }
  const id = guest.id;
  clearTimeout(pendingDevToolsReq.get(id));
  win.webContents.send('devtools:request', { id, ...(point || {}) });
  pendingDevToolsReq.set(id, setTimeout(() => {
    pendingDevToolsReq.delete(id);
    fallback();
  }, 400));
}

ipcMain.on('devtools:claim', (_evt, id) => {
  clearTimeout(pendingDevToolsReq.get(id));
  pendingDevToolsReq.delete(id);
});

ipcMain.handle('devtools:open', (evt, targetId, rect, point) => {
  try {
    const target = webContents.fromId(Number(targetId));
    if (!target || target.isDestroyed()) return { ok: false, error: 'gone' };
    // Chỉ nhận guest thuộc ĐÚNG trang đang gọi — renderer không được trỏ vào
    // webContents tùy ý (cửa sổ khác, main window…).
    if (target.hostWebContents !== evt.sender) return { ok: false, error: 'not your guest' };
    const win = BrowserWindow.fromWebContents(evt.sender);
    if (!win || win.isDestroyed()) return { ok: false, error: 'no window' };

    const existing = dockedDevTools.get(target.id);
    if (existing) { applyDevToolsBounds(existing.view, rect); return { ok: true } }

    if (target.isDevToolsOpened()) target.closeDevTools(); // đang mở rời từ trước → dọn
    const view = new WebContentsView({
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    win.contentView.addChildView(view);
    tfRaise(win); // bảng dịch nổi luôn nằm trên DevTools dock
    applyDevToolsBounds(view, rect);

    // Chuột phải trong frontend phải ra menu — xem SOFT_MENU_SCRIPT.
    view.webContents.on('dom-ready', () => {
      view.webContents.executeJavaScript(SOFT_MENU_SCRIPT, true).catch(() => { /* frontend vừa đóng */ });
    });

    const undock = () => closeDockedDevTools(target);
    dockedDevTools.set(target.id, { view, host: evt.sender, win, undock });
    target.once('devtools-closed', undock); // nút ✕ của chính frontend DevTools
    target.once('destroyed', undock); // đóng tab → dọn view mồ côi

    // F12 / Ctrl+Shift+I bấm khi con trỏ đang Ở TRONG frontend = đóng DevTools
    // của trang đang soi — đúng thói quen Chrome, và tránh devtools-của-devtools.
    view.webContents.on('before-input-event', (e, input) => {
      if (input.type !== 'keyDown') return;
      if (input.key === 'F12' || (input.control && input.shift && (input.key === 'I' || input.key === 'i'))) {
        e.preventDefault();
        closeDockedDevTools(target);
      }
    });

    // Inspect element: phải đợi frontend sẵn sàng — gọi ngay sau openDevTools
    // thì lệnh rơi vào khoảng trống lúc devtools:// còn đang tải.
    if (point && typeof point.x === 'number' && typeof point.y === 'number') {
      target.once('devtools-opened', () => {
        try { target.inspectElement(point.x, point.y); } catch { /* đóng ngay sau khi mở */ }
      });
    }
    target.setDevToolsWebContents(view.webContents);
    target.openDevTools();
    log('DevTools', `dock · wc#${target.id} → view#${view.webContents.id}`);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message };
  }
});

// Pane đổi chỗ/chiều cao (kéo grip, resize cửa sổ, chuyển tab, popup cần nổi
// lên) → renderer gửi rect mới; null = ẩn view. Không cần trả lời.
ipcMain.on('devtools:bounds', (evt, targetId, rect) => {
  const dock = dockedDevTools.get(Number(targetId));
  if (!dock || dock.host !== evt.sender) return;
  applyDevToolsBounds(dock.view, rect || null);
});

ipcMain.handle('devtools:close', (evt, targetId) => {
  try {
    const target = webContents.fromId(Number(targetId));
    if (!target || target.isDestroyed()) return { ok: true };
    if (target.hostWebContents !== evt.sender) return { ok: false, error: 'not your guest' };
    if (!closeDockedDevTools(target)) target.closeDevTools();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message };
  }
});

// Bơm một phím THẬT vào guest của một partition (automation gửi tin Zalo).
//
// Vì sao phải ở main process, không phải renderer: ô soạn React của Zalo bỏ
// qua sự kiện giả (isTrusted=false) nên Enter phải là sự kiện thật;
// `<webview>.sendInputEvent` ở renderer chỉ ăn khi webview đang focus, mà rule
// chạy từ tab khác thì webview ở nền. Ở đây focus đúng webContents của guest
// (không đổi cửa sổ đang hiện của người dùng) rồi bơm phím.
//
// Chỉ nhận các phím trong danh sách trắng — không để renderer bơm chuỗi tùy ý.
const SEND_KEYS = { Return: 'Enter', Enter: 'Enter' };
ipcMain.handle('workspace:sendKey', (_evt, partition, keyCode) => {
  const code = SEND_KEYS[keyCode];
  if (!code) return { ok: false, error: 'key not allowed' };
  if (!CONTROLLABLE_PARTITION(partition)) {
    return { ok: false, error: 'bad partition' };
  }
  const guest = guestByPartition.get(partition);
  if (!guest || guest.isDestroyed()) {
    log('SendKey', `${partition} · ✗ guest not found`);
    return { ok: false, error: 'guest not found' };
  }
  try {
    guest.focus(); // focus THIS guest's webContents; does not change the visible tab
    const focused = guest.isFocused();
    // A full physical keystroke: keyDown → char → keyUp. The earlier version
    // sent only keyDown/keyUp with 'Return' and Zalo did not submit even though
    // the event arrived (focused=true). A contenteditable that sends on Enter
    // often needs the char event too, and 'Enter' is the keyCode Chromium maps
    // to key:'Enter', keyCode:13 — what the app's handler checks.
    guest.sendInputEvent({ type: 'keyDown', keyCode: code });
    guest.sendInputEvent({ type: 'char', keyCode: code });
    guest.sendInputEvent({ type: 'keyUp', keyCode: code });
    log('SendKey', `${partition} · ${code} · focused=${focused}`);
    return { ok: true, focused };
  } catch (err) {
    log('SendKey', `${partition} · ✗ ${err && err.message}`);
    return { ok: false, error: err && err.message };
  }
});

// Renderer nhờ mở URL bằng trình duyệt ngoài (nút ↗ ở tab Google, link hướng
// dẫn trong panel lỗi mail). Chỉ nhận http(s) — không để renderer nhờ shell
// chạy scheme lạ (file:, ms-msdt:…).
ipcMain.handle('workspace:openExternal', (_evt, url) => {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    return { ok: false, error: 'invalid url' };
  }
  try {
    shell.openExternal(url);
    log('OpenExternal', url);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message };
  }
});

// ── Mật khẩu đã lưu: mã hóa at-rest bằng safeStorage (DPAPI trên Windows) ──
// safeStorage CHỈ dùng được trong main process, và Next server là process riêng
// (ELECTRON_RUN_AS_NODE) nên API route không với tới. Vì vậy renderer gọi hai
// handler này để niêm phong/mở niêm phong, còn store (lib/passwordStore.ts) chỉ
// giữ ciphertext — copy configs/passwords.json sang máy/user khác là vô dụng.
ipcMain.handle('workspace:encryptSecret', (_evt, plain) => {
  if (typeof plain !== 'string' || !plain) return { ok: false, error: 'empty' };
  try {
    if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: 'unavailable' };
    return { ok: true, value: safeStorage.encryptString(plain).toString('base64') };
  } catch (err) {
    log('EncryptError', err && err.message);
    return { ok: false, error: err && err.message };
  }
});

ipcMain.handle('workspace:decryptSecret', (_evt, b64) => {
  if (typeof b64 !== 'string' || !b64) return { ok: false, error: 'empty' };
  try {
    if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: 'unavailable' };
    return { ok: true, value: safeStorage.decryptString(Buffer.from(b64, 'base64')) };
  } catch (err) {
    // Sai user Windows / file copy từ máy khác → không giải mã được.
    log('DecryptError', err && err.message);
    return { ok: false, error: err && err.message };
  }
});

// ── In HTML ra PDF (tab Tools → Chuyển đổi file) ──────────────────────────
// Next server là process riêng nên không gọi được Electron; renderer lấy HTML
// từ /api/convert rồi nhờ handler này in, xong gửi base64 ngược về server ghi
// file. Dùng chính Chromium của app: không thêm dependency, font tiếng Việt
// chuẩn. Cửa sổ in là offscreen, KHÔNG hiện ra và luôn được đóng ở finally.
ipcMain.handle('workspace:htmlToPdf', async (_evt, html) => {
  if (typeof html !== 'string' || !html) return { ok: false, error: 'empty html' };
  let win = null;
  try {
    win = new BrowserWindow({
      show: false,
      webPreferences: {
        offscreen: true,
        // Trang in là HTML do server dựng từ file người dùng — cách ly tối đa:
        // không Node, không preload, JS tắt (chỉ cần layout tĩnh).
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        javascript: false,
        webSecurity: true,
      },
    });
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    const pdf = await win.webContents.printToPDF({
      printBackground: true,
      margins: { marginType: 'default' },
    });
    log('HtmlToPdf', `${pdf.length} bytes`);
    return { ok: true, base64: pdf.toString('base64') };
  } catch (err) {
    log('HtmlToPdfError', err && err.message);
    return { ok: false, error: err && err.message };
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
  }
});

// ── Tab Remote: bật phần mềm điều khiển từ xa có sẵn trên máy ─────────────
//
// DevBox không tự vẽ màn hình máy kia (muốn vậy phải có host capture + relay
// xuyên NAT — tức là viết lại UltraViewer). Nó chỉ NHỚ máy và bật đúng client.
//
// AN TOÀN: renderer KHÔNG được truyền đường dẫn chương trình. Nó chỉ gửi
// `kind` (một khoá trong bảng dưới) + địa chỉ; main process tự tra ra file
// .exe. Nếu để renderer đưa path tuỳ ý thì một trang web trong <webview>
// chiếm được cầu IPC là chạy được mọi thứ trên máy.
//
// Địa chỉ còn phải khớp ADDRESS_OK (đồng bộ với lib/remoteHosts.ts) trước khi
// ghép vào tham số dòng lệnh — chặn chèn tham số kiểu `1.2.3.4 /shadow:1`.
const ADDRESS_OK = /^[A-Za-z0-9._\-:@ ]{1,128}$/;

/** Các chỗ hay cài UltraViewer/AnyDesk/TeamViewer trên Windows. */
function firstExisting(candidates) {
  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c)) return c;
    } catch {
      /* path lạ — bỏ qua */
    }
  }
  return null;
}

function programFiles() {
  return [
    process.env['ProgramFiles'],
    process.env['ProgramFiles(x86)'],
    process.env['LOCALAPPDATA'],
  ].filter(Boolean);
}

/**
 * Dựng lệnh cho một loại kết nối.
 * → { cmd, args } | { error }
 *
 * Mỗi nhánh tự quyết định tham số; địa chỉ đã được kiểm tra ở trên nên chỉ
 * còn việc đặt đúng chỗ. Không dùng shell (spawn với shell:false) nên khoảng
 * trắng trong đường dẫn không thành lỗ hổng.
 */
function buildRemoteCommand(kind, address, username) {
  const addr = address.trim();
  if (kind === 'rdp') {
    // mstsc có sẵn trong Windows. /v: nhận host[:port].
    if (process.platform !== 'win32') return { error: 'RDP chỉ bật sẵn được trên Windows' };
    return { cmd: 'mstsc.exe', args: [`/v:${addr}`] };
  }
  if (kind === 'ultraviewer') {
    const exe = firstExisting(
      programFiles().map((base) => path.join(base, 'UltraViewer', 'UltraViewer_Desktop.exe')),
    );
    if (!exe) return { error: 'Không thấy UltraViewer trên máy — cài rồi thử lại' };
    // UltraViewer không nhận ID qua dòng lệnh: bật lên để người dùng dán ID
    // (DevBox đã copy sẵn vào clipboard trước khi gọi).
    return { cmd: exe, args: [], manual: true };
  }
  if (kind === 'anydesk') {
    const exe = firstExisting(
      programFiles().map((base) => path.join(base, 'AnyDesk', 'AnyDesk.exe')),
    );
    if (!exe) return { error: 'Không thấy AnyDesk trên máy — cài rồi thử lại' };
    return { cmd: exe, args: [addr] };
  }
  if (kind === 'teamviewer') {
    const exe = firstExisting(
      programFiles().map((base) => path.join(base, 'TeamViewer', 'TeamViewer.exe')),
    );
    if (!exe) return { error: 'Không thấy TeamViewer trên máy — cài rồi thử lại' };
    return { cmd: exe, args: ['-i', addr] };
  }
  if (kind === 'vnc') {
    const exe = firstExisting([
      ...programFiles().map((b) => path.join(b, 'RealVNC', 'VNC Viewer', 'vncviewer.exe')),
      ...programFiles().map((b) => path.join(b, 'uvnc bvba', 'UltraVNC', 'vncviewer.exe')),
      ...programFiles().map((b) => path.join(b, 'TightVNC', 'tvnviewer.exe')),
    ]);
    if (!exe) return { error: 'Không thấy VNC Viewer (RealVNC/UltraVNC/TightVNC) trên máy' };
    return { cmd: exe, args: [addr] };
  }
  return { error: `Loại kết nối không hỗ trợ: ${kind}` };
}

ipcMain.handle('workspace:openRemote', (_evt, payload) => {
  const kind = payload && payload.kind;
  const address = payload && payload.address;
  if (typeof kind !== 'string' || typeof address !== 'string' || !address.trim()) {
    return { ok: false, error: 'thiếu thông tin máy' };
  }
  if (!ADDRESS_OK.test(address.trim())) {
    return { ok: false, error: 'địa chỉ chứa ký tự không hợp lệ' };
  }
  const built = buildRemoteCommand(kind, address, payload.username);
  if (built.error) {
    log('RemoteOpenFail', `${kind} ${address} — ${built.error}`);
    return { ok: false, error: built.error };
  }
  // Client không nhận ID qua dòng lệnh (UltraViewer) → chép sẵn ID vào
  // clipboard để người dùng chỉ việc Ctrl+V vào ô "ID máy đối tác".
  if (built.manual) {
    try {
      clipboard.writeText(address.trim());
    } catch {
      /* không chép được thì thôi, vẫn bật client */
    }
  }
  try {
    // detached + unref: client sống độc lập, đóng DevBox không giết nó theo.
    const child = spawn(built.cmd, built.args, {
      detached: true,
      stdio: 'ignore',
      shell: false, // KHÔNG qua shell — tránh mọi chuyện diễn giải chuỗi
    });
    child.on('error', (err) => log('RemoteSpawnError', err && err.message));
    child.unref();
    log('RemoteOpen', `${kind} ${address}`);
    return { ok: true, manual: !!built.manual };
  } catch (err) {
    log('RemoteOpenFail', err && err.message);
    return { ok: false, error: (err && err.message) || 'không bật được client' };
  }
});

// Chép chuỗi vào clipboard (nút chép mật khẩu ở tab Remote). Không ghi giá trị
// vào log — đây là chỗ duy nhất plaintext đi qua main process.
ipcMain.handle('workspace:copyText', (_evt, text) => {
  if (typeof text !== 'string' || !text) return { ok: false, error: 'empty' };
  try {
    clipboard.writeText(text);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message };
  }
});

// ── IPC: quan ly extension cua tab Browser ───────────────────────────────────
//
// Moi handler deu tra ve { ok, ... } chu khong nem: panel extension la tinh
// nang phu, loi cua no khong duoc phep noi len thanh unhandled rejection trong
// renderer.

/**
 * Ghep `chrome-extension://<id>/` voi mot duong dan trong extension.
 *
 * Electron KHONG hua `ext.url` co dau '/' cuoi hay khong (typings khong noi),
 * va manifest thi co the ghi 'popup.html' lan '/popup.html'. Ghep thang bang
 * `a + b` la sinh ra `chrome-extension://<id>popup.html` — URL sai, icon vo va
 * popup khong mo duoc. Chuan hoa ca hai dau, dung mot cho duy nhat.
 */
function extUrl(live, rel) {
  if (!live || !live.url || !rel) return '';
  return live.url.replace(/\/+$/, '') + '/' + String(rel).replace(/^\/+/, '');
}

/**
 * Doc icon cua extension thanh data: URI.
 *
 * KHONG dung duoc chrome-extension://<id>/icon.png tren thanh cong cu: UI
 * DevBox chay o origin khac (http://localhost), va Chrome CHAN moi truy cap
 * vao file trong extension tru khi manifest khai `web_accessible_resources`.
 * Da kiem chung bang Electron that: anh bao onerror, fetch bao "Failed to
 * fetch". Phan lon extension khong khai icon la web-accessible (chang viec gi
 * phai khai), nen khong the doi ho sua manifest.
 *
 * Main process thi doc thang tu dia, khong qua giao thuc nao — nen tra ve
 * data: URI la xong. Icon nho (vai KB) nen nhung thang vao JSON khong tot kem.
 */
const ICON_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.webp': 'image/webp' };
const MAX_ICON_BYTES = 256 * 1024;

function iconDataUri(dir, rel) {
  if (!dir || !rel) return '';
  try {
    // Chan duong dan thoat ra ngoai thu muc extension (../../etc).
    const abs = path.resolve(dir, rel);
    if (!abs.startsWith(path.resolve(dir) + path.sep)) return '';
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > MAX_ICON_BYTES) return '';
    const mime = ICON_MIME[path.extname(abs).toLowerCase()];
    if (!mime) return '';
    return 'data:' + mime + ';base64,' + fs.readFileSync(abs).toString('base64');
  } catch {
    return '';
  }
}

/** Danh sach extension + trang thai nap that su trong session. */
ipcMain.handle('browserExt:list', () => {
  const reg = readExtRegistry();
  // Doi chieu voi cai DANG song trong session dau tien — de UI phan biet
  // "da bat" (trong registry) voi "nap duoc that" (Electron chap nhan).
  const live = new Map();
  for (const ses of browserSessions) {
    try {
      for (const ext of ses.extensions.getAllExtensions()) {
        live.set(path.resolve(ext.path), { id: ext.id, name: ext.name, version: ext.version, url: ext.url });
      }
    } catch {
      /* session da chet */
    }
    break;
  }
  const items = reg.map((e) => {
    const man = readExtManifest(e.path);
    const l = live.get(path.resolve(e.path));
    const gone = !fs.existsSync(e.path);
    return {
      path: e.path,
      name: (man && man.name) || e.name || path.basename(e.path),
      version: (man && man.version) || e.version || '?',
      enabled: e.enabled !== false,
      loaded: !!l,
      missing: gone,
      // Thanh cong cu: chi hien nut khi extension DA NAP that (co id) va co
      // trang popup — id chi ton tai sau khi Electron nap thanh cong.
      id: (l && l.id) || '',
      /** chrome-extension://<id>/<popup> — rong neu chua nap hoac khong co popup. */
      popupUrl: extUrl(l, man && man.popupPage),
      actionTitle: (man && man.actionTitle) || '',
      matches: (man && man.matches) || [],
      /** data: URI cua icon. KHONG dung chrome-extension:// vi UI DevBox o
       *  origin khac se bi Chrome chan — xem iconDataUri. */
      iconUrl: iconDataUri(e.path, man && man.icon),
      // Canh bao kha nang tuong thich — UI hien de nguoi dung biet truoc.
      warnings: gone
        ? ['thư mục không còn trên đĩa — đã xoá hoặc đổi tên?']
        : man
        ? [
            // chrome.tabs va chrome.cookies DA duoc DevBox va (xem
            // ext-popup-preload.cjs) nen khong canh bao nua — chi noi ro pham vi.
            man.wantsTabs && 'dùng chrome.tabs — DevBox chỉ trả về TAB ĐANG XEM, không thấy các tab khác',
            man.wantsWebRequest && 'dùng webRequest/declarativeNetRequest — KHÔNG có, phần chặn/sửa request sẽ không chạy',
            man.hasAction && !man.popupPage && 'có nút trên thanh công cụ nhưng không khai popup — bấm sẽ không ra gì',
            !man.hasContentScripts && !man.popupPage && 'không có content script lẫn popup — nhiều khả năng không làm gì',
          ].filter(Boolean)
        : ['không đọc được manifest.json'],
    };
  });
  return { ok: true, items, dir: extDir(), sessions: browserSessions.size };
});

/** Mo hop thoai chon thu muc extension. Tra ve { ok, path } hoac { ok:false }. */
ipcMain.handle('browserExt:pickDir', async () => {
  try {
    fs.mkdirSync(extDir(), { recursive: true });
    // KHONG truyen cua so cha. Goi showOpenDialog(win, ...) gan hop thoai
    // modal VAO cua so — ma luc nay panel extension dang mo de <webview>
    // native giu input, hop thoai bi ket phia sau va khong bam duoc gi.
    // Dialog dung mot minh thi noi len tren, thao tac binh thuong.
    const r = await dialog.showOpenDialog({
      title: 'Chọn thư mục extension (thư mục chứa manifest.json)',
      properties: ['openDirectory'],
      defaultPath: extDir(),
    });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    return { ok: true, path: r.filePaths[0] };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

/** Them mot thu muc extension vao registry va nap ngay vao cac session dang song. */
ipcMain.handle('browserExt:add', async (_evt, dirPath) => {
  if (typeof dirPath !== 'string' || !dirPath) return { ok: false, error: 'thiếu đường dẫn' };
  const abs = path.resolve(dirPath);
  const man = readExtManifest(abs);
  if (!man) return { ok: false, error: 'Thư mục không có manifest.json hợp lệ. Nếu đây là file .crx, hãy giải nén ra thư mục trước.' };

  const reg = readExtRegistry();
  if (reg.some((e) => path.resolve(e.path) === abs)) return { ok: false, error: 'Extension này đã có trong danh sách.' };

  const entry = { path: abs, name: man.name, version: man.version, enabled: true };
  reg.push(entry);
  if (!writeExtRegistry(reg)) return { ok: false, error: 'không ghi được extensions.json' };

  // Nap nong vao cac session browser dang mo. Session mo sau se tu nap trong
  // configurePartition.
  let loadErr = null;
  for (const ses of browserSessions) {
    const r = await loadExtInto(ses, entry);
    if (!r.ok) loadErr = r.error;
  }
  log('ExtAdded', `${man.name} ${man.version} · ${abs}`);
  return { ok: true, warning: loadErr, needsRestart: browserSessions.size === 0 };
});

/** Bat/tat mot extension. Tat = go khoi session ngay; bat = nap lai ngay. */
ipcMain.handle('browserExt:toggle', async (_evt, dirPath, enabled) => {
  if (typeof dirPath !== 'string' || !dirPath) return { ok: false, error: 'thiếu đường dẫn' };
  const abs = path.resolve(dirPath);
  const reg = readExtRegistry();
  const entry = reg.find((e) => path.resolve(e.path) === abs);
  if (!entry) return { ok: false, error: 'không có trong danh sách' };

  entry.enabled = !!enabled;
  if (!writeExtRegistry(reg)) return { ok: false, error: 'không ghi được extensions.json' };

  if (entry.enabled) {
    let loadErr = null;
    for (const ses of browserSessions) {
      const r = await loadExtInto(ses, entry);
      if (!r.ok) loadErr = r.error;
    }
    log('ExtEnabled', abs);
    return { ok: true, warning: loadErr };
  }
  unloadExtEverywhere(abs);
  log('ExtDisabled', abs);
  return { ok: true };
});

/** Xoa khoi danh sach (KHONG xoa thu muc tren dia — do la file cua nguoi dung). */
ipcMain.handle('browserExt:remove', (_evt, dirPath) => {
  if (typeof dirPath !== 'string' || !dirPath) return { ok: false, error: 'thiếu đường dẫn' };
  const abs = path.resolve(dirPath);
  const reg = readExtRegistry().filter((e) => path.resolve(e.path) !== abs);
  if (!writeExtRegistry(reg)) return { ok: false, error: 'không ghi được extensions.json' };
  unloadExtEverywhere(abs);
  log('ExtRemoved', abs);
  return { ok: true };
});

/** Nap lai tat ca extension dang bat — dung sau khi sua code extension. */
ipcMain.handle('browserExt:reload', async () => {
  const reg = readExtRegistry().filter((e) => e.enabled !== false);
  for (const ses of browserSessions) {
    try {
      for (const ext of ses.extensions.getAllExtensions()) ses.extensions.removeExtension(ext.id);
    } catch {
      /* bo qua */
    }
  }
  let n = 0;
  for (const ses of browserSessions) {
    for (const entry of reg) {
      if (!fs.existsSync(entry.path)) continue;
      const r = await loadExtInto(ses, entry);
      if (r.ok) n++;
    }
  }
  log('ExtReloaded', `${n} lần nạp trên ${browserSessions.size} session`);
  return { ok: true, count: n, sessions: browserSessions.size };
});

/**
 * Doc cookie cua mot partition browser — thay cho `chrome.cookies.getAll` mà
 * Electron khong cap cho extension trong <webview>.
 *
 * CHI cho partition `browser-*`. Cookie phien la toan quyen tai khoan, khong
 * mo cho moi partition — Workspace (Zalo/Telegram) co duong rieng da kiem toan
 * (`zaloapi:readCookies`), khong gop chung vao day.
 *
 * BAT BUOC co `domain`: khong cho goi rong de quet sach cookie cua moi site
 * trong profile. Extension phai noi ro no muon domain nao.
 *
 * Tra ve ca HttpOnly — do la diem khac biet duy nhat so voi `document.cookie`
 * doc trong trang, va cung la ly do handler nay ton tai.
 */
ipcMain.handle('browserExt:getCookies', async (_evt, partition, domain, names) => {
  const part = String(partition || '');
  if (!BROWSER_PARTITION.test(part)) {
    return { ok: false, error: 'partition khong phai browser-*' };
  }
  const dom = String(domain || '').trim().toLowerCase().replace(/^\./, '');
  // Chan ca chuoi rong lan ky tu la: domain di thang vao regex ben duoi.
  if (!dom || !/^[a-z0-9.-]+$/.test(dom)) {
    return { ok: false, error: 'domain khong hop le' };
  }
  try {
    const ses = session.fromPartition(part);
    // LAY HET roi loc — `.get({domain})` cua Electron BO SOT cookie gan o
    // subdomain (bai hoc tu zaloapi:readCookies, thieu cookie la hong ca luot).
    const raw = await ses.cookies.get({});
    const esc = dom.replace(/[.]/g, '\.');
    const re = new RegExp(`(^|\.)${esc}$`, 'i');
    const all = raw.filter((c) => re.test(String(c.domain || '').replace(/^\./, '')));

    const wanted = Array.isArray(names) && names.length ? names : null;
    const list = all
      .filter((c) => !wanted || wanted.includes(c.name))
      .map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        secure: !!c.secure,
        httpOnly: !!c.httpOnly,
        // chrome.cookies tra `expirationDate` (giay); Electron dung `expirationDate`
        // cung don vi, nhung cookie phien thi khong co truong nay.
        ...(typeof c.expirationDate === 'number' ? { expirationDate: c.expirationDate } : {}),
        session: typeof c.expirationDate !== 'number',
      }));
    log('ExtCookies', `${part} · ${dom} · ${list.length}/${raw.length}`);
    return { ok: true, cookies: list };
  } catch (err) {
    log('ExtCookiesError', `${part} · ${err && err.message}`);
    return { ok: false, error: String((err && err.message) || err) };
  }
});

/**
 * Popup extension xin dieu huong tab dang xem (chrome.tabs.update) hoac mo tab
 * moi (chrome.tabs.create).
 *
 * Popup KHONG tu dieu khien webview nao ca — no chi gui y dinh len main, main
 * phat xuong renderer, va tab Browser tu quyet dinh. Nho vay khong can dinh vi
 * guest theo partition (nhieu tab dung chung mot partition, dinh vi kieu do se
 * tro nham tab), va renderer van la noi duy nhat biet tab nao dang active.
 */
function relayFromPopup(evt, channel, url) {
  if (typeof url !== 'string' || !url) return;
  // Chi cho http/https: popup la code ben thu ba, khong de no bat app mo
  // file:// hay chrome-extension:// tuy y.
  let ok = false;
  try {
    const u = new URL(url);
    ok = u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    ok = false;
  }
  if (!ok) {
    log('ExtPopupNavBlocked', url.slice(0, 90));
    return;
  }
  // Gui len CUA SO CHUA popup, khong broadcast ra moi cua so.
  const host = BrowserWindow.fromWebContents(evt.sender)
    || BrowserWindow.getFocusedWindow()
    || BrowserWindow.getAllWindows()[0];
  if (!host || host.isDestroyed()) return;
  host.webContents.send(channel, url);
  log('ExtPopupNav', channel + ' · ' + url.slice(0, 90));
}

ipcMain.on('extPopup:navigate', (evt, url) => relayFromPopup(evt, 'browserExt:navigate', url));
ipcMain.on('extPopup:openTab', (evt, url) => relayFromPopup(evt, 'browserExt:openTab', url));

/** Mo thu muc extensions trong Explorer. */
ipcMain.handle('browserExt:openDir', () => {
  try {
    fs.mkdirSync(extDir(), { recursive: true });
    void shell.openPath(extDir());
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

// ── Cai dat tai file (nut ⚙ tren thanh tieu de) ───────────────────────────
//
// Doc/ghi hai khoa `downloadMode` + `downloadDir` cua
// userData/workspace.config.json. Ghi xong CAP NHAT LUON bien CONFIG trong bo
// nho, nen lan tai ke tiep an ngay — khong phai mo lai app. (`--ws-config` chi
// duoc bom luc dung cua so, vi vay renderer doc qua IPC nay chu khong dua vao
// anh chup `window.workspace.config`.)
//
// Chi ghi DUNG hai khoa nay va giu nguyen phan con lai cua file: nguoi dung co
// the da tu sua tay `maxActiveWorkspace`, `allowDownload`… — UI khong duoc phep
// dap mat nhung gia tri do.

ipcMain.handle('downloadPrefs:get', () => ({
  ok: true,
  mode: CONFIG.downloadMode === 'auto' ? 'auto' : 'ask',
  dir: typeof CONFIG.downloadDir === 'string' ? CONFIG.downloadDir : '',
  /** Thu muc thuc te se dung khi `dir` de trong — de UI hien cho de hieu. */
  effectiveDir: defaultDownloadDir(),
  defaultDir: app.getPath('downloads'),
}));

ipcMain.handle('downloadPrefs:set', (_evt, payload) => {
  const p = payload && typeof payload === 'object' ? payload : {};
  const next = {};
  if (p.mode === 'ask' || p.mode === 'auto') next.downloadMode = p.mode;
  if (typeof p.dir === 'string') {
    const dir = p.dir.trim();
    // Thu muc khong ton tai thi tu choi thay vi luu mot duong dan chet roi de
    // hop thoai Save mo vao cho khong co.
    if (dir && !fs.existsSync(dir)) return { ok: false, error: 'thư mục không tồn tại' };
    next.downloadDir = dir;
  }
  if (!Object.keys(next).length) return { ok: false, error: 'không có gì để lưu' };

  try {
    const file = configFile();
    let raw = {};
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
    } catch {
      /* chua co file / file hong — ghi moi */
    }
    // File co the o dang { workspace: {...} } hoac phang — giu dung dang cu.
    const nested = raw && typeof raw === 'object' && raw.workspace && typeof raw.workspace === 'object';
    if (nested) raw.workspace = { ...raw.workspace, ...next };
    else raw = { ...raw, ...next };
    fs.writeFileSync(file, JSON.stringify(raw, null, 2), 'utf8');

    CONFIG = { ...CONFIG, ...next };
    log('DownloadPrefsSaved', `${CONFIG.downloadMode} · ${CONFIG.downloadDir || '(Downloads)'}`);
    return {
      ok: true,
      mode: CONFIG.downloadMode,
      dir: CONFIG.downloadDir,
      effectiveDir: defaultDownloadDir(),
    };
  } catch (err) {
    log('DownloadPrefsError', err && err.message);
    return { ok: false, error: String((err && err.message) || err) };
  }
});

ipcMain.handle('downloadPrefs:pickDir', async () => {
  try {
    // Khong truyen cua so cha — cung ly do nhu browserExt:pickDir (bang cai dat
    // mo tren <webview> native thi hop thoai modal bi ket phia sau).
    const r = await dialog.showOpenDialog({
      title: 'Chọn thư mục lưu file tải về',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: defaultDownloadDir(),
    });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    return { ok: true, path: r.filePaths[0] };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

/** Mo thu muc dang duoc dung de tai file. */
ipcMain.handle('downloadPrefs:openDir', () => {
  try {
    const dir = defaultDownloadDir();
    fs.mkdirSync(dir, { recursive: true });
    void shell.openPath(dir);
    return { ok: true, path: dir };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

// Full log history for the renderer's Console drawer (it then subscribes to
// the `desktop:log` push stream for live lines).
ipcMain.handle('desktop:getLogs', () => logBuffer);

/**
 * Khởi động lại app sau khi nút "Cập nhật" kéo code mới về.
 *
 * PHẢI BUỘC GIẾT server Next — đây là chỗ dễ sai nhất của cả tính năng.
 * stopDevServer() bình thường GIỮ server sống khi còn phiên terminal (để đóng
 * app mà phiên không mất). Nhưng ở đây mục đích ngược lại: ta khởi động lại
 * CHÍNH VÌ code đã đổi. Server cũ còn sống thì lần mở sau ensureServer()
 * probe thấy :3000 có người trả lời và dùng lại nó — app "mới" chạy y nguyên
 * code cũ, người dùng bấm cập nhật xong không thấy gì đổi.
 *
 * Ở chế độ production, lần mở sau ensureServer() còn thấy fingerprint file
 * nguồn local đã lệch khỏi build-info.json (pull vừa đổi file) nên tự
 * `next build` lại trước khi `next start` — nút Cập nhật vì thế không phải
 * biết gì về build.
 *
 * Đánh đổi: các phiên terminal đang mở sẽ mất. Đúng, và renderer đã cảnh báo
 * trước khi gọi tới đây.
 */
/**
 * "Hard reload" — nut trong app, de khi sua code ma man hinh khong doi thi loai
 * bo han gia thuyet "dang an cache cu" thay vi ngoi doan.
 *
 * Xoa theo dung thu tu tu ngoai vao trong:
 *   1. HTTP cache + storage cua session UI (chunk JS/CSS cu cua Next)
 *   2. `.next` tren dia — cache BUILD phia server. Renderer khong the tu xoa
 *      cai nay, phai o main process. `wipeBuild` mac dinh TAT vi xoa xong lan
 *      nap dau mat ~10-30s bien dich lai.
 *   3. localStorage cua app (tuy chon) — noi giu cac co giao dien nhu bt:marks
 *
 * `.next` dang bi tien trinh `next dev` mo, nen xoa thang se EBUSY tren Windows.
 * Phai dung server truoc, xoa, roi de lan reload sau spawn lai — dung duong ma
 * desktop:relaunch da di.
 */
/**
 * POST JSON toi Next server bang HTTP cua NODE — khong phai fetch cua renderer.
 *
 * BAT BUOC di duong nay cho buoc sao luu preset: renderer chi co 6 socket
 * HTTP/1.1 toi moi host (gioi han cua Chromium), va o may dung nhieu terminal
 * thi SSE /api/term/:id + automation watch chiem SACH 6 slot do. fetch tu
 * renderer khi ay XEP HANG VO HAN — do la ly do nut "Nap lai sach" tung treo
 * o "Đang dọn…" mai mai du server van tra loi curl trong 11ms. Node http o
 * main process co pool rieng, khong dinh gioi han cua renderer.
 */
function requestViaNode(method, url, body, timeoutMs) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const headers = {};
    let payload;
    if (body !== undefined && body !== null) {
      payload = typeof body === 'string' ? body : JSON.stringify(body);
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(payload);
    }
    const req = require('http').request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('timeout', () => { req.destroy(new Error(`không phản hồi sau ${timeoutMs}ms`)); });
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
    req.end(payload);
  });
}

function postJsonViaNode(url, body, timeoutMs) {
  return requestViaNode('POST', url, body, timeoutMs);
}

// Cầu fetch tổng quát cho các panel dữ liệu (Redis/Kafka/…): renderer gọi API
// qua ĐÂY thay vì fetch trực tiếp, để không xếp hàng sau SSE terminal +
// automation trong pool 6 socket (xem postJsonViaNode). Khoá chặt: chỉ nhận
// đường dẫn /api/* trên chính APP_URL — renderer không sai khiến main process
// gọi host tuỳ ý được.
const API_FETCH_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE']);
ipcMain.handle('desktop:apiFetch', (_evt, opts) => {
  const p = opts && typeof opts.path === 'string' ? opts.path : '';
  const method = opts && typeof opts.method === 'string' ? opts.method.toUpperCase() : 'GET';
  if (!p.startsWith('/api/')) return { ok: false, error: 'chỉ nhận đường dẫn /api/*' };
  if (!API_FETCH_METHODS.has(method)) return { ok: false, error: `method ${method} không được phép` };
  const timeoutMs = Math.min(Math.max(Number(opts && opts.timeoutMs) || 30000, 1000), 120000);
  const body = opts && typeof opts.body === 'string' ? opts.body : undefined;
  return requestViaNode(method, `${APP_URL}${p}`, body, timeoutMs);
});

ipcMain.handle('desktop:hardReload', async (_evt, opts) => {
  const wipeBuild = !!(opts && opts.wipeBuild);
  const cleared = [];
  try {
    // 0. SAO LUU preset truoc khi renderer don dep — du lieu do renderer gom
    //    tu localStorage va gui kem, vi chinh no thi khong the tu POST: pool
    //    6 ket noi cua no dang bi SSE terminal + automation chiem het (xem
    //    postJsonViaNode). Gui khong duoc thi HUY toan bo — thu tu uu tien
    //    giong /api/presets: khong bao gio don khi chua chac du lieu an toan.
    const presets = Array.isArray(opts && opts.presets) ? opts.presets : [];
    for (const p of presets) {
      if (!p || typeof p.kind !== 'string' || !Array.isArray(p.list) || p.list.length === 0) continue;
      const r = await postJsonViaNode(`${APP_URL}/api/presets`, { kind: p.kind, list: p.list }, 8000);
      if (!r.ok) {
        log('HardReloadError', `sao luu preset ${p.kind} that bai: ${r.error || 'HTTP ' + r.status}`);
        return {
          ok: false,
          error: `Chưa sao lưu được nút tìm nhanh (${p.kind}) — huỷ dọn để không mất dữ liệu. Thử lại sau.`,
          cleared,
        };
      }
    }
    if (presets.length > 0) cleared.push('presets-backed-up');

    // 1. Cache cua session UI chinh.
    const ses = session.defaultSession;
    await ses.clearCache();
    await ses.clearCodeCaches({});
    cleared.push('http-cache');

    // 2. Cache build tren dia. Chi khi duoc yeu cau ro rang.
    //
    // Xoa .next thi PHAI khoi dong lai ca app, khong phai chi reload trang:
    //   · `next dev` dang mo file trong .next → tren Windows xoa thang la EBUSY,
    //     bat buoc giet server truoc.
    //   · giet roi thi khong con backend; reload trang se ra man hinh loi. Duong
    //     dung la relaunch, va desktop:relaunch da lam san viec do.
    // Nen o day chi giet + xoa, roi bao renderer goi relaunch.
    if (wipeBuild) {
      const appPath = app.getAppPath();
      // Dev ghi .next-dev, Prod ghi .next (next.config.js) — chỉ xoá thư mục của
      // chế độ đang chạy, khỏi bắt Prod build lại vô cớ khi chỉ cache dev hỏng.
      // Không rõ chế độ (server ngoài) thì xoá cả hai.
      const dirNames = runningServerMode === 'prod' ? ['.next']
        : runningServerMode === 'dev' || runningServerMode === 'turbo' ? ['.next-dev']
          : ['.next', '.next-dev'];

      // stopDevServer() CO CHU Y GIU server song khi con phien terminal — luc do
      // .next van bi giu va xoa se that bai. Noi ro thay vi de nguoi dung bam
      // xong tuong da don sach.
      if (liveTerminals > 0) {
        return {
          ok: false,
          error: `Con ${liveTerminals} phien terminal dang chay nen next dev phai song, khong xoa duoc .next. Dong terminal roi thu lai.`,
          cleared,
        };
      }

      try { stopDevServer(); } catch { /* chua chay thi thoi */ }
      for (const name of dirNames) {
        try {
          await fs.promises.rm(path.join(appPath, name), { recursive: true, force: true });
          cleared.push(name);
          log('HardReload', `da xoa ${name} — se khoi dong lai app va bien dich lai (~10-30s)`);
        } catch (err) {
          log('HardReloadError', `${name}: ${err && err.message}`);
          return { ok: false, error: `Khong xoa duoc ${name}: ${err && err.message}`, cleared };
        }
      }
    }

    log('HardReload', `da don: ${cleared.join(', ')}`);
    return { ok: true, cleared, needsRelaunch: wipeBuild };
  } catch (err) {
    log('HardReloadError', err && err.message);
    return { ok: false, error: err && err.message, cleared };
  }
});

function serverModeInfo() {
  return {
    saved: savedServerMode() || 'prod',
    wanted: wantedServerMode(),
    running: runningServerMode,
    envForced: envServerMode(),
    buildFailedAt,
  };
}

ipcMain.handle('desktop:getServerMode', () => serverModeInfo());

ipcMain.handle('desktop:setServerMode', (_evt, mode) => {
  if (!SERVER_MODES.includes(mode)) return { ok: false, error: `chế độ không hợp lệ: ${mode}`, ...serverModeInfo() };
  try {
    fs.mkdirSync(path.dirname(serverModeFile()), { recursive: true });
    fs.writeFileSync(serverModeFile(), JSON.stringify({ mode, at: Date.now() }), 'utf8');
    log('ServerModeSaved', `lần khởi động sau chạy ${mode}`);
    return { ok: true, ...serverModeInfo() };
  } catch (err) {
    return { ok: false, error: (err && err.message) || 'không ghi được', ...serverModeInfo() };
  }
});

ipcMain.handle('desktop:relaunch', () => {
  log('RelaunchRequested', 'cập nhật xong → khởi động lại app');
  try {
    const pid = devServer && !devServer.killed ? devServer.pid : adoptedPid;
    if (pid) killDevServerTree(pid, devServer);
    devServer = null;
    adoptedPid = 0;

    // relaunch() xếp lịch mở tiến trình mới SAU khi tiến trình này thoát hẳn.
    // Giữ nguyên argv để mọi cờ (--ws-config…) và đường dẫn app không đổi.
    app.relaunch();
    app.quit();
    return { ok: true };
  } catch (err) {
    log('RelaunchError', err && err.message);
    return { ok: false, error: (err && err.message) || 'không khởi động lại được' };
  }
});

// ── Terminal: cửa sổ rời ───────────────────────────────────────────────────
//
// Tab Terminal có hai chế độ mở: chạy ngay trong app, hoặc mở ra CỬA SỔ RIÊNG.
// Chỗ này lo chế độ thứ hai.
//
// Cửa sổ rời chỉ là một BrowserWindow nạp /terminal/<id> — tức là một MÀN HÌNH
// gắn vào phiên đã có trên Next server, không phải là nơi chứa phiên. Nhờ vậy:
//
//   • đóng cửa sổ  → chỉ ngắt SSE, shell vẫn chạy
//   • cửa sổ crash → y hệt, phiên còn nguyên
//   • app văng     → phiên vẫn sống miễn là Next server còn (xem stopDevServer)
//
// Mở lại cửa sổ cho cùng một id thì FOCUS cửa sổ đang có chứ không tạo cái
// thứ hai — hai màn hình cùng nhìn một shell là rối và gõ phím sẽ lẫn nhau.
const termWindows = new Map(); // id phiên → BrowserWindow

ipcMain.handle('workspace:openTerminalWindow', (_evt, payload) => {
  const id = payload && typeof payload.id === 'string' ? payload.id : '';
  // id là uuid do server sinh — chặn mọi thứ khác để không nạp URL tuỳ ý.
  if (!/^[0-9a-f-]{36}$/i.test(id)) return { ok: false, error: 'id phiên không hợp lệ' };

  const existing = termWindows.get(id);
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.focus();
    return { ok: true, focused: true };
  }

  const title = payload && typeof payload.title === 'string' ? payload.title : 'Terminal';
  try {
    const win = new BrowserWindow({
      width: 980,
      height: 620,
      title: `${title} — VHS Terminal`,
      backgroundColor: '#1E1F22',
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        additionalArguments: ['--ws-config=' + JSON.stringify(CONFIG)],
        devTools: true,
      },
    });
    // Cửa sổ terminal không cần menu — F11/F12 vẫn dùng được qua phím tắt.
    win.setMenuBarVisibility(false);
    // Link bấm trong terminal (URL trong output) → mở bằng trình duyệt ngoài,
    // đừng biến cửa sổ terminal thành trình duyệt.
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    win.on('closed', () => termWindows.delete(id));

    termWindows.set(id, win);
    void win.loadURL(`${APP_URL}/terminal/${id}`);
    log('TerminalWindow', `${id} — ${title}`);
    return { ok: true };
  } catch (err) {
    log('TerminalWindowError', err && err.message);
    return { ok: false, error: (err && err.message) || 'không mở được cửa sổ' };
  }
});

// ── Một app duy nhất ───────────────────────────────────────────────────────
//
// BẮT BUỘC từ khi có "Open with": mỗi lần bấm mở file, Windows chạy lại lệnh
// đã đăng ký, tức là một tiến trình Electron MỚI. Không có khoá này thì mỗi
// file mở ra một app riêng, mỗi app lại ensureDevServer() tranh cổng 3000 —
// cái sau thấy cổng bận, hai cửa sổ cùng trỏ vào một dev server, đóng cái này
// thì stopDevServer() giết luôn server của cái kia.
//
// Instance thứ hai chết ngay lập tức, nhưng trước khi chết Electron chuyển
// argv của nó sang instance đang giữ khoá qua 'second-instance' — nhờ đó cú
// bấm "mở file" vẫn tới đích, chỉ là do app đang chạy thực hiện.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_evt, argv) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win && !win.isDestroyed()) {
      // Người dùng vừa bấm mở file → họ mong thấy app ngay, kể cả khi nó đang
      // thu nhỏ hoặc nằm dưới cửa sổ Explorer.
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
    dispatchOpenFile(fileFromArgv(argv));
  });

  app.whenReady().then(async () => {
    CONFIG = loadConfig();
    // Cửa sổ chính (UI DevBox) chạy trên session mặc định — download từ đó
    // (vd nút ⬇ tab Google) cũng phải đi qua policy tự-lưu, không dialog native.
    wireDownloadPolicy(session.defaultSession, 'default');
    purgeDownloadStage();
    // Nhặt file NGAY từ argv gốc: khởi động nguội bằng cách bấm vào file thì
    // đường dẫn nằm ở đây, và phải giữ trước khi ensureDevServer() ngốn mất
    // vài chục giây. createWindow() sẽ bắn nó đi lúc trang nạp xong.
    pendingOpenFile = fileFromArgv(process.argv);
    if (pendingOpenFile) log('OpenFileQueued', pendingOpenFile);
    // Cửa sổ mở TRƯỚC khi lo server: ensureServer() giờ có thể phải `next
    // build` vài phút, mà người dùng vừa bấm icon thì phải thấy ngay một cái
    // gì đó (splash của loadAppWithRetry) chứ không phải một app "không lên".
    createWindow();
    await ensureServerGuarded(); // build (nếu cần) + start server khi :3000 chưa có ai
    log('ServerReady', `chế độ ${runningServerMode || '?'}`);
    startServerWatchdog();
    // Theo dõi số phiên terminal đang sống — stopDevServer() đọc con số này để
    // quyết định có được phép tắt server lúc thoát app hay không.
    startTerminalPoll();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

// macOS đưa file vào app qua sự kiện riêng chứ không qua argv. DevBox chạy
// Windows là chính, nhưng nối vào đây thì mở file trên Mac cũng chạy sẵn.
app.on('open-file', (evt, filePath) => {
  evt.preventDefault();
  const ext = path.extname(filePath).toLowerCase();
  if (OPENABLE_EXTS.has(ext)) dispatchOpenFile(path.resolve(filePath));
});

// Make sure the dev server we started doesn't outlive the app.
app.on('before-quit', stopDevServer);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
