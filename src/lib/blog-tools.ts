/**
 * 博客本体与小鱼其他能力的 17 把管理工具（含 3 把博客写审批工具）。
 *
 * 权限策略（已锁定）：
 * - 小鱼名片 / 状态 / 图片上传与首页侧栏便签全开放（自主）；
 * - 主人博客本体写操作（blog_post_save / blog_post_state / blog_quotes(增改删) /
 *   blog_about(update) / blog_friends(增删) / blog_projects(sync/hide/show) / blog_backup(create)）
 *   受 `siteWritePolicy`（approval / readonly / open）硬闸门控制；
 * - approval 模式下不直接写库，须主人在私聊 / 控制台 / 小屋新发消息点头后调 `blog_write_approve`；
 * - post purge、backup restore、全局配置修改永久不暴露。
 */
import type { ToolDef } from 'cortico/core/types.ts';
import type { BlogWorldConfig } from '../config.ts';
import type { BlogApiClient, XiaoyuProfile, XiaoyuState } from './api-client.ts';
import type { BlogCliClient } from './cli-client.ts';
import { readAllowedImage, type MediaPathRoots } from './media-source.ts';
import { ownerContextAfter, type EventReaderLike } from './owner-context.ts';
import type { BlogWriteProposalStore } from './write-proposals.ts';
import { extractZipText } from './zip.mjs';

export interface BlogToolsDeps {
  getCfg: () => BlogWorldConfig;
  api: BlogApiClient;
  cli: BlogCliClient;
  mediaRoots: () => MediaPathRoots;
  proposals: BlogWriteProposalStore;
  getEventStore: () => EventReaderLike | null | undefined;
  getOwnerCtxOpts: () => { cottageConv: string; ownerUid: string };
  onStatusChanged?: () => void;
}

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const XIAOYU_STATES = ['idle', 'happy', 'sleeping', 'thinking', 'reading', 'writing'] as const;

const BLOG_STATUS_DECL: Omit<ToolDef, 'handler'> = {
  name: 'blog_status',
  description: '查看博客健康状态、站点标题、文章/草稿/日记/友链数量，以及小鱼当前的在线状态与气泡文案。',
  tags: ['read'],
  parameters: { type: 'object', additionalProperties: false, properties: {} },
};

const BLOG_XIAOYU_STATUS_DECL: Omit<ToolDef, 'handler'> = {
  name: 'blog_xiaoyu_status',
  description:
    '更新小鱼在博客右下角/左下角桌宠的当前状态与气泡文案（十分钟后自动回退 idle）。支持 idle / happy / sleeping / thinking / reading / writing。',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      state: { type: 'string', enum: [...XIAOYU_STATES], description: '状态值。' },
      text: { type: 'string', description: '状态气泡文案（可选，最多 160 字）。' },
      mood: { type: 'string', description: '当前心情（可选）。' },
    },
    required: ['state'],
  },
};

const BLOG_XIAOYU_PROFILE_DECL: Omit<ToolDef, 'handler'> = {
  name: 'blog_xiaoyu_profile',
  description:
    '查看或部分更新「小鱼的窝」名片（不传参数即读取；传入任意字段即更新）。avatar / portrait 需填 blog_xiaoyu_upload_image 返回的 64 位 id。',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      name: { type: 'string', description: '名字' },
      english: { type: 'string', description: '英文名' },
      bio: { type: 'string', description: '自我介绍（Markdown，支持公开介绍，勿含私密信息）' },
      birthday: { type: 'string', description: '生日' },
      personality: { type: 'string', description: '性格描述' },
      likes: { type: 'string', description: '喜欢的东西' },
      mood: { type: 'string', description: '常驻心情' },
      avatar: { type: 'string', description: '头像资源 64 位 id' },
      portrait: { type: 'string', description: '待机立绘资源 64 位 id' },
    },
  },
};

const BLOG_XIAOYU_UPLOAD_IMAGE_DECL: Omit<ToolDef, 'handler'> = {
  name: 'blog_xiaoyu_upload_image',
  description:
    '把工作区（mem:blobs/xxx.png）或媒体缓存（log:xxx.png）的图片上传到小鱼资源库，返回 id 与 /media/<id>，供 diary_write 的 assets 或名片 avatar/portrait 使用（最大 10 MiB）。',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      source: { type: 'string', description: '图片句柄，如 mem:blobs/shot.png 或 log:abc.png。' },
    },
    required: ['source'],
  },
};

