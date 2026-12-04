// Chuyển một repo sang thư mục khác — cho trường hợp clone/đặt NHẦM project.
//
// Dời NGUYÊN thư mục repo (kể cả .git, branch local, stash, thay đổi chưa
// commit) sang `<thư mục đích>/<tên folder>`. Không đụng gì tới git: repo vẫn
// trỏ cùng remote, chỉ đổi chỗ trên đĩa. Cùng ổ → fs.rename (tức thì). Khác ổ
// (EXDEV) → copy rồi xoá bản cũ.
//
// AN TOÀN — tool local một người dùng (xem lib/gitProjects), nhưng thao tác này
// xoá thư mục nguồn nên chặn cứng các ca dễ phá:
//   - repo CHÍNH LÀ root của một project: dời nó là project trỏ vào chỗ trống —
//     việc đó phải làm bằng "sửa đường dẫn project" trong Quản lý.
//   - repo chứa thư mục app đang chạy (dev-box tự dời chính nó).
//   - thư mục đích nằm BÊN TRONG repo, hoặc đích đã tồn tại (không ghi đè).

import { promises as fs } from 'fs';
import path from 'path';
import { remoteUrl } from './gitCore';
import { listProjects, validateRoot, type GitProject } from './gitProjects';
import { readManifest, recordRepo, removeRepoFromManifest } from './gitManifest';

export interface MoveRepoResult {
  from: string;
  to: string;
  /** Tên folder (giữ nguyên khi dời). */
  name: string;
  /** Khác ổ đĩa → đã copy rồi xoá bản cũ thay vì rename. */
  copied: boolean;
  /** Project đích khi thư mục đích đúng là root của một project, ngược lại null. */
  targetProjectId: string | null;
  /** Copy xong nhưng không xoá được bản cũ (file đang bị khoá) — cần xoá tay. */
  leftover: string | null;
}

function inside(child: string, parent: string): boolean {
  const p = parent.endsWith(path.sep) ? parent : parent + path.sep;
  return child === parent || child.startsWith(p);
}

/** So đường dẫn không phân biệt hoa thường trên Windows. */
function norm(p: string): string {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function lockedHint(e: NodeJS.ErrnoException): string {
  if (e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES') {
    return ' — có file trong repo đang bị chương trình khác mở (VS Code, terminal, IDE…). Đóng chúng rồi thử lại.';
  }
  return '';
}

/**
 * Dời `repo` (đã qua authorizeRepo) vào thư mục `targetParent`.
 * `targetParent` là thư mục CHA: repo nằm ở `<targetParent>/<basename(repo)>`.
 */
export async function moveRepo(repo: string, targetParentRaw: unknown): Promise<MoveRepoResult> {
  const from = path.resolve(repo);
  const name = path.basename(from);
  const targetParent = await validateRoot(targetParentRaw);
  const to = path.join(targetParent, name);

  const { projects } = await listProjects();
  if (projects.some((p) => norm(p.root) === norm(from))) {
    throw new Error(
      'repo này chính là thư mục gốc của một project — muốn đổi chỗ thì dời thư mục bằng tay rồi sửa đường dẫn project trong Quản lý.',
    );
  }
  if (inside(norm(process.cwd()), norm(from))) {
    throw new Error('không chuyển được repo đang chứa chính app DevBox đang chạy.');
  }
  if (inside(norm(targetParent), norm(from))) {
    throw new Error('thư mục đích nằm bên trong chính repo này.');
  }
  if (norm(to) === norm(from)) throw new Error('repo đã ở đúng thư mục này rồi.');
  try {
    await fs.access(to);
    throw Object.assign(new Error(`đích đã có thư mục ${to} — đổi tên hoặc xoá nó trước.`), { exists: true });
  } catch (e) {
    if ((e as { exists?: boolean }).exists) throw e;
    /* chưa có — tốt */
  }

  // Lấy remote + vị trí trong manifest TRƯỚC khi dời (sau khi dời đường cũ mất).
  const url = (await remoteUrl(from)) ?? '';
  const source = owningProject(projects, from);

  let copied = false;
  let leftover: string | null = null;
  try {
    await fs.rename(from, to);
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code !== 'EXDEV') throw new Error(`không dời được thư mục: ${err.message}${lockedHint(err)}`);
    // Khác ổ đĩa: copy toàn bộ rồi mới xoá bản cũ. Copy lỗi giữa chừng → dọn
    // bản dở ở đích, bản gốc còn nguyên.
    try {
      await fs.cp(from, to, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
    } catch (ce) {
      await fs.rm(to, { recursive: true, force: true }).catch(() => {});
      const cerr = ce as NodeJS.ErrnoException;
      throw new Error(`copy sang ổ khác thất bại, repo gốc còn nguyên: ${cerr.message}${lockedHint(cerr)}`);
    }
    copied = true;
    try {
      await fs.rm(from, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      leftover = from;
    }
  }

  // Manifest (file được commit): bỏ khỏi project cũ, ghi vào project mới nếu
  // đích là root của một project. Lỗi ở đây không được làm hỏng kết quả dời.
  const target = projects.find((p) => norm(p.root) === norm(targetParent)) ?? null;
  try {
    if (source) {
      const rel = path.relative(source.root, from).split(path.sep).join('/');
      const manifest = await readManifest();
      if (manifest.some((p) => p.name === source.name && p.repos.some((r) => r.path === rel))) {
        await removeRepoFromManifest(source.name, rel);
      }
    }
    if (target) await recordRepo(target.name, name, url);
  } catch {
    /* manifest lệch thì bấm Đồng bộ manifest là xong */
  }

  return { from, to, name, copied, targetProjectId: target?.id ?? null, leftover };
}

/** Project có root sâu nhất chứa `repo` (project lồng nhau → chọn cái gần nhất). */
function owningProject(projects: GitProject[], repo: string): GitProject | null {
  let best: GitProject | null = null;
  for (const p of projects) {
    if (inside(norm(repo), norm(p.root)) && (!best || p.root.length > best.root.length)) best = p;
  }
  return best;
}
