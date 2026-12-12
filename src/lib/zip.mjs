/**
 * 零依赖最小 ZIP 文本提取器。
 * 供 blog_post_read 解开 `post pull` 返回的单篇压缩包（取其中的 index.md）。
 */
import { inflateRawSync } from 'node:zlib';

const SIG_EOCD = 0x06054b50;
const SIG_CD = 0x02014b50;
const SIG_LFH = 0x04034b50;

export function extractZipText(zipBuf, targetName) {
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
    throw new Error('无效的 ZIP 数据');
  }
  const minOffset = Math.max(0, zipBuf.length - 65557);
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= minOffset; i--) {
    if (zipBuf.readUInt32LE(i) === SIG_EOCD) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('ZIP 缺少目录结束标记（EOCD）');
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries && cursor + 46 <= zipBuf.length; i++) {
    if (zipBuf.readUInt32LE(cursor) !== SIG_CD) break;
    const method = zipBuf.readUInt16LE(cursor + 10);
    const compSize = zipBuf.readUInt32LE(cursor + 20);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const lfhOffset = zipBuf.readUInt32LE(cursor + 42);
    const entryName = zipBuf.toString('utf8', cursor + 46, cursor + 46 + nameLen);

    if (entryName === targetName) {
      if (lfhOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(lfhOffset) !== SIG_LFH) {
        throw new Error(`ZIP 条目「${targetName}」本地文件头损坏`);
      }
      const lfhNameLen = zipBuf.readUInt16LE(lfhOffset + 26);
      const lfhExtraLen = zipBuf.readUInt16LE(lfhOffset + 28);
      const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
      const dataEnd = dataStart + compSize;
      if (dataEnd > zipBuf.length) {
        throw new Error(`ZIP 条目「${targetName}」数据越界`);
      }
      const rawSlice = zipBuf.subarray(dataStart, dataEnd);
      if (method === 0) return rawSlice.toString('utf8');
      if (method === 8) return inflateRawSync(rawSlice, { maxOutputLength: 8 * 1024 * 1024 }).toString('utf8');
      throw new Error(`不支持的 ZIP 压缩方法：${method}`);
    }

    cursor += 46 + nameLen + extraLen + commentLen;
  }

  throw new Error(`ZIP 中未找到文件：${targetName}`);
}
