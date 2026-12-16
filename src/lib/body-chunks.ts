/**
 * 博客文章正文分段缓冲存储（`<dataDir>/blog-body-chunks.json`）。
 *
 * 用途：写长文章时避免单次工具调用携带上万字 JSON 触发模型输出截断，
 * 每次最多写入 MAX_CHUNK_CHARS 字符，最后只传 `chunkId` 给 `blog_post_save` 组装落盘。
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const MAX_CHUNK_CHARS = 6000;
export const MAX_TOTAL_CHARS = 200_000;
export const CHUNK_TTL_MS = 24 * 60 * 60_000;

export interface BodyChunkBuffer {
  id: string;
  slug: string;
  chunks: string[];
  totalChars: number;
  createdAt: string;
  updatedAt: string;
}

export interface BodyChunkSummary {
  id: string;
  slug: string;
  chunkCount: number;
  totalChars: number;
  createdAt: string;
  updatedAt: string;
}

function summarize(b: BodyChunkBuffer): BodyChunkSummary {
  return {
    id: b.id,
    slug: b.slug,
    chunkCount: b.chunks.length,
    totalChars: b.totalChars,
    createdAt: b.createdAt,
    updatedAt: b.updatedAt,
  };
}

export class BlogBodyChunkStore {
  private readonly filePath: string;
  private readonly nowFn: () => number;
  private items: BodyChunkBuffer[] = [];

  constructor(dataDir: string, now?: () => number) {
    this.filePath = join(dataDir || '.', 'blog-body-chunks.json');
    this.nowFn = now ?? (() => Date.now());
    this.items = this.load();
  }

  private now(): number {
    return this.nowFn();
  }

  private load(): BodyChunkBuffer[] {
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8'));
      return Array.isArray(raw) ? raw : [];
    } catch {
      return [];
    }
  }

  private save(): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(this.items, null, 2) + '\n', 'utf8');
    renameSync(tmp, this.filePath);
  }

  private pruneExpired(): boolean {
    const cutoff = this.now() - CHUNK_TTL_MS;
    const before = this.items.length;
    this.items = this.items.filter((b) => Date.parse(b.updatedAt) > cutoff);
    const changed = this.items.length !== before;
    if (changed) this.save();
    return changed;
  }

  start(slug: string, content?: string): BodyChunkSummary {
    this.pruneExpired();
    const initial = content === undefined ? '' : content;
    if (initial.length > MAX_CHUNK_CHARS) {
      throw new Error(`单次分片最多 ${MAX_CHUNK_CHARS} 字符，当前 ${initial.length} 字符，请拆小后再传`);
    }
    const nowIso = new Date(this.now()).toISOString();
    const buf: BodyChunkBuffer = {
      id: `bc-${randomBytes(4).toString('hex')}`,
      slug,
      chunks: initial ? [initial] : [],
      totalChars: initial.length,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.items.push(buf);
    if (this.items.length > 50) this.items = this.items.slice(-50);
    this.save();
    return summarize(buf);
  }

  append(id: string, content: string): BodyChunkSummary {
    this.pruneExpired();
    const buf = this.items.find((b) => b.id === id);
    if (!buf) throw new Error(`找不到正文缓冲区「${id}」（可能已清理或已过期）`);
    if (!content) throw new Error('append 时 content 不能为空');
    if (content.length > MAX_CHUNK_CHARS) {
      throw new Error(`单次分片最多 ${MAX_CHUNK_CHARS} 字符，当前 ${content.length} 字符，请拆小后再传`);
    }
    if (buf.totalChars + content.length > MAX_TOTAL_CHARS) {
      throw new Error(`正文总长度不能超过 ${MAX_TOTAL_CHARS} 字符`);
    }
    buf.chunks.push(content);
    buf.totalChars += content.length;
    buf.updatedAt = new Date(this.now()).toISOString();
    this.save();
    return summarize(buf);
  }

  get(id: string): BodyChunkBuffer | undefined {
    this.pruneExpired();
    const buf = this.items.find((b) => b.id === id);
    return buf ? { ...buf, chunks: [...buf.chunks] } : undefined;
  }

  assemble(id: string): string {
    const buf = this.get(id);
    if (!buf) throw new Error(`找不到正文缓冲区「${id}」（可能已清理或已过期）`);
    const text = buf.chunks.join('');
    if (!text.trim()) throw new Error(`正文缓冲区「${id}」内容为空`);
    return text;
  }

  list(): BodyChunkSummary[] {
    this.pruneExpired();
    return this.items.map(summarize);
  }

  remove(id: string): boolean {
    this.pruneExpired();
    const before = this.items.length;
    this.items = this.items.filter((b) => b.id !== id);
    if (this.items.length === before) return false;
    this.save();
    return true;
  }
}
