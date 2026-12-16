/**
 * 日记工具（已从本地 workspace/diary/ 迁移至博客「小鱼的窝」xiaoyu_diaries）。
 *
 * 工具命名保持与原 bot 内置一致（diary_write/list/read/search/mood），
 * 并新增 diary_edit 与 diary_visibility（支持公开/私密/软删/恢复）。
 */
import { createHash } from 'node:crypto';
import type { ToolDef } from 'cortico/core/types.ts';
import type { BlogWorldConfig } from '../config.ts';
import { FORBIDDEN_DIARY_IMG_RE, type BlogApiClient } from './api-client.ts';
import type { BlogCliClient } from './cli-client.ts';

export interface DiaryRecord {
  id: string;
  externalId?: string;
  title: string;
  content: string;
  assets?: string[];
  mood?: string;
  weather?: string;
  publishedAt: string;
  source?: 'cli' | 'cortico';
  hidden?: boolean;
  deleted?: boolean;
}

export interface DiaryToolsDeps {
  getCfg: () => BlogWorldConfig;
  timezone: () => string;
  api: BlogApiClient;
  cli: BlogCliClient;
  onDiaryChanged?: () => void;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;
const ASSET_ID_RE = /^[a-f0-9]{64}$/;

function clampLimit(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? Math.trunc(value) : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(n, 200);
}

/** 按目标时区格式化 YYYY-MM-DD 与 YYYY-MM-DDTHH:mm:ss+HH:mm。 */
function formatLocalParts(tz: string, dateObj = new Date()): { day: string; time: string; iso: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(dateObj);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const hour = map.hour === '24' ? '00' : map.hour;
  const day = `${map.year}-${map.month}-${map.day}`;
  const time = `${hour}:${map.minute}:${map.second}`;

  // 计算该时区相对于 UTC 的偏移（例如 Asia/Shanghai -> +08:00）
  const utcMs = Date.UTC(
    Number(map.year),
    Number(map.month) - 1,
    Number(map.day),
    Number(hour),
    Number(map.minute),
    Number(map.second),
  );
  const diffMin = Math.round((utcMs - dateObj.getTime()) / 60_000);
  const sign = diffMin >= 0 ? '+' : '-';
  const absMin = Math.abs(diffMin);
  const offH = String(Math.floor(absMin / 60)).padStart(2, '0');
  const offM = String(absMin % 60).padStart(2, '0');
  return { day, time, iso: `${day}T${time}${sign}${offH}:${offM}` };
}

export function dayInTz(iso: string, tz: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return String(iso).slice(0, 10);
  return formatLocalParts(tz, new Date(ms)).day;
}

function timeInTz(iso: string, tz: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return formatLocalParts(tz, new Date(ms)).time.slice(0, 5);
}

function visibilityTag(d: DiaryRecord): string {
  return d.hidden ? '[私密]' : '[公开]';
}

function sortByPublishedDesc(rows: DiaryRecord[]): DiaryRecord[] {
  return rows.slice().sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
}

function normalizeAssets(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error('assets 必须是数组');
  const out: string[] = [];
  for (const item of raw) {
    const id = String(item ?? '').trim();
    if (!id) continue;
    if (!ASSET_ID_RE.test(id)) {
      throw new Error(`无效的图片资源 ID「${id}」，须为 blog_xiaoyu_upload_image 返回的 64 位十六进制串`);
    }
    if (!out.includes(id)) out.push(id);
  }
  if (out.length > 12) throw new Error('单篇日记最多附带 12 张图片');
  return out;
}

const DIARY_WRITE_DECL: Omit<ToolDef, 'handler'> = {
  name: 'diary_write',
  description:
    '写日记。公开内容才可选 public；private 需要支持原子私密写入的 CLI，失败不得改公开。图片使用 assets，禁止正文嵌图。',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      title: { type: 'string', description: '标题，简短，十来字。' },
      content: { type: 'string', description: '正文（Markdown，第一人称真实感受；不可含 ![...] 图片语法）。' },
      mood: { type: 'string', description: '心情，如 开心 / 不安 / 被冷落；可省略。' },
      weather: { type: 'string', description: '天气，如 晴 / 小雨；可省略。' },
      date: { type: 'string', description: '补记日期 YYYY-MM-DD；省略为今天。' },
      assets: {
        type: 'array',
        items: { type: 'string' },
        description: '插图资源 ID 数组（来自 blog_xiaoyu_upload_image），最多 12 个。',
      },
      visibility: {
        type: 'string',
        enum: ['public', 'private'],
        description: '可见性：public（公开）或 private（私密隐藏）。',
      },
    },
    required: ['title', 'content'],
  },
};

