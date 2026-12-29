import fs from 'node:fs';
import path from 'node:path';

export interface CacheCleanupResult {
  deletedFiles: number;
  deletedDirs: number;
  freedBytes: number;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * 计算距离下一个本地时间 HH:mm:00.000 的毫秒数。
 * 如果今天的 HH:mm 已过或正好等于当前时间，则指向明天的 HH:mm。
 */
export function msUntilNextLocalTime(hour: number, minute: number, now = new Date()): number {
  const target = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    hour,
    minute,
    0,
    0,
  );
  if (target.getTime() <= now.getTime()) {
    target.setDate(target.getDate() + 1);
  }
  return Math.max(1000, target.getTime() - now.getTime());
}

/**
 * 清理沙箱目录内修改时间早于 retentionDays 天的缓存文件：
 * 1. <sandboxDir>/media/ 下的过期文件
 * 2. <sandboxDir>/_outbox/ 下的过期文件及过期空子目录
 * 3. <sandboxDir>/ 根目录下的非隐藏过期文件及空子目录（严格跳过 .agents 等隐藏目录与 node_modules）
 *
 * 绝不触碰 data/memory/backups/ 或 data/history/。
 */
export function cleanExpiredSandboxCache(
  sandboxDir: string,
  retentionDays = 14,
  nowMs = Date.now(),
): CacheCleanupResult {
  const result: CacheCleanupResult = {
    deletedFiles: 0,
    deletedDirs: 0,
    freedBytes: 0,
  };

  if (!sandboxDir || !fs.existsSync(sandboxDir)) {
    return result;
  }

  const days = Number.isFinite(retentionDays) ? Math.max(1, retentionDays) : 14;
  const cutoffMs = nowMs - days * MS_PER_DAY;

  const cleanMediaDir = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isFile() || ent.isSymbolicLink()) {
        try {
          const st = fs.lstatSync(full);
          if (st.mtimeMs < cutoffMs) {
            fs.unlinkSync(full);
            result.deletedFiles += 1;
            result.freedBytes += st.size || 0;
          }
        } catch {
          // ignore
        }
      }
    }
  };

  const cleanDirRecursive = (dir: string, removeSelfIfEmptyAndOld: boolean): void => {
    if (!fs.existsSync(dir)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
        cleanDirRecursive(full, true);
      } else if (ent.isFile() || ent.isSymbolicLink()) {
        try {
          const st = fs.lstatSync(full);
          if (st.mtimeMs < cutoffMs) {
            fs.unlinkSync(full);
            result.deletedFiles += 1;
            result.freedBytes += st.size || 0;
          }
        } catch {
          // ignore
        }
      }
    }

    if (removeSelfIfEmptyAndOld) {
      try {
        const remaining = fs.readdirSync(dir);
        if (remaining.length === 0) {
          const st = fs.lstatSync(dir);
          if (st.mtimeMs < cutoffMs) {
            fs.rmdirSync(dir);
            result.deletedDirs += 1;
          }
        }
      } catch {
        // ignore
      }
    }
  };

  // 1. <sandboxDir>/media/
  cleanMediaDir(path.join(sandboxDir, 'media'));

  // 2. <sandboxDir>/_outbox/ 与 <sandboxDir>/turns/（保留根目录自身，清理过期子目录与文件）
  cleanDirRecursive(path.join(sandboxDir, '_outbox'), false);
  cleanDirRecursive(path.join(sandboxDir, 'turns'), false);

  // 3. <sandboxDir>/ 根目录非隐藏条目（跳过 .agents 等隐藏目录、node_modules、media、_outbox、turns）
  let rootEntries: fs.Dirent[];
  try {
    rootEntries = fs.readdirSync(sandboxDir, { withFileTypes: true });
  } catch {
    return result;
  }

  for (const ent of rootEntries) {
    const name = ent.name;
    if (!name || name.startsWith('.')) continue;
    if (name === 'node_modules' || name === 'media' || name === '_outbox' || name === 'turns') continue;

    const full = path.join(sandboxDir, name);
    if (ent.isDirectory()) {
      cleanDirRecursive(full, true);
    } else if (ent.isFile() || ent.isSymbolicLink()) {
      try {
        const st = fs.lstatSync(full);
        if (st.mtimeMs < cutoffMs) {
          fs.unlinkSync(full);
          result.deletedFiles += 1;
          result.freedBytes += st.size || 0;
        }
      } catch {
        // ignore
      }
    }
  }

  return result;
}

/**
 * 清理因异常中断遗留的过期 `.generate_image` 临时沙箱与 `imggen_*` 私有 HOME 目录。
 */
export function cleanOrphanedImageGenSandboxes(
  rootDir: string,
  maxAgeMs = 2 * 60 * 60 * 1000,
  nowMs = Date.now(),
): CacheCleanupResult {
  const result: CacheCleanupResult = {
    deletedFiles: 0,
    deletedDirs: 0,
    freedBytes: 0,
  };
  if (!rootDir) return result;
  const cutoffMs = nowMs - Math.max(60 * 1000, maxAgeMs);

  const countTree = (dir: string): { files: number; bytes: number } => {
    let files = 0;
    let bytes = 0;
    try {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        const st = fs.lstatSync(full);
        if (st.isDirectory() && !st.isSymbolicLink()) {
          const sub = countTree(full);
          files += sub.files;
          bytes += sub.bytes;
        } else {
          files += 1;
          bytes += st.size || 0;
        }
      }
    } catch {
      // ignore
    }
    return { files, bytes };
  };

  const cleanDirChildren = (parentDir: string, nameFilter?: (name: string) => boolean) => {
    if (!fs.existsSync(parentDir)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(parentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (nameFilter && !nameFilter(ent.name)) continue;
      const full = path.join(parentDir, ent.name);
      try {
        const st = fs.lstatSync(full);
        if (st.mtimeMs >= cutoffMs) continue;
        if (st.isDirectory() && !st.isSymbolicLink()) {
          const sub = countTree(full);
          fs.rmSync(full, { recursive: true, force: true });
          result.deletedFiles += sub.files;
          result.deletedDirs += 1;
          result.freedBytes += sub.bytes;
        } else {
          fs.unlinkSync(full);
          result.deletedFiles += 1;
          result.freedBytes += st.size || 0;
        }
      } catch {
        // ignore
      }
    }
  };

  cleanDirChildren(path.join(rootDir, 'sandboxes', '.generate_image'));
  cleanDirChildren(path.join(rootDir, 'sandboxes', 'homes'), (name) => name.startsWith('imggen_'));
  return result;
}
