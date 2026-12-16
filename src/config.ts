/**
 * 个人博客与「小鱼的窝」配置与 WebUI 配置组。
 *
 * 零外部依赖；全部字段均可热读取（resolveConfig 从 ctx.cfg 现读）。
 */
import type { ConfigGroup } from 'cortico/core/types.ts';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const BLOG_ID = 'blog';

export type CliMode = 'docker' | 'ssh' | 'local' | 'disabled';
export type DiaryVisibility = 'public' | 'private';
export type SiteWritePolicy = 'readonly' | 'approval' | 'open';

export interface BlogWorldConfig {
  enabled: boolean;
  /** 博客内部 API 地址（服务端默认 http://127.0.0.1:4321）。 */
  apiBaseUrl: string;
  /** 博客对外站点地址，用于生成日记/文章链接。 */
  publicSiteUrl: string;
  /** 直填的 CORTICO_TOKEN（建议留空改走 apiTokenEnv）。 */
  apiToken: string;
  /** 存放 CORTICO_TOKEN 的环境变量名，默认 BLOG_CORTICO_TOKEN。 */
  apiTokenEnv: string;
  /** CLI 执行方式：docker / ssh / local / disabled。 */
  cliMode: CliMode;
  /** docker 模式下的容器名，默认 caokitten-blog-app-1。 */
  dockerContainer: string;
  /** local / ssh 模式下的博客工程目录，默认 /opt/caokitten-blog。 */
  localDir: string;
  /** ssh 模式下的目标（例如 root@blog.example.org）。 */
  sshTarget: string;
  /** ssh 模式下的私钥路径。 */
  sshKey: string;
  /** CLI 单次执行超时毫秒，默认 20000。 */
  cliTimeoutMs: number;
  /** 新写日记默认可见性：public（默认）或 private。 */
  defaultDiaryVisibility: DiaryVisibility;
  /** 是否允许新建/保存文章直接设为公开；false 时强制草稿，需另行显式发布。 */
  allowDirectPostPublish: boolean;
  /** 是否允许修改站点全局配置/作者资料（默认 false，硬拦截）。 */
  allowSiteConfigWrite: boolean;
  /** 主人博客本体写操作策略：approval（提案+主人新消息点头）/ readonly / open。 */
  siteWritePolicy: SiteWritePolicy;
  /** 待批准博客修改提案有效期（分钟，默认 60）。 */
  approvalTtlMinutes: number;
  /** 写日记成功后是否自动顺带上报一次 writing 状态（默认 true）。 */
  autoStatusOnDiary: boolean;
  /** 是否开启每日日记提醒（默认 true）。 */
  diaryRemindEnabled: boolean;
  /** 每日从几点（0–23）开始检查并提醒写日记，默认 22。 */
  diaryRemindHour: number;
}

export const DEFAULTS: BlogWorldConfig = {
  enabled: false,
  apiBaseUrl: 'http://127.0.0.1:4321',
  publicSiteUrl: '',
  apiToken: '',
  apiTokenEnv: 'BLOG_CORTICO_TOKEN',
  cliMode: 'docker',
  dockerContainer: 'caokitten-blog-app-1',
  localDir: '/opt/caokitten-blog',
  sshTarget: '',
  sshKey: '',
  cliTimeoutMs: 20_000,
  defaultDiaryVisibility: 'public',
  allowDirectPostPublish: false,
  allowSiteConfigWrite: false,
  siteWritePolicy: 'approval',
  approvalTtlMinutes: 60,
  autoStatusOnDiary: true,
  diaryRemindEnabled: true,
  diaryRemindHour: 22,
};

function str(v: unknown, fallback = ''): string {
  if (typeof v === 'string') {
    const s = v.trim();
    return s || fallback;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return fallback;
}

function bool(v: unknown, fallback: boolean): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (['1', 'true', 'on', 'yes'].includes(s)) return true;
    if (['0', 'false', 'off', 'no'].includes(s)) return false;
  }
  return fallback;
}