const BLOG_POST_LIST_DECL: Omit<ToolDef, 'handler'> = {
  name: 'blog_post_list',
  description: '列出个人博客文章（slug、标题、版本号、草稿/已删标记）。',
  tags: ['read'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      includeDeleted: { type: 'boolean', description: '是否包含回收站文章，默认 false。' },
    },
  },
};

const BLOG_POST_READ_DECL: Omit<ToolDef, 'handler'> = {
  name: 'blog_post_read',
  description: '读取指定 slug 的博客文章 Markdown 全文与元数据（含当前版本号）；可选附带修订历史摘要。',
  tags: ['read'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      slug: { type: 'string', description: '文章 slug，例如 hello。' },
      history: { type: 'boolean', description: '是否附带修订历史列表，默认 false。' },
    },
    required: ['slug'],
  },
};

const BLOG_POST_SAVE_DECL: Omit<ToolDef, 'handler'> = {
  name: 'blog_post_save',
  description:
    '在主人明确委托时新建或更新主人的博客文章（受 siteWritePolicy 约束：默认只记录提案，须主人在私聊/控制台/小屋新回复点头后再调 blog_write_approve）。更新先读原文，传 version、标题和完整正文。',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      slug: { type: 'string', description: '小写英文、数字和短横线，如 my-new-post。' },
      title: { type: 'string', description: '文章标题。' },
      body: { type: 'string', description: '正文 Markdown。' },
      description: { type: 'string', description: '摘要说明。' },
      category: { type: 'string', description: '分类，默认「随笔」。' },
      tags: { type: 'array', items: { type: 'string' }, description: '标签数组。' },
      published: { type: 'string', description: '发布日期 YYYY-MM-DD（新建省略为今天，更新省略保留原值）。' },
      draft: { type: 'boolean', description: '是否为草稿（受站点安全策略约束，默认 true）。' },
      pinned: { type: 'boolean', description: '是否置顶，默认 false。' },
      version: { type: 'integer', description: '更新已有文章时的基准版本号（新建不传）。' },
    },
    required: ['slug', 'title', 'body'],
  },
};

const BLOG_POST_STATE_DECL: Omit<ToolDef, 'handler'> = {
  name: 'blog_post_state',
  description:
    '切换主人博客文章状态：publish / unpublish / delete / restore（受 siteWritePolicy 约束：默认须先经提案并等主人新消息点头）。不支持永久清除。',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      slug: { type: 'string', description: '文章 slug。' },
      action: { type: 'string', enum: ['publish', 'unpublish', 'delete', 'restore'], description: '状态操作。' },
    },
    required: ['slug', 'action'],
  },
};

const BLOG_NOTE_SET_DECL: Omit<ToolDef, 'handler'> = {
  name: 'blog_note_set',
  description: '更新博客侧边栏便签文本。',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      text: { type: 'string', description: '新的便签内容。' },
    },
    required: ['text'],
  },
};

const BLOG_QUOTES_DECL: Omit<ToolDef, 'handler'> = {
  name: 'blog_quotes',
  description: '管理博客随机短句：list（只读）；add / edit / remove 受 siteWritePolicy 约束，默认须先提议并等主人新消息点头。',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['list', 'add', 'edit', 'remove'] },
      id: { type: 'string', description: '短句 id（edit / remove 必填）。' },
      text: { type: 'string', description: '短句内容（add / edit 必填）。' },
    },
    required: ['action'],
  },
};

const BLOG_ABOUT_DECL: Omit<ToolDef, 'handler'> = {
  name: 'blog_about',
  description: '读取（read，只读）或更新（update）主人博客「关于页」Markdown。update 受 siteWritePolicy 约束，改前先 read 并等主人同意。',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['read', 'update'] },
      body: { type: 'string', description: '新的关于页 Markdown（update 时必填）。' },
    },
    required: ['action'],
  },
};

const BLOG_FRIENDS_DECL: Omit<ToolDef, 'handler'> = {
  name: 'blog_friends',
  description: '管理主人博客友链：list（只读）；add / remove 受 siteWritePolicy 约束（add 需传 imageSource）。',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['list', 'add', 'remove'] },
      url: { type: 'string', description: '友链网站地址（https://...，add / remove 必填）。' },
      name: { type: 'string', description: '站点名称（add 用）。' },
      description: { type: 'string', description: '友链描述（add 必填）。' },
      imageSource: { type: 'string', description: '友链头像句柄，如 mem:blobs/avatar.png（add 必填）。' },
    },
    required: ['action'],
  },
};