const DIARY_LIST_DECL: Omit<ToolDef, 'handler'> = {
  name: 'diary_list',
  description:
    '列出「小鱼的窝」日记条目（含 id、日期、公开/私密标记、标题），新的在前。month 省略时跨所有月份；没有条目时明说没有。',
  tags: ['read'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      month: { type: 'string', description: '只看某个月，YYYY-MM；省略为全部。' },
      limit: { type: 'integer', description: '最多回多少条，默认 20。' },
      includeHidden: { type: 'boolean', description: '是否包含私密（隐藏）日记，默认 true。' },
    },
  },
};

const DIARY_READ_DECL: Omit<ToolDef, 'handler'> = {
  name: 'diary_read',
  description:
    '读「小鱼的窝」日记全文。可按 id 精确读取，也可按 month（YYYY-MM）或 day（YYYY-MM-DD）读取。',
  tags: ['read'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: { type: 'string', description: '日记 UUID（推荐，从 diary_list/diary_search 获取）。' },
      month: { type: 'string', description: '月份 YYYY-MM。' },
      day: { type: 'string', description: '具体某天 YYYY-MM-DD（可单独传或配合 month）。' },
    },
  },
};

const DIARY_SEARCH_DECL: Omit<ToolDef, 'handler'> = {
  name: 'diary_search',
  description: '在「小鱼的窝」所有未删除日记（含私密）里按关键词搜索，标题、正文、心情与天气都算。',
  tags: ['read'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      keyword: { type: 'string', description: '要找的词。' },
      limit: { type: 'integer', description: '最多回多少条，默认 10。' },
    },
    required: ['keyword'],
  },
};

const DIARY_MOOD_DECL: Omit<ToolDef, 'handler'> = {
  name: 'diary_mood',
  description: '按心情翻「小鱼的窝」日记：找出标着某种情绪的条目。',
  tags: ['read'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      mood: { type: 'string', description: '要找的情绪，如 不安 / 开心。' },
      limit: { type: 'integer', description: '最多回多少条，默认 10。' },
    },
    required: ['mood'],
  },
};

const DIARY_EDIT_DECL: Omit<ToolDef, 'handler'> = {
  name: 'diary_edit',
  description: '编辑「小鱼的窝」已有的一篇日记（按 id，保留原发布时间与 id）。只需传想修改的字段。',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: { type: 'string', description: '要修改的日记 id。' },
      title: { type: 'string', description: '新标题（不传保持原值）。' },
      content: { type: 'string', description: '新正文（不传保持原值）。' },
      mood: { type: 'string', description: '新心情。' },
      weather: { type: 'string', description: '新天气。' },
      assets: { type: 'array', items: { type: 'string' }, description: '替换后的插图 ID 数组。' },
    },
    required: ['id'],
  },
};

const DIARY_VISIBILITY_DECL: Omit<ToolDef, 'handler'> = {
  name: 'diary_visibility',
  description:
    '切换「小鱼的窝」日记状态：publish（公开）、hide（设为私密隐藏）、delete（移入回收站）、restore（从回收站恢复）。',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: { type: 'string', description: '日记 id。' },
      action: {
        type: 'string',
        enum: ['publish', 'hide', 'delete', 'restore'],
        description: '操作类型：publish / hide / delete / restore。',
      },
    },
    required: ['id', 'action'],
  },
};


