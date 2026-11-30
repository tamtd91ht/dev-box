// .doc (Word 97–2003, nhị phân OLE) cho trình soạn thảo Word — server-only.
//
// Trình soạn thảo chỉ hiểu .docx (zip + XML), nên .doc đi vòng qua một bộ chuyển đổi CÓ SẴN trên máy:
//   1. Microsoft Word (COM, qua PowerShell)  — trung thực nhất, chiều về .doc cũng do chính Word ghi.
//   2. LibreOffice (soffice --headless)       — khi máy không có Word.
//   3. Không có cả hai → chỉ ĐỌC CHỮ (word-extractor), không lưu được — người dùng được báo rõ.
//
// Mở:  .doc ──chuyển──▶ .docx (bộ nhớ đệm trong thư mục tạm, khoá theo đường dẫn + mtime + size)
// Lưu: .docx đệm ──phát lại op log──▶ .docx mới ──chuyển──▶ .doc ──ghi đè nguyên tử──▶ file gốc
// Nên client không cần biết gì: vẫn gửi đúng path .doc, đúng mtime của .doc.
//
// Chạy trong tiến trình con (powershell / soffice) — không chặn server Next.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { OfficeTarget } from './officeFiles';

export type LegacyVia = 'word' | 'libreoffice' | 'text';

const CONVERT_TIMEOUT_MS = 120_000;
const CACHE_DIR = path.join(os.tmpdir(), 'devbox-doc-cache');

// ── dò bộ chuyển đổi ─────────────────────────────────────────────────────────

let viaProbe: Promise<LegacyVia> | null = null;

/** Bộ chuyển đổi dùng được trên máy này (dò một lần mỗi phiên server). */
export function legacyConverter(): Promise<LegacyVia> {
  if (!viaProbe) {
    viaProbe = (async () => {
      if (process.platform === 'win32' && (await hasWordCom())) return 'word';
      if (sofficePath()) return 'libreoffice';
      return 'text';
    })();
  }
  return viaProbe;
}

function hasWordCom(): Promise<boolean> {
  // Chỉ hỏi registry xem ProgID có đăng ký không — không khởi động Word.
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "if ([type]::GetTypeFromProgID('Word.Application')) { 'yes' } else { 'no' }"], {}, 15_000)
    .then((out) => out.trim() === 'yes', () => false);
}

function sofficePath(): string | null {
  const cands = process.platform === 'win32'
    ? [
      path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'LibreOffice', 'program', 'soffice.exe'),
      path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'LibreOffice', 'program', 'soffice.exe'),
    ]
    : ['/usr/bin/soffice', '/usr/local/bin/soffice', '/Applications/LibreOffice.app/Contents/MacOS/soffice'];
  return cands.find((p) => existsSync(p)) ?? null;
}

// ── chuyển đổi ───────────────────────────────────────────────────────────────

// Đường dẫn đi qua biến môi trường, không ghép vào chuỗi lệnh → không lo thoát ký tự.
// • AutomationSecurity = 3 (ForceDisable): macro AutoOpen trong .doc KHÔNG được chạy.
// • PasswordDocument giả: file có mật khẩu thì báo lỗi ngay thay vì treo ở hộp thoại hỏi mật khẩu.
// • Word có thể gắn vào phiên Word người dùng đang mở → chỉ Quit khi không còn tài liệu nào của họ,
//   và trả lại DisplayAlerts / AutomationSecurity như cũ.
const WORD_PS = String.raw`
$ErrorActionPreference = 'Stop'
$w = $null; $d = $null
try {
  $w = New-Object -ComObject Word.Application
  $oldAlerts = $w.DisplayAlerts; $oldSec = $w.AutomationSecurity
  $w.DisplayAlerts = 0
  $w.AutomationSecurity = 3
  try {
    # Word 2016 qua PowerShell 5.1 đòi tham số kiểu [ref].
    $src = [string]$env:DEVBOX_SRC; $dst = [string]$env:DEVBOX_DST; $fmt = [int]$env:DEVBOX_FMT
    $no = $false; $yes = $true; $pw = '__devbox_no_password__'
    $d = $w.Documents.Open([ref]$src, [ref]$no, [ref]$yes, [ref]$no, [ref]$pw)
    $d.SaveAs2([ref]$dst, [ref]$fmt)
  } finally {
    $dont = 0
    if ($d) { $d.Close([ref]$dont) | Out-Null }
    $w.DisplayAlerts = $oldAlerts; $w.AutomationSecurity = $oldSec
  }
} finally {
  $dont = 0
  if ($w -and $w.Documents.Count -eq 0) { $w.Quit([ref]$dont) | Out-Null }
  if ($w) { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($w) }
}
'ok'
`;

const WD_FORMAT = { docx: 16, doc: 0 } as const;

