/**
 * 个人博客与「小鱼的窝」配置与 WebUI 配置组。
 *
 * 零外部依赖；全部字段均可热读取（resolveConfig 从 ctx.cfg 现读）。
 */
import type { ConfigGroup } from 'cortico/core/types.ts';

export const BLOG_ID = 'blog';

export type CliMode = 'docker' | 'ssh' | 'local' | 'disabled';
export type DiaryVisibility = 'public' | 'private';

export interface BlogWorldConfig {
  enabled: boolean;
  /** 博客内部 API 根地址（服务端默认 http://127.0.0.1:4321）。 */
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
  /** 写日记成功后是否自动顺带上报一次 writing 状态（默认 true）。 */
  autoStatusOnDiary: boolean;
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
  autoStatusOnDiary: true,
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
    autoStatusOnDiary: bool(src.autoStatusOnDiary, DEFAULTS.autoStatusOnDiary),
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
      '连接 caokitten-blog：公开日记与在线状态走 HTTP 集成接口，日记检索/编辑/显隐与博客文章管理走 CLI。',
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
    },
  },
};