export function createDiaryTools(deps: DiaryToolsDeps): ToolDef[] {
  const loadAllDiaries = async (includeDeleted = false): Promise<{ rows: DiaryRecord[]; viaCli: boolean }> => {
    const cfg = deps.getCfg();
    if (cfg.cliMode !== 'disabled') {
      const list = (await deps.cli.call<DiaryRecord[]>({ cmd: 'xiaoyu diary list', args: [] })) || [];
      const filtered = includeDeleted ? list : list.filter((d) => !d.deleted);
      return { rows: sortByPublishedDesc(filtered), viaCli: true };
    }
    const pub = await deps.api.getPublicDiaries();
    return {
      rows: sortByPublishedDesc(pub.map((d) => ({ ...d, hidden: false, deleted: false }))),
      viaCli: false,
    };
  };

  const write = async (args: Record<string, unknown>): Promise<string> => {
    const cfg = deps.getCfg();
    const tz = deps.timezone() || 'Asia/Shanghai';
    const now = formatLocalParts(tz);
    const rawDate = typeof args?.date === 'string' ? args.date.trim() : '';
    const day = rawDate || now.day;
    if (!DAY_RE.test(day) || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) {
      throw new Error(`date 要写成 YYYY-MM-DD，收到的是「${day}」`);
    }
    const title = typeof args?.title === 'string' ? args.title.trim() : '';
    if (!title) throw new Error('title 不能为空');
    const content = typeof args?.content === 'string' ? args.content.trim() : '';
    if (!content) throw new Error('content 不能为空');

    const mood = typeof args?.mood === 'string' && args.mood.trim() ? args.mood.trim() : undefined;
    const weather = typeof args?.weather === 'string' && args.weather.trim() ? args.weather.trim() : undefined;
    const assets = normalizeAssets(args?.assets);

    const visibility = args.visibility === undefined ? cfg.defaultDiaryVisibility : args.visibility;
    if (visibility !== 'public' && visibility !== 'private') throw new Error('visibility 只能为 public 或 private');
    if (FORBIDDEN_DIARY_IMG_RE.test(content)) throw new Error('正文禁止嵌图，请用 blog_xiaoyu_upload_image');
    if (visibility === 'private' && cfg.cliMode === 'disabled') {
      throw new Error('当前 CLI 通道未开启（cliMode=disabled），无法把日记设为私密；为防止隐私误公开，已取消写入。');
    }

    // 幂等校验包括 publishedAt，重试必须复用初次写入时间。
    const digest = createHash('sha256').update(JSON.stringify([day, title, content])).digest('hex').slice(0, 24);
    const externalId = 'ph-' + digest;
    const rows: DiaryRecord[] = visibility === 'private'
      ? (await loadAllDiaries(true)).rows
      : await deps.api.getPublicDiaries();
    const old = rows.find(d => d.externalId === externalId ||
      (d.title === title && d.content === content && dayInTz(d.publishedAt, tz) === day));
    const hidden = visibility === 'private';
    if (old) {
      if (old.deleted || Boolean(old.hidden) !== hidden || old.title !== title || old.content !== content ||
          old.mood !== mood || old.weather !== weather || JSON.stringify(old.assets ?? []) !== JSON.stringify(assets)) {
        throw new Error('日记已存在且内容或状态不同，请检查后使用 diary_edit 或 diary_visibility');
      }
      return '已复用原日记（id=' + old.id + '）' + visibilityTag(old);
    }
    const publishedAt = day === now.day ? now.iso : day + 'T12:00:00' + now.iso.slice(19);
    const data = { externalId, title, content, mood, weather, publishedAt, assets };
    const created = hidden
      ? await deps.cli.call<{ id: string; duplicate: boolean }>({ cmd: 'xiaoyu diary private', args: [], data })
      : await deps.api.createDiary(data);

    if (!hidden && !created.duplicate && cfg.autoStatusOnDiary) {
      void deps.api
        .updateStatus({
          state: 'writing',
          text: '刚写完一篇日记',
          ...(mood ? { mood } : {}),
        })
        .catch(() => undefined);
    }

    deps.onDiaryChanged?.();


    const visLabel = visibility === 'private' ? '私密（已隐藏，前台不可见）' : '公开';
    const link = visibility === 'public' && cfg.publicSiteUrl ? `链接：${cfg.publicSiteUrl}/xiaoyu/diary/${created.id}/` : '';
    return [
      created.duplicate ? `检测到相同内容已存在，已复用原日记（id=${created.id}）。` : `已写入「小鱼的窝」日记（id=${created.id}）。`,
      `日期：${day}｜标题：「${title}」｜状态：${visLabel}`,
      link,
    ]
      .filter(Boolean)
      .join('\n');
  };

  const list = async (args: Record<string, unknown>): Promise<string> => {
    const limit = clampLimit(args?.limit, 20);
    const monthArg = typeof args?.month === 'string' ? args.month.trim() : '';
    if (monthArg && !MONTH_RE.test(monthArg)) {
      throw new Error(`month 要写成 YYYY-MM，收到的是「${monthArg}」`);
    }
    const includeHidden = args?.includeHidden !== false;
    const tz = deps.timezone() || 'Asia/Shanghai';
    const { rows, viaCli } = await loadAllDiaries(false);

    const filtered = rows.filter((d) => {
      if (!includeHidden && d.hidden) return false;
      if (monthArg && !dayInTz(d.publishedAt, tz).startsWith(monthArg)) return false;
      return true;
    });

    if (!filtered.length) {
      return monthArg ? `${monthArg} 这个月还没有日记。` : '小鱼的窝还没有任何日记。';
    }
    const shown = filtered.slice(0, limit);
    const note = viaCli ? '' : '（注：当前 CLI 未开启，只列出了公开日记）';
    return [
      `共 ${filtered.length} 条，列 ${shown.length} 条（新的在前）${note}：`,
      ...shown.map((d) => {
        const day = dayInTz(d.publishedAt, tz);
        const hm = timeInTz(d.publishedAt, tz);
        const extras = [d.mood ? `心情:${d.mood}` : '', d.weather ? `天气:${d.weather}` : '']
          .filter(Boolean)
          .join(' ');
        return `- [${d.id}] ${day} ${hm} ${visibilityTag(d)} ${d.title}${extras ? ` (${extras})` : ''}`;
      }),
    ].join('\n');
  };

  const read = async (args: Record<string, unknown>): Promise<string> => {
    const idArg = typeof args?.id === 'string' ? args.id.trim() : '';
    const monthArg = typeof args?.month === 'string' ? args.month.trim() : '';
    const dayArg = typeof args?.day === 'string' ? args.day.trim() : '';
    if (!idArg && !monthArg && !dayArg) {
      throw new Error('请至少提供 id、month（YYYY-MM）或 day（YYYY-MM-DD）之一');
    }
    if (monthArg && !MONTH_RE.test(monthArg)) {
      throw new Error(`month 要写成 YYYY-MM，收到的是「${monthArg}」`);
    }
    if (dayArg && !DAY_RE.test(dayArg)) {
      throw new Error(`day 要写成 YYYY-MM-DD，收到的是「${dayArg}」`);
    }

    const tz = deps.timezone() || 'Asia/Shanghai';
    const { rows } = await loadAllDiaries(false);
    const picked = rows.filter((d) => {
      if (idArg) return d.id === idArg;
      const dDay = dayInTz(d.publishedAt, tz);
      if (dayArg) return dDay === dayArg;
      return dDay.startsWith(monthArg);
    });

    if (!picked.length) {
      return idArg ? `没有找到 id 为「${idArg}」的日记。` : `${dayArg || monthArg} 没有日记。`;
    }

    return picked
      .map((d) => {
        const day = dayInTz(d.publishedAt, tz);
        const hm = timeInTz(d.publishedAt, tz);
        const meta = [
          visibilityTag(d),
          `id=${d.id}`,
          d.mood ? `心情：${d.mood}` : '',
          d.weather ? `天气：${d.weather}` : '',
          d.assets?.length ? `插图：${d.assets.map((a) => `/media/${a}`).join(', ')}` : '',
        ]
          .filter(Boolean)
          .join('｜');
        return `## ${day} ${hm} · ${d.title}\n${meta}\n\n${d.content}`;
      })
      .join('\n\n---\n\n');
  };

  const search = async (args: Record<string, unknown>): Promise<string> => {
    const keyword = typeof args?.keyword === 'string' ? args.keyword.trim() : '';
    if (!keyword) throw new Error('keyword 不能为空');
    const limit = clampLimit(args?.limit, 10);
    const needle = keyword.toLowerCase();
    const tz = deps.timezone() || 'Asia/Shanghai';
    const { rows } = await loadAllDiaries(false);
    if (!rows.length) return '小鱼的窝还没有任何日记。';

    const hits: string[] = [];
    for (const d of rows) {
      const hay = `${d.title}\n${d.content}\n${d.mood ?? ''}\n${d.weather ?? ''}`.toLowerCase();
      if (!hay.includes(needle)) continue;
      const line =
        d.content
          .split(/\r?\n/)
          .find((l) => l.toLowerCase().includes(needle))
          ?.trim() ?? d.title;
      hits.push(`- [${d.id}] ${dayInTz(d.publishedAt, tz)} ${visibilityTag(d)} · ${d.title}\n  ${line}`);
    }
    if (!hits.length) return `所有日记里没有找到「${keyword}」。`;
    const shown = hits.slice(0, limit);
    return [`「${keyword}」命中 ${hits.length} 条，列 ${shown.length} 条：`, ...shown].join('\n');
  };

  const byMood = async (args: Record<string, unknown>): Promise<string> => {
    const mood = typeof args?.mood === 'string' ? args.mood.trim() : '';
    if (!mood) throw new Error('mood 不能为空');
    const limit = clampLimit(args?.limit, 10);
    const tz = deps.timezone() || 'Asia/Shanghai';
    const { rows } = await loadAllDiaries(false);
    if (!rows.length) return '小鱼的窝还没有任何日记。';

    const hits = rows.filter(
      (d) => d.mood && (d.mood === mood || d.mood.includes(mood) || mood.includes(d.mood)),
    );
    if (!hits.length) return `日记里没有标着「${mood}」的条目。`;
    const shown = hits.slice(0, limit);
    return [
      `「${mood}」的日子有 ${hits.length} 条，列 ${shown.length} 条：`,
      ...shown.map((d) => {
        const snippet = d.content.split(/\r?\n/).find((l) => l.trim())?.trim() ?? '';
        return `- [${d.id}] ${dayInTz(d.publishedAt, tz)} ${visibilityTag(d)} · ${d.title}\n  ${snippet}`;
      }),
    ].join('\n');
  };

  const edit = async (args: Record<string, unknown>): Promise<string> => {
    const id = typeof args?.id === 'string' ? args.id.trim() : '';
    if (!id) throw new Error('id 不能为空');
    const { rows } = await loadAllDiaries(true);
    const old = rows.find((d) => d.id === id);
    if (!old || old.deleted) throw new Error(`找不到 id 为「${id}」的日记`);

    const title = typeof args?.title === 'string' && args.title.trim() ? args.title.trim() : old.title;
    const content = typeof args?.content === 'string' && args.content.trim() ? args.content.trim() : old.content;
    const mood = typeof args?.mood === 'string' ? args.mood.trim() || undefined : old.mood;
    const weather = typeof args?.weather === 'string' ? args.weather.trim() || undefined : old.weather;
    const assets = args?.assets !== undefined ? normalizeAssets(args.assets) : (old.assets ?? []);

    if (FORBIDDEN_DIARY_IMG_RE.test(content)) throw new Error('正文禁止嵌图，请用 blog_xiaoyu_upload_image');
    await deps.cli.call({
      cmd: 'xiaoyu diary upload',
      args: [id],
      data: {
        id,
        title,
        ...(mood ? { mood } : {}),
        ...(weather ? { weather } : {}),
        publishedAt: old.publishedAt,
        assets,
      },
      body: content,
    });
    deps.onDiaryChanged?.();
    return `已更新日记（id=${id}），标题：「${title}」。`;
  };

  const visibility = async (args: Record<string, unknown>): Promise<string> => {
    const id = typeof args?.id === 'string' ? args.id.trim() : '';
    const action = typeof args?.action === 'string' ? args.action.trim() : '';
    if (!id) throw new Error('id 不能为空');
    if (!['publish', 'hide', 'delete', 'restore'].includes(action)) {
      throw new Error(`不支持的 action「${action}」，仅支持 publish / hide / delete / restore`);
    }
    const record = (await loadAllDiaries(true)).rows.find(d => d.id === id);
    if (!record) throw new Error('找不到日记');
    if (record.deleted && action === 'publish') throw new Error('已删除的日记须先恢复');
    await deps.cli.call({ cmd: `xiaoyu diary ${action}`, args: [id] });
    deps.onDiaryChanged?.();
    const labelMap: Record<string, string> = {
      publish: '已公开展示在小鱼的窝',
      hide: '已设为私密隐藏（前台 404）',
      delete: '已移入回收站',
      restore: '已从回收站恢复',
    };
    return `日记 ${id} ${labelMap[action]}。`;
  };

  return [
    { ...DIARY_WRITE_DECL, handler: write },
    { ...DIARY_LIST_DECL, handler: list },
    { ...DIARY_READ_DECL, handler: read },
    { ...DIARY_SEARCH_DECL, handler: search },
    { ...DIARY_MOOD_DECL, handler: byMood },
    { ...DIARY_EDIT_DECL, handler: edit },
    { ...DIARY_VISIBILITY_DECL, handler: visibility },
  ];
}