function intIn(v: unknown, fallback: number, min: number, max: number): number {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

let botConfigCache: { file: string; mtimeMs: number; ownerQq: string; cottageConv: string } | null = null;

function readBotConfigFacts(botDir?: string): { ownerQq: string; cottageConv: string } {
  const dir = typeof botDir === 'string' ? botDir.trim() : '';
  if (!dir) return { ownerQq: '', cottageConv: '' };
  const file = join(dir, 'config.json');
  try {
    const st = statSync(file);
    if (botConfigCache && botConfigCache.file === file && botConfigCache.mtimeMs === st.mtimeMs) {
      return { ownerQq: botConfigCache.ownerQq, cottageConv: botConfigCache.cottageConv };
    }
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, any>;
    const ownerQq = typeof raw?.owner?.qq === 'string' ? raw.owner.qq.trim() : '';
    const cottage = raw?.worlds?.cottage;
    const cottageOn = Boolean(cottage && typeof cottage === 'object' && cottage.enabled !== false);
    const cottageConv = cottageOn ? String(cottage?.location?.conv ?? '').trim() : '';
    botConfigCache = { file, mtimeMs: st.mtimeMs, ownerQq, cottageConv };
    return { ownerQq, cottageConv };
  } catch {
    return { ownerQq: '', cottageConv: '' };
  }
}

/** 读取全局 `<botDir>/config.json` 顶层的 `owner.qq`（按 mtime 轻量缓存）。 */
export function readGlobalOwnerQq(botDir?: string): string {
  return readBotConfigFacts(botDir).ownerQq;
}

/** 读取已启用的小屋群会话 `worlds.cottage.location.conv`（未启用返回空串）。 */
export function readCottageConv(botDir?: string): string {
  return readBotConfigFacts(botDir).cottageConv;
}

export function resolveConfig(raw: unknown): BlogWorldConfig {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const cliRaw = str(src.cliMode, DEFAULTS.cliMode);
  const cliMode: CliMode =
    cliRaw === 'docker' || cliRaw === 'ssh' || cliRaw === 'local' || cliRaw === 'disabled'
      ? cliRaw
      : 'disabled';
  const visRaw = str(src.defaultDiaryVisibility, DEFAULTS.defaultDiaryVisibility);
  if (visRaw !== 'private' && visRaw !== 'public') throw new Error('defaultDiaryVisibility 必须为 public 或 private');
  const defaultDiaryVisibility: DiaryVisibility = visRaw;

  const policyRaw = str(src.siteWritePolicy, DEFAULTS.siteWritePolicy);
  if (policyRaw !== 'readonly' && policyRaw !== 'approval' && policyRaw !== 'open') {
    throw new Error('siteWritePolicy 必须为 readonly、approval 或 open');
  }
  const siteWritePolicy: SiteWritePolicy = policyRaw;

  return {
    enabled: src.enabled !== false,
    apiBaseUrl: trimSlash(str(src.apiBaseUrl, DEFAULTS.apiBaseUrl)),
    publicSiteUrl: trimSlash(str(src.publicSiteUrl, DEFAULTS.publicSiteUrl)),
    apiToken: typeof src.apiToken === 'string' ? src.apiToken.trim() : '',
    apiTokenEnv: str(src.apiTokenEnv, DEFAULTS.apiTokenEnv),
    cliMode,
    dockerContainer: str(src.dockerContainer, DEFAULTS.dockerContainer),
    localDir: str(src.localDir, DEFAULTS.localDir),
    sshTarget: str(src.sshTarget, DEFAULTS.sshTarget),
    sshKey: str(src.sshKey, DEFAULTS.sshKey),
    cliTimeoutMs: intIn(src.cliTimeoutMs, DEFAULTS.cliTimeoutMs, 2000, 120_000),
    defaultDiaryVisibility,
    allowDirectPostPublish: bool(src.allowDirectPostPublish, DEFAULTS.allowDirectPostPublish),
    allowSiteConfigWrite: bool(src.allowSiteConfigWrite, DEFAULTS.allowSiteConfigWrite),
    siteWritePolicy,
    approvalTtlMinutes: intIn(src.approvalTtlMinutes, DEFAULTS.approvalTtlMinutes, 5, 1440),
    autoStatusOnDiary: bool(src.autoStatusOnDiary, DEFAULTS.autoStatusOnDiary),
    diaryRemindEnabled: bool(src.diaryRemindEnabled, DEFAULTS.diaryRemindEnabled),
    diaryRemindHour: intIn(src.diaryRemindHour, DEFAULTS.diaryRemindHour, 0, 23),
  };
}

/** 现读令牌（配置直填优先，否则读环境变量），永不在日志中回显。 */
export function resolveApiToken(cfg: BlogWorldConfig): string {
  if (cfg.apiToken) return cfg.apiToken;
  if (cfg.apiTokenEnv && typeof process.env[cfg.apiTokenEnv] === 'string') {
    return process.env[cfg.apiTokenEnv]!.trim();
  }
  return '';
}

export function defaultConfig(): Record<string, unknown> {
  return { ...DEFAULTS };
}

export const BLOG_CONFIG_GROUP: ConfigGroup = {
  id: 'world:blog',
  owner: 'world:blog',
  schema: {
    type: 'object',
    title: '个人博客 · 小鱼的窝',
    description:
      '连接 caokitten-blog：小鱼日记/名片/状态与侧栏便签可自主使用；主人的个人博客本体（文章、短句、关于页、友链、作品、备份）受写权限策略保护。',
    properties: {
      'worlds.blog.apiBaseUrl': {
        type: 'string',
        title: '博客内部 API 地址',
        description: '服务端直连容器回环口，默认 http://127.0.0.1:4321。',
        'x-hot': true,
      },
      'worlds.blog.publicSiteUrl': {
        type: 'string',
        title: '博客公开访问域名/地址',
        description: '用于生成日记或文章链接（例如 https://blog.example.org）。',
        'x-hot': true,
      },
      'worlds.blog.apiTokenEnv': {
        type: 'string',
        title: 'API Token 环境变量名',
        description: '对应博客容器 CORTICO_TOKEN 的环境变量名，默认 BLOG_CORTICO_TOKEN。',
        'x-hot': true,
      },
      'worlds.blog.cliMode': {
        type: 'string',
        title: 'CLI 执行通道',
        enum: ['docker', 'ssh', 'local', 'disabled'],
        description: 'docker（同机容器）、ssh（远端容器）、local（本地 Node 24）、disabled（仅 HTTP）。',
        'x-hot': true,
      },
      'worlds.blog.dockerContainer': {
        type: 'string',
        title: '博客容器名（docker 模式）',
        description: '默认 caokitten-blog-app-1。',
        'x-hot': true,
      },
      'worlds.blog.defaultDiaryVisibility': {
        type: 'string',
        title: '新日记默认可见性',
        enum: ['public', 'private'],
        description: 'public（公开展示在小鱼的窝）或 private（要求 CLI 支持直接创建隐藏日记）。',
        'x-hot': true,
      },
      'worlds.blog.siteWritePolicy': {
        type: 'string',
        title: '博客本体写权限（文章/短句/关于/友链/作品/备份）',
        enum: ['approval', 'readonly', 'open'],
        description:
          'approval（默认：仅记录提案，须主人在私聊/控制台/小屋新发消息点头后才能写）、readonly（彻底只读）、open（直接放行）。不影响小鱼日记、名片、状态与侧栏便签。',
        'x-hot': true,
      },
      'worlds.blog.approvalTtlMinutes': {
        type: 'integer',
        title: '博客修改提案有效期（分钟）',
        description: 'approval 模式下提案等待主人点头的时间上限（5–1440，默认 60 分钟）。',
        minimum: 5,
        maximum: 1440,
        'x-hot': true,
      },
      'worlds.blog.allowDirectPostPublish': {
        type: 'boolean',
        title: '允许直接发布正式文章',
        description: '关闭时 blog_post_save 一律存为草稿，需另行调用 blog_post_state 发布。',
        'x-hot': true,
      },
      'worlds.blog.autoStatusOnDiary': {
        type: 'boolean',
        title: '写日记后自动更新小鱼状态',
        description: '开启后新建公开日记成功会顺带上报一次 writing 状态。',
        'x-hot': true,
      },
      'worlds.blog.diaryRemindEnabled': {
        type: 'boolean',
        title: '每日日记提醒',
        description: '开启后每天到指定小时检查「小鱼的窝」今天是否已写日记；未写才推一条内部提醒（一天最多一次，已写不打扰）。',
        'x-hot': true,
      },
      'worlds.blog.diaryRemindHour': {
        type: 'integer',
        title: '日记提醒时间（小时，0–23）',
        description: '按部署时区（默认东八区）每天从几点起检查并提醒，默认 22 点。',
        minimum: 0,
        maximum: 23,
        'x-hot': true,
      },
    },
  },
};