async function convert(src: string, to: 'docx' | 'doc', via: LegacyVia): Promise<Buffer> {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'devbox-doc-'));
  try {
    if (via === 'word') {
      const dst = path.join(work, `out.${to}`);
      try {
        await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WORD_PS], {
          DEVBOX_SRC: src, DEVBOX_DST: dst, DEVBOX_FMT: String(WD_FORMAT[to]),
        });
      } catch (e) {
        throw new Error(`Microsoft Word không chuyển được file: ${wordError(e)}`);
      }
      return await fs.readFile(dst);
    }
    if (via === 'libreoffice') {
      const soffice = sofficePath();
      if (!soffice) throw new Error('Không tìm thấy LibreOffice.');
      // Hồ sơ riêng — không đụng (và không bị khoá bởi) LibreOffice người dùng đang mở.
      const profile = 'file:///' + path.join(work, 'profile').replace(/\\/g, '/');
      const filter = to === 'doc' ? 'doc:MS Word 97' : 'docx:MS Word 2007 XML';
      await run(soffice, [`-env:UserInstallation=${profile}`, '--headless', '--norestore',
        '--convert-to', filter, '--outdir', work, src], {});
      const out = path.join(work, `${path.parse(src).name}.${to}`);
      if (!existsSync(out)) throw new Error('LibreOffice không tạo ra file kết quả.');
      return await fs.readFile(out);
    }
    throw new Error('Máy chưa có Microsoft Word hoặc LibreOffice để chuyển đổi file .doc.');
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

function wordError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/password|mật khẩu/i.test(msg)) return 'file có mật khẩu — mở bằng Word, bỏ mật khẩu rồi thử lại.';
  const line = msg.split(/\r?\n/).map((s) => s.trim()).find((s) => s && !/^(At |\+|CategoryInfo|FullyQualifiedErrorId)/.test(s));
  return (line ?? msg).slice(0, 300);
}

// ── mở / lưu ─────────────────────────────────────────────────────────────────

function cacheFile(t: OfficeTarget): string {
  const key = createHash('sha1').update(`${t.abs.toLowerCase()}|${t.mtimeMs}|${t.sizeBytes}`).digest('hex');
  return path.join(CACHE_DIR, `${key}.docx`);
}

/**
 * Nội dung .docx tương ứng với file .doc (chuyển một lần, sau đó lấy từ bộ nhớ đệm cho tới khi file đổi).
 * Trả null khi máy không có bộ chuyển đổi — người gọi tự rơi về chế độ chỉ đọc chữ.
 */
export async function docAsDocx(t: OfficeTarget): Promise<{ buf: Buffer; via: LegacyVia } | null> {
  const via = await legacyConverter();
  if (via === 'text') return null;
  const cached = cacheFile(t);
  try {
    return { buf: await fs.readFile(cached), via };
  } catch { /* chưa có */ }
  const buf = await convert(t.abs, 'docx', via);
  await fs.mkdir(CACHE_DIR, { recursive: true });
  await pruneCache();
  await fs.writeFile(cached, buf);
  return { buf, via };
}

/** .docx (đã sửa) → byte .doc để ghi đè file gốc. */
export async function docxAsDoc(docx: Buffer): Promise<Buffer> {
  const via = await legacyConverter();
  if (via === 'text') {
    throw new Error('Lưu file .doc cần Microsoft Word hoặc LibreOffice trên máy.');
  }
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'devbox-docx-'));
  try {
    const src = path.join(work, 'edited.docx');
    await fs.writeFile(src, docx);
    return await convert(src, 'doc', via);
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

/** Sau khi lưu, ghi sẵn bản .docx mới vào đệm cho mtime mới — lần mở / lưu kế tiếp không phải chuyển lại. */
export async function primeDocCache(t: OfficeTarget, docx: Buffer): Promise<void> {
  try {
    await fs.mkdir(CACHE_DIR, { recursive: true });
    await fs.writeFile(cacheFile(t), docx);
  } catch { /* chỉ là đệm */ }
}

/** Đệm chỉ giữ 40 file mới nhất. */
async function pruneCache(): Promise<void> {
  try {
    const names = (await fs.readdir(CACHE_DIR)).filter((n) => n.endsWith('.docx'));
    if (names.length < 40) return;
    const stats = await Promise.all(names.map(async (n) => ({ n, m: (await fs.stat(path.join(CACHE_DIR, n))).mtimeMs })));
    stats.sort((a, b) => b.m - a.m);
    await Promise.all(stats.slice(39).map((s) => fs.rm(path.join(CACHE_DIR, s.n), { force: true })));
  } catch { /* bỏ qua */ }
}

/** Chế độ dự phòng: chỉ lấy chữ, mỗi dòng một đoạn. */
export async function docPlainParagraphs(abs: string): Promise<string[]> {
  const { default: WordExtractor } = await import('word-extractor');
  const body = (await new WordExtractor().extract(await fs.readFile(abs))).getBody();
  return body.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n');
}

// ── tiện ích ─────────────────────────────────────────────────────────────────

function run(cmd: string, args: string[], env: Record<string, string>, timeout = CONVERT_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { env: { ...process.env, ...env }, timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || stdout || '').trim();
          reject(new Error(err.killed ? `quá thời gian ${Math.round(timeout / 1000)} giây` : detail || err.message));
        } else resolve(String(stdout));
      });
  });
}
