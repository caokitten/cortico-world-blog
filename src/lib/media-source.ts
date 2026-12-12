/**
 * 安全的本地图片读取助手（供小鱼资源上传与友链头像读取共用）。
 * 只允许从工作区（mem: / 相对路径）或日志媒体缓存（log:）读取，拒绝路径穿越。
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export interface MediaPathRoots {
  botDir?: string;
  dataDir?: string;
}

function detectMime(bytes: Buffer, filePath: string): string {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png';
  }
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString('ascii') === 'GIF87a' || bytes.subarray(0, 6).toString('ascii') === 'GIF89a')) {
    return 'image/gif';
  }
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  throw new Error(`无法识别图片类型（仅支持 jpg/png/gif/webp）：${filePath}`);
}

function insideRoot(rootDir: string, candidate: string): string | null {
  if (!existsSync(rootDir)) return null;
  const realRoot = realpathSync.native(rootDir);
  if (!existsSync(candidate)) return null;
  const realTarget = realpathSync.native(candidate);
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
    throw new Error(`拒绝访问允许目录之外的路径：${candidate}`);
  }
  return realTarget;
}

export function readAllowedImage(
  source: string,
  roots: MediaPathRoots,
): { bytes: Buffer; mimeType: string; filePath: string } {
  const raw = String(source ?? '').trim();
  if (!raw) throw new Error('source 不能为空');
  if (isAbsolute(raw) || raw.includes('..')) {
    throw new Error('请使用 mem:<工作区相对路径> 或 log:<文件名>，禁止绝对路径或 ..');
  }

  const workspaceCandidates = [
    roots.botDir ? resolve(roots.botDir, 'workspace') : '',
    roots.dataDir ? resolve(roots.dataDir, '..', '..', 'workspace') : '',
    roots.dataDir ? resolve(roots.dataDir, '..', 'workspace') : '',
  ].filter(Boolean);

  const mediaCandidates = [
    roots.botDir ? resolve(roots.botDir, 'data', 'media') : '',
    roots.dataDir ? resolve(roots.dataDir, 'media') : '',
    roots.dataDir ? resolve(roots.dataDir, '..', 'media') : '',
    roots.dataDir ? resolve(roots.dataDir, '..', '..', 'media') : '',
  ].filter(Boolean);

  let foundPath: string | null = null;

  if (raw.startsWith('log:')) {
    const name = raw.slice(4).replace(/^[/\\]+/, '');
    if (!name || name.includes('/') || name.includes('\\')) {
      throw new Error(`无效的 log: 句柄「${raw}」`);
    }
    for (const dir of mediaCandidates) {
      const hit = insideRoot(dir, join(dir, name));
      if (hit) {
        foundPath = hit;
        break;
      }
    }
  } else {
    const rel = raw.startsWith('mem:') ? raw.slice(4).replace(/^[/\\]+/, '') : raw.replace(/^[/\\]+/, '');
    if (!rel) throw new Error(`无效的 mem: 句柄「${raw}」`);
    for (const dir of workspaceCandidates) {
      const hit = insideRoot(dir, resolve(dir, rel));
      if (hit) {
        foundPath = hit;
        break;
      }
    }
  }

  if (!foundPath) {
    throw new Error(`找不到图片文件：${raw}`);
  }
  const st = statSync(foundPath);
  if (!st.isFile()) throw new Error(`目标不是普通文件：${raw}`);
  if (st.size <= 0 || st.size > MAX_IMAGE_BYTES) {
    throw new Error(`图片大小超出限制（${st.size} 字节，上限 10 MiB）`);
  }
  const bytes = readFileSync(foundPath);
  const mimeType = detectMime(bytes, foundPath);
  return { bytes, mimeType, filePath: foundPath };
}