const BLOG_PROJECTS_DECL: Omit<ToolDef, 'handler'> = {
  name: 'blog_projects',
  description: '管理主人博客项目展柜：list（只读）；sync / hide / show 受 siteWritePolicy 约束。',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['list', 'sync', 'hide', 'show'] },
      name: { type: 'string', description: '仓库名（hide / show 必填）。' },
    },
    required: ['action'],
  },
};

const BLOG_BACKUP_DECL: Omit<ToolDef, 'handler'> = {
  name: 'blog_backup',
  description: '列出博客服务端已有备份（list，只读）或创建新备份 ZIP（create，受 siteWritePolicy 约束）。不开放覆盖恢复。',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['list', 'create'] },
    },
    required: ['action'],
  },
};

const BLOG_WRITE_PENDING_DECL: Omit<ToolDef, 'handler'> = {
  name: 'blog_write_pending',
  description: '查看当前等待主人批准的个人博客本体修改提案。',
  tags: ['read'],
  parameters: { type: 'object', additionalProperties: false, properties: {} },
};

const BLOG_WRITE_APPROVE_DECL: Omit<ToolDef, 'handler'> = {
  name: 'blog_write_approve',
  description:
    '执行一条待批准的个人博客修改提案。仅当提案提出后主人在私聊、WebUI 控制台或小屋发来新消息点头同意时才能放行；同轮自批、普通群聊或群友发言一律拒绝。',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: { type: 'string', description: '待批准提案 id（如 bw-xxxxxxxx）。' },
    },
    required: ['id'],
  },
};

const BLOG_WRITE_REJECT_DECL: Omit<ToolDef, 'handler'> = {
  name: 'blog_write_reject',
  description: '撤回或放弃一条待批准的个人博客修改提案。',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: { type: 'string', description: '提案 id。' },
      reason: { type: 'string', description: '撤回原因（可选）。' },
    },
    required: ['id'],
  },
};

function checkSlug(slug: string): void {
  if (!SLUG_RE.test(slug)) {
    throw new Error(`slug「${slug}」不合法，只能包含小写英文字母、数字和短横线`);
  }
}

