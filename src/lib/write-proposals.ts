/**
 * 主人博客本体写操作待批提案持久化（`<dataDir>/blog-pending-writes.json`）。
 *
 * 特点：
 * - 原子写盘（临时文件 + renameSync），进程重启不丢失待批记录；
 * - 绑定具体工具名、参数快照与 `createdAtCursor`；
 * - 一次性消费（claimForExecution 后状态变更，不可重放）。
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type ProposalStatus = 'pending' | 'executed' | 'rejected' | 'expired' | 'failed';

export interface BlogWriteProposal {
  id: string;
  tool: string;
  summary: string;
  args: Record<string, unknown>;
  createdAt: string;
  expiresAt: string;
  createdAtCursor: number;
  status: ProposalStatus;
  decidedAt?: string;
  result?: string;
}

export class BlogWriteProposalStore {
  private readonly filePath: string;
  private readonly nowFn: () => number;
  private items: BlogWriteProposal[] = [];

  constructor(dataDir: string, now?: () => number) {
    this.filePath = join(dataDir || '.', 'blog-pending-writes.json');
    this.nowFn = now ?? (() => Date.now());
    this.items = this.load();
  }

  private now(): number {
    return this.nowFn();
  }

  private load(): BlogWriteProposal[] {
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

  private sweepExpired(): boolean {
    const t = this.now();
    let changed = false;
    for (const item of this.items) {
      if (item.status === 'pending' && Date.parse(item.expiresAt) <= t) {
        item.status = 'expired';
        item.decidedAt = new Date(t).toISOString();
        changed = true;
      }
    }
    if (changed) this.save();
    return changed;
  }

  private pruneHistory(): void {
    const pending = this.items.filter((i) => i.status === 'pending');
    const done = this.items.filter((i) => i.status !== 'pending').slice(-100);
    this.items = [...done, ...pending];
  }

  create(input: {
    tool: string;
    summary: string;
    args: Record<string, unknown>;
    createdAtCursor: number;
    ttlMinutes: number;
  }): BlogWriteProposal {
    this.sweepExpired();
    const t = this.now();
    const id = `bw-${randomBytes(4).toString('hex')}`;
    const item: BlogWriteProposal = {
      id,
      tool: input.tool,
      summary: input.summary,
      args: input.args,
      createdAt: new Date(t).toISOString(),
      expiresAt: new Date(t + input.ttlMinutes * 60_000).toISOString(),
      createdAtCursor: input.createdAtCursor,
      status: 'pending',
    };
    this.items.push(item);
    this.pruneHistory();
    this.save();
    return { ...item };
  }

  list(status?: ProposalStatus): BlogWriteProposal[] {
    this.sweepExpired();
    const rows = status ? this.items.filter((i) => i.status === status) : this.items;
    return rows.map((i) => ({ ...i }));
  }

  pendingCount(): number {
    this.sweepExpired();
    let n = 0;
    for (const item of this.items) {
      if (item.status === 'pending') n += 1;
    }
    return n;
  }

  get(id: string): BlogWriteProposal | undefined {
    this.sweepExpired();
    const found = this.items.find((i) => i.id === id);
    return found ? { ...found } : undefined;
  }

  claimForExecution(id: string): { ok: true; proposal: BlogWriteProposal } | { ok: false; reason: string; proposal?: BlogWriteProposal } {
    this.sweepExpired();
    const found = this.items.find((i) => i.id === id);
    if (!found) return { ok: false, reason: `找不到提案「${id}」` };
    if (found.status === 'expired') {
      return { ok: false, reason: `提案「${id}」已过期（${found.expiresAt}），请重新提议`, proposal: { ...found } };
    }
    if (found.status !== 'pending') {
      return { ok: false, reason: `提案「${id}」状态为 ${found.status}，不能重复执行`, proposal: { ...found } };
    }
    found.status = 'executed';
    found.decidedAt = new Date(this.now()).toISOString();
    this.save();
    return { ok: true, proposal: { ...found } };
  }

  mark(id: string, status: 'executed' | 'failed', result?: string): void {
    const found = this.items.find((i) => i.id === id);
    if (!found) return;
    found.status = status;
    found.decidedAt = new Date(this.now()).toISOString();
    if (result !== undefined) found.result = result;
    this.save();
  }

  reject(id: string, reason?: string): BlogWriteProposal | undefined {
    this.sweepExpired();
    const found = this.items.find((i) => i.id === id);
    if (!found || found.status !== 'pending') return undefined;
    found.status = 'rejected';
    found.decidedAt = new Date(this.now()).toISOString();
    if (reason) found.result = reason;
    this.save();
    return { ...found };
  }
}