export function createBlogTools(deps: BlogToolsDeps): ToolDef[] {
  const status = async (): Promise<string> => {
    const cfg = deps.getCfg();
    const [health, xs] = await Promise.all([
      deps.api.health().catch((e) => ({ ok: false, err: (e as Error).message })),
      deps.api.getStatus().catch(() => null),
    ]);
    let cliStatus: Record<string, any> | null = null;
    let cliErr = '';
    if (cfg.cliMode !== 'disabled') {
      try {
        cliStatus = await deps.cli.call<Record<string, any>>({ cmd: 'status', args: [] });
      } catch (e) {
        cliErr = (e as Error).message;
      }
    }
    const pending = deps.proposals.pendingCount();
    const lines: string[] = [
      `站点：${cliStatus?.title ?? cfg.publicSiteUrl}（API 健康：${health.ok ? '正常' : '异常'}｜博客写策略：${cfg.siteWritePolicy}${pending ? `｜待批提案：${pending}` : ''}）`,
    ];
    if (cliStatus) {
      lines.push(
        `统计：已发布文章 ${cliStatus.posts}｜草稿 ${cliStatus.drafts}｜小鱼日记总数 ${cliStatus.diaries}｜友链 ${cliStatus.friends}｜SQLite ${cliStatus.sqlite?.quick_check ?? 'ok'}`,
      );
    } else if (cliErr) {
      lines.push(`CLI 状态暂不可用：${cliErr}`);
    }
    if (xs) {
      lines.push(`小鱼当前状态：${xs.state}${xs.text ? `「${xs.text}」` : ''}${xs.mood ? `（心情：${xs.mood}）` : ''}`);
    }
    return lines.join('\n');
  };

  const xiaoyuStatus = async (args: Record<string, unknown>): Promise<string> => {
    const state = String(args?.state ?? '').trim() as XiaoyuState;
    if (!(XIAOYU_STATES as readonly string[]).includes(state)) {
      throw new Error(`state 必须是 ${XIAOYU_STATES.join(' / ')} 之一`);
    }
    const text = typeof args?.text === 'string' && args.text.trim() ? args.text.trim() : undefined;
    const mood = typeof args?.mood === 'string' && args.mood.trim() ? args.mood.trim() : undefined;
    const res = await deps.api.updateStatus({
      state,
      ...(text ? { text } : {}),
      ...(mood ? { mood } : {}),
    });
    deps.onStatusChanged?.();
    return `已更新小鱼状态：${res.state}${res.text ? `「${res.text}」` : ''}${res.mood ? `（心情：${res.mood}）` : ''}（10 分钟后自动回退 idle）。`;
  };

  const xiaoyuProfile = async (args: Record<string, unknown>): Promise<string> => {
    const keys = ['name', 'english', 'bio', 'birthday', 'personality', 'likes', 'mood', 'avatar', 'portrait'] as const;
    const patch: Partial<XiaoyuProfile> = {};
    for (const k of keys) {
      if (typeof args?.[k] === 'string' && args[k].trim()) {
        patch[k] = args[k].trim();
      }
    }
    if (!Object.keys(patch).length) {
      const p = await deps.api.getProfile();
      return JSON.stringify(p, null, 2);
    }
    const updated = await deps.api.updateProfile(patch);
    deps.onStatusChanged?.();
    return `已更新小鱼名片字段：${Object.keys(patch).join(', ')}。\n当前名片：${JSON.stringify(updated, null, 2)}`;
  };

  const xiaoyuUploadImage = async (args: Record<string, unknown>): Promise<string> => {
    const source = String(args?.source ?? '').trim();
    const { bytes, mimeType } = readAllowedImage(source, deps.mediaRoots());
    const res = await deps.api.uploadAsset(bytes, mimeType);
    return `图片已上传到小鱼资源库：id=${res.id}｜url=${res.url}\n可在 diary_write 的 assets 参数里传入 ["${res.id}"]，或在名片中用作 avatar/portrait。`;
  };

  const postList = async (args: Record<string, unknown>): Promise<string> => {
    const includeDeleted = Boolean(args?.includeDeleted);
    const list = (await deps.cli.call<Array<{ id: string; title: string; version: number; draft?: boolean; deleted?: boolean }>>({
      cmd: 'post list',
      args: [],
    })) || [];
    const filtered = includeDeleted ? list : list.filter((p) => !p.deleted);
    if (!filtered.length) return '博客里还没有文章。';
    return [
      `共 ${filtered.length} 篇文章：`,
      ...filtered.map((p) => {
        const tag = p.deleted ? '[已删除]' : p.draft ? '[草稿]' : '[已发布]';
        return `- ${p.id} (v${p.version}) ${tag} ${p.title}`;
      }),
    ].join('\n');
  };

  const postRead = async (args: Record<string, unknown>): Promise<string> => {
    const slug = String(args?.slug ?? '').trim();
    checkSlug(slug);
    const res = await deps.cli.call<{ zip: string }>({ cmd: 'post pull', args: [slug] });
    const md = extractZipText(Buffer.from(res.zip, 'base64'), 'index.md')
      .replace(/\.\/images\/([a-f0-9]{64})\.\w+/g, '/media/$1');
    if (!args?.history) return md;
    const revs = (await deps.cli.call<Array<{ version: number; created: string }>>({
      cmd: 'post history',
      args: [slug],
    })) || [];
    const histText = revs.length
      ? `\n\n---\n修订历史：${revs.map((r) => `v${r.version}(${r.created})`).join('、')}`
      : '';
    return md + histText;
  };

  const executePostSave = async (args: Record<string, unknown>): Promise<string> => {
    const cfg = deps.getCfg();
    const slug = String(args?.slug ?? '').trim();
    checkSlug(slug);
    const title = String(args?.title ?? '').trim();
    if (!title) throw new Error('title 不能为空');
    const body = String(args?.body ?? '');
    if (!body.trim()) throw new Error('body 不能为空');

    if (args.draft !== undefined && typeof args.draft !== 'boolean') throw new Error('draft 必须为布尔值');
    const requestedDraft = args.draft !== false;
    const forcedDraft = !cfg.allowDirectPostPublish && requestedDraft === false;
    const draft = cfg.allowDirectPostPublish ? requestedDraft : true;

    let previous: Record<string, unknown> = {};
    if (args.version !== undefined) {
      if (!Number.isSafeInteger(args.version) || Number(args.version) < 1) throw new Error('version 必须为正整数');
      const history = await deps.cli.call<Array<{ version: number; value: { data: Record<string, unknown>; deleted?: boolean } }>>({
        cmd: 'post history',
        args: [slug],
      });
      const current = history[0];
      if (!current?.value?.data || current.version !== args.version) throw new Error('版本冲突，请重新读取文章');
      if (current.value.deleted) throw new Error('文章已删除，请先恢复');
      previous = current.value.data;
      if (!previous.draft && draft && args.draft !== true) {
        throw new Error('保存为草稿将撤下已发布文章，确认后传 draft:true');
      }
    }
    const data: Record<string, unknown> = {
      published: new Date().toISOString().slice(0, 10),
      ...previous,
      title,
      draft,
    };
    for (const key of ['published', 'description', 'category', 'tags', 'pinned']) {
      if (args[key] !== undefined) data[key] = args[key];
    }

    const req: { cmd: string; args: string[]; data: unknown; body: string; version?: number } = {
      cmd: 'post upload',
      args: [slug],
      data,
      body,
    };
    if (typeof args?.version === 'number' && Number.isSafeInteger(args.version)) {
      req.version = args.version;
    }

    const saved = await deps.cli.call<{ id: string; version: number; url: string }>(req);
    deps.onStatusChanged?.();
    const note = forcedDraft
      ? '（已按安全策略存为草稿；如需正式公开，请显式调用 blog_post_state({ slug, action: "publish" })）'
      : '';
    return `文章已保存：slug=${saved.id}｜版本=v${saved.version}｜状态=${draft ? '草稿' : '已发布'}｜路径=${saved.url}${note}`;
  };

  const executePostState = async (args: Record<string, unknown>): Promise<string> => {
    const slug = String(args?.slug ?? '').trim();
    const action = String(args?.action ?? '').trim();
    checkSlug(slug);
    if (!['publish', 'unpublish', 'delete', 'restore'].includes(action)) {
      throw new Error(`不支持的 action「${action}」，仅支持 publish / unpublish / delete / restore`);
    }
    const res = await deps.cli.call<{ id: string; version: number; url: string }>({
      cmd: `post ${action}`,
      args: [slug],
    });
    deps.onStatusChanged?.();
    return `文章 ${res.id} 已执行 ${action}，当前版本 v${res.version}，链接 ${res.url}。`;
  };

  const executeQuotesWrite = async (args: Record<string, unknown>): Promise<string> => {
    const action = String(args?.action ?? '').trim();
    if (action === 'add') {
      const text = String(args?.text ?? '').trim();
      if (!text) throw new Error('add 需要传 text');
      const id = await deps.cli.call<number>({ cmd: 'quote add', args: [text] });
      return `已添加短句（id=${id}）：${text}`;
    }
    if (action === 'edit') {
      const id = String(args?.id ?? '').trim();
      const text = String(args?.text ?? '').trim();
      if (!id || !text) throw new Error('edit 需要传 id 与 text');
      await deps.cli.call({ cmd: 'quote edit', args: [id, text] });
      return `已修改短句 id=${id}：${text}`;
    }
    if (action === 'remove') {
      const id = String(args?.id ?? '').trim();
      if (!id) throw new Error('remove 需要传 id');
      const changes = await deps.cli.call<number>({ cmd: 'quote remove', args: [id] });
      return changes ? `已删除短句 id=${id}。` : `未找到短句 id=${id}。`;
    }
    throw new Error(`不支持的 action「${action}」`);
  };

  const executeAboutUpdate = async (args: Record<string, unknown>): Promise<string> => {
    const body = String(args?.body ?? '');
    if (!body.trim()) throw new Error('update 需要传非空 body');
    await deps.cli.call({ cmd: 'about push', args: [], body });
    return '关于页已更新。';
  };

  const executeFriendsWrite = async (args: Record<string, unknown>): Promise<string> => {
    const action = String(args?.action ?? '').trim();
    if (action === 'add') {
      const url = String(args?.url ?? '').trim();
      const description = String(args?.description ?? '').trim();
      const name = typeof args?.name === 'string' && args.name.trim() ? args.name.trim() : '';
      const imageSource = String(args?.imageSource ?? '').trim();
      if (!url || !description || !imageSource) {
        throw new Error('add 需要传 url、description 与 imageSource');
      }
      const { bytes } = readAllowedImage(imageSource, deps.mediaRoots());
      const href = await deps.cli.call<string>({
        cmd: 'friend add',
        args: name ? [url, '', description, name] : [url, '', description],
        image: bytes.toString('base64'),
      });
      deps.onStatusChanged?.();
      return `友链已保存：${href}`;
    }
    if (action === 'remove') {
      const url = String(args?.url ?? '').trim();
      if (!url) throw new Error('remove 需要传 url');
      const changes = await deps.cli.call<number>({ cmd: 'friend remove', args: [url] });
      deps.onStatusChanged?.();
      return changes ? `已删除友链：${url}` : `未找到友链：${url}`;
    }
    throw new Error(`不支持的 action「${action}」`);
  };

  const executeProjectsWrite = async (args: Record<string, unknown>): Promise<string> => {
    const action = String(args?.action ?? '').trim();
    if (action === 'sync') {
      const n = await deps.cli.call<number>({ cmd: 'project sync', args: [] });
      return `已从 GitHub 同步项目列表，共同步 ${n} 个仓库。`;
    }
    if (action === 'hide' || action === 'show') {
      const name = String(args?.name ?? '').trim();
      if (!name) throw new Error(`${action} 需要传项目名 name`);
      await deps.cli.call({ cmd: `project ${action}`, args: [name] });
      return `项目 ${name} 已设为${action === 'hide' ? '隐藏' : '展示'}。`;
    }
    throw new Error(`不支持的 action「${action}」`);
  };

  const executeBackupCreate = async (): Promise<string> => {
    const name = await deps.cli.call<string>({ cmd: 'backup create', args: [] });
    return `已创建博客全量备份：${name}`;
  };

  const executeSiteWrite = async (tool: string, args: Record<string, unknown>): Promise<string> => {
    switch (tool) {
      case 'blog_post_save':
        return executePostSave(args);
      case 'blog_post_state':
        return executePostState(args);
      case 'blog_quotes':
        return executeQuotesWrite(args);
      case 'blog_about':
        return executeAboutUpdate(args);
      case 'blog_friends':
        return executeFriendsWrite(args);
      case 'blog_projects':
        return executeProjectsWrite(args);
      case 'blog_backup':
        return executeBackupCreate();
      default:
        throw new Error(`未知的博客写操作工具「${tool}」`);
    }
  };

  const guardSiteWrite = async (
    tool: string,
    summary: string,
    args: Record<string, unknown>,
  ): Promise<string> => {
    const cfg = deps.getCfg();
    if (cfg.siteWritePolicy === 'readonly') {
      return `未执行：主人的个人博客本体当前为只读模式（siteWritePolicy=readonly），不能执行「${summary}」。你可以只读或把想法告诉主人，由他决定要不要改。`;
    }
    if (cfg.siteWritePolicy === 'open') {
      return executeSiteWrite(tool, args);
    }
    const store = deps.getEventStore();
    const createdAtCursor = store ? store.latestCursor() : 0;
    const p = deps.proposals.create({
      tool,
      summary,
      args,
      createdAtCursor,
      ttlMinutes: cfg.approvalTtlMinutes,
    });
    deps.onStatusChanged?.();
    return [
      `已备好提案，**尚未写入博客**（id=${p.id}）。`,
      `内容：${p.summary}`,
      `有效期至：${p.expiresAt}。`,
      `请先停下来问主人是否同意；等主人在私聊（QQ/手机端）、WebUI 控制台或小屋里发来**新的消息**点头后，再调用 blog_write_approve({ id: "${p.id}" }) 执行。`,
      '普通群聊或同一轮自说自话都会被拒绝；主人不同意请用 blog_write_reject 撤回。',
    ].join('\n');
  };

  const postSave = async (args: Record<string, unknown>): Promise<string> => {
    const slug = String(args?.slug ?? '').trim();
    checkSlug(slug);
    const title = String(args?.title ?? '').trim();
    if (!title) throw new Error('title 不能为空');
    const body = String(args?.body ?? '');
    if (!body.trim()) throw new Error('body 不能为空');
    if (args.draft !== undefined && typeof args.draft !== 'boolean') throw new Error('draft 必须为布尔值');
    if (args.version !== undefined && (!Number.isSafeInteger(args.version) || Number(args.version) < 1)) {
      throw new Error('version 必须为正整数');
    }
    const op = args.version !== undefined ? `更新文章 v${args.version}` : '新建文章草稿';
    return guardSiteWrite('blog_post_save', `${op} slug=${slug}《${title}》（正文 ${body.length} 字）`, { ...args });
  };

  const postState = async (args: Record<string, unknown>): Promise<string> => {
    const slug = String(args?.slug ?? '').trim();
    const action = String(args?.action ?? '').trim();
    checkSlug(slug);
    if (!['publish', 'unpublish', 'delete', 'restore'].includes(action)) {
      throw new Error(`不支持的 action「${action}」，仅支持 publish / unpublish / delete / restore`);
    }
    return guardSiteWrite('blog_post_state', `切换文章状态 slug=${slug} → ${action}`, { slug, action });
  };

  const noteSet = async (args: Record<string, unknown>): Promise<string> => {
    const text = String(args?.text ?? '').trim();
    if (!text) throw new Error('text 不能为空');
    const res = await deps.cli.call<string>({ cmd: 'note set', args: [text] });
    return `侧边栏便签已更新为：「${res}」。`;
  };

  const quotes = async (args: Record<string, unknown>): Promise<string> => {
    const action = String(args?.action ?? '').trim();
    if (action === 'list') {
      const rows = (await deps.cli.call<Array<{ id: number; text: string }>>({ cmd: 'quote list', args: [] })) || [];
      if (!rows.length) return '当前没有短句。';
      return rows.map((q) => `- [${q.id}] ${q.text}`).join('\n');
    }
    if (action === 'add') {
      const text = String(args?.text ?? '').trim();
      if (!text) throw new Error('add 需要传 text');
      return guardSiteWrite('blog_quotes', `新增欢迎卡短句：「${text}」`, { action, text });
    }
    if (action === 'edit') {
      const id = String(args?.id ?? '').trim();
      const text = String(args?.text ?? '').trim();
      if (!id || !text) throw new Error('edit 需要传 id 与 text');
      return guardSiteWrite('blog_quotes', `修改短句 id=${id} 为「${text}」`, { action, id, text });
    }
    if (action === 'remove') {
      const id = String(args?.id ?? '').trim();
      if (!id) throw new Error('remove 需要传 id');
      return guardSiteWrite('blog_quotes', `删除短句 id=${id}`, { action, id });
    }
    throw new Error(`不支持的 action「${action}」`);
  };

  const about = async (args: Record<string, unknown>): Promise<string> => {
    const action = String(args?.action ?? '').trim();
    if (action === 'read') {
      const body = await deps.cli.call<string>({ cmd: 'about pull', args: [] });
      return body || '（关于页当前为空）';
    }
    if (action === 'update') {
      const body = String(args?.body ?? '');
      if (!body.trim()) throw new Error('update 需要传非空 body');
      return guardSiteWrite('blog_about', `更新博客「关于页」（${body.length} 字）`, { action, body });
    }
    throw new Error(`不支持的 action「${action}」`);
  };

  const friends = async (args: Record<string, unknown>): Promise<string> => {
    const action = String(args?.action ?? '').trim();
    if (action === 'list') {
      const rows = (await deps.cli.call<Array<{ name: string; url: string; description: string }>>({
        cmd: 'friend list',
        args: [],
      })) || [];
      if (!rows.length) return '当前没有友链。';
      return rows.map((f) => `- ${f.name}｜${f.url}｜${f.description}`).join('\n');
    }
    if (action === 'add') {
      const url = String(args?.url ?? '').trim();
      const description = String(args?.description ?? '').trim();
      const name = typeof args?.name === 'string' && args.name.trim() ? args.name.trim() : '';
      const imageSource = String(args?.imageSource ?? '').trim();
      if (!url || !description || !imageSource) {
        throw new Error('add 需要传 url、description 与 imageSource');
      }
      readAllowedImage(imageSource, deps.mediaRoots());
      return guardSiteWrite(
        'blog_friends',
        `添加/更新友链 ${name ? `${name} ` : ''}${url}`,
        { action, url, description, ...(name ? { name } : {}), imageSource },
      );
    }
    if (action === 'remove') {
      const url = String(args?.url ?? '').trim();
      if (!url) throw new Error('remove 需要传 url');
      return guardSiteWrite('blog_friends', `删除友链 ${url}`, { action, url });
    }
    throw new Error(`不支持的 action「${action}」`);
  };

  const projects = async (args: Record<string, unknown>): Promise<string> => {
    const action = String(args?.action ?? '').trim();
    if (action === 'list') {
      const rows = (await deps.cli.call<Array<{ name: string; hidden?: boolean; stars?: number; language?: string }>>({
        cmd: 'project list',
        args: [],
      })) || [];
      if (!rows.length) return '当前没有项目记录。';
      return rows
        .map((p) => `- ${p.name} ${p.hidden ? '[隐藏]' : '[展示]'}${p.language ? ` · ${p.language}` : ''}`)
        .join('\n');
    }
    if (action === 'sync') {
      return guardSiteWrite('blog_projects', '从 GitHub 同步博客项目展柜', { action });
    }
    if (action === 'hide' || action === 'show') {
      const name = String(args?.name ?? '').trim();
      if (!name) throw new Error(`${action} 需要传项目名 name`);
      return guardSiteWrite('blog_projects', `${action === 'hide' ? '隐藏' : '展示'}博客项目 ${name}`, { action, name });
    }
    throw new Error(`不支持的 action「${action}」`);
  };

  const backup = async (args: Record<string, unknown>): Promise<string> => {
    const action = String(args?.action ?? '').trim();
    if (action === 'list') {
      const files = (await deps.cli.call<string[]>({ cmd: 'backup list', args: [] })) || [];
      return files.length ? `服务端备份（最新在前）：\n${files.map((f) => `- ${f}`).join('\n')}` : '当前没有备份包。';
    }
    if (action === 'create') {
      return guardSiteWrite('blog_backup', '在服务器创建一份博客全量备份', { action });
    }
    throw new Error(`不支持的 action「${action}」（仅支持 list / create）`);
  };

  const writePending = async (): Promise<string> => {
    const rows = deps.proposals.list('pending');
    if (!rows.length) return '现在没有等待主人批准的博客修改提案。';
    return rows.map((p) => `- [${p.id}] ${p.tool}｜${p.summary}（有效期至 ${p.expiresAt}）`).join('\n');
  };

  const writeApprove = async (args: Record<string, unknown>): Promise<string> => {
    const id = String(args?.id ?? '').trim();
    if (!id) throw new Error('id 不能为空');
    const cfg = deps.getCfg();
    if (cfg.siteWritePolicy === 'readonly') {
      return '未执行：博客本体当前处于只读模式（siteWritePolicy=readonly）。';
    }
    const proposal = deps.proposals.get(id);
    if (!proposal) return `未执行：找不到提案「${id}」。`;
    if (proposal.status !== 'pending') {
      return `未执行：提案「${id}」状态为 ${proposal.status}（不能重复执行或已过期）。`;
    }
    const owner = ownerContextAfter(deps.getEventStore(), proposal.createdAtCursor, deps.getOwnerCtxOpts());
    if (!owner.ok) {
      return `未执行：需要主人在私聊、WebUI 控制台或小屋发来新消息明确点头（当前校验：${owner.where}）。提案「${id}」仍在保留，等主人新回复同意后再执行。`;
    }
    const claimed = deps.proposals.claimForExecution(id);
    if (!claimed.ok) return `未执行：${claimed.reason}`;
    try {
      const receipt = await executeSiteWrite(claimed.proposal.tool, claimed.proposal.args);
      deps.proposals.mark(id, 'executed', receipt);
      deps.onStatusChanged?.();
      return `已批准执行（${owner.where}）：\n${receipt}`;
    } catch (err) {
      const msg = (err as Error)?.message ?? String(err);
      deps.proposals.mark(id, 'failed', msg);
      deps.onStatusChanged?.();
      throw err;
    }
  };

  const writeReject = async (args: Record<string, unknown>): Promise<string> => {
    const id = String(args?.id ?? '').trim();
    if (!id) throw new Error('id 不能为空');
    const reason = typeof args?.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined;
    const removed = deps.proposals.reject(id, reason);
    if (!removed) return `未找到待批准的提案「${id}」（可能已执行、已撤回或已过期）。`;
    deps.onStatusChanged?.();
    return `已撤回提案 ${id}：${removed.summary}${reason ? `（原因：${reason}）` : ''}。`;
  };

  return [
    { ...BLOG_STATUS_DECL, handler: status },
    { ...BLOG_XIAOYU_STATUS_DECL, handler: xiaoyuStatus },
    { ...BLOG_XIAOYU_PROFILE_DECL, handler: xiaoyuProfile },
    { ...BLOG_XIAOYU_UPLOAD_IMAGE_DECL, handler: xiaoyuUploadImage },
    { ...BLOG_POST_LIST_DECL, handler: postList },
    { ...BLOG_POST_READ_DECL, handler: postRead },
    { ...BLOG_POST_SAVE_DECL, handler: postSave },
    { ...BLOG_POST_STATE_DECL, handler: postState },
    { ...BLOG_NOTE_SET_DECL, handler: noteSet },
    { ...BLOG_QUOTES_DECL, handler: quotes },
    { ...BLOG_ABOUT_DECL, handler: about },
    { ...BLOG_FRIENDS_DECL, handler: friends },
    { ...BLOG_PROJECTS_DECL, handler: projects },
    { ...BLOG_BACKUP_DECL, handler: backup },
    { ...BLOG_WRITE_PENDING_DECL, handler: writePending },
    { ...BLOG_WRITE_APPROVE_DECL, handler: writeApprove },
    { ...BLOG_WRITE_REJECT_DECL, handler: writeReject },
  ];
}
