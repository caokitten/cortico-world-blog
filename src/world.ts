/**
 * 「个人博客 · 小鱼的窝」World 主类。
 *
 * 原则：
 * - webUi() 保持纯同步、零网络/子进程 I/O（O(1)），只读内存快照；
 * - start() 时后台刷新一次快照，并在写操作成功时异步刷新快照；
 * - 工具集 = 7 个 diary_*（接管日记）+ 14 个 blog_*（小鱼的窝与博客管理）。
 */
import { fileURLToPath } from 'node:url';
import type { ToolDef, World, WorldHost } from 'cortico/core/types.ts';
import {
  BLOG_CONFIG_GROUP,
  BLOG_ID,
  resolveApiToken,
  resolveConfig,
  type BlogWorldConfig,
} from './config.ts';
import { BlogApiClient } from './lib/api-client.ts';
import { BlogCliClient, type CliRunner } from './lib/cli-client.ts';
import { createDiaryTools } from './lib/diary-tools.ts';
import { createBlogTools, XIAOYU_STATES } from './lib/blog-tools.ts';

const ENV_PROMPT_PATH = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));

export interface BlogWorldCtx {
  cfg?: unknown;
  botDir?: string;
  dataDir?: string;
  timezone?: string;
  log?: {
    info?: (msg: string, meta?: unknown) => void;
    warn?: (msg: string, meta?: unknown) => void;
    debug?: (msg: string, meta?: unknown) => void;
  };
  /** 测试注入：覆盖底层 HTTP fetch 与 CLI runner。 */
  fetchImpl?: typeof fetch;
  cliRunner?: CliRunner;
}

interface CachedSnapshot {
  healthy: boolean;
  posts: number | null;
  drafts: number | null;
  diaries: number | null;
  xiaoyuState: string;
  latestDiaryId: string | null;
  lastError: string;
}

export class BlogWorld implements World {
  readonly id = BLOG_ID;

  private readonly ctx: BlogWorldCtx;
  private readonly api: BlogApiClient;
  private readonly cli: BlogCliClient;
  private host: WorldHost | null = null;
  private refreshing: Promise<void> | null = null;
  private snapshot: CachedSnapshot = {
    healthy: false,
    posts: null,
    drafts: null,
    diaries: null,
    xiaoyuState: 'unknown',
    latestDiaryId: null,
    lastError: '',
  };

  constructor(ctx: BlogWorldCtx = {}) {
    this.ctx = ctx ?? {};
    this.api = new BlogApiClient({
      baseUrl: () => this.cfg.apiBaseUrl,
      token: () => resolveApiToken(this.cfg),
      fetchImpl: this.ctx.fetchImpl,
    });
    this.cli = new BlogCliClient(() => this.cfg, this.ctx.cliRunner);
  }

  private get cfg(): BlogWorldConfig {
    return resolveConfig(this.ctx.cfg);
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    void this.refreshSnapshot();
  }

  async stop(): Promise<void> {
    this.host = null;
  }

  /** 异步刷新轻量状态快照，供 envPromptVars 与 webUi 同步读取。 */
  refreshSnapshot(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const cfg = this.cfg;
      try {
        const [health, xs] = await Promise.all([
          this.api.health().catch(() => ({ ok: false })),
          this.api.getStatus().catch(() => null),
        ]);
        let cliStat: Record<string, any> | null = null;
        if (cfg.cliMode !== 'disabled') {
          cliStat = await this.cli
            .call<Record<string, any>>({ cmd: 'status', args: [] })
            .catch(() => null);
        }
        this.snapshot = {
          healthy: Boolean(health?.ok),
          posts: typeof cliStat?.posts === 'number' ? cliStat.posts : null,
          drafts: typeof cliStat?.drafts === 'number' ? cliStat.drafts : null,
          diaries: typeof cliStat?.diaries === 'number' ? cliStat.diaries : null,
          xiaoyuState: (XIAOYU_STATES as readonly string[]).includes(xs?.state ?? '') ? xs!.state : 'unknown',
          latestDiaryId: xs?.latest && /^[a-f0-9-]{36}$/.test(xs.latest) ? xs.latest : null,
          lastError: '',
        };
      } catch (err) {
        this.snapshot = {
          ...this.snapshot,
          healthy: false,
          lastError: (err as Error)?.message ?? String(err),
        };
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  tools(): ToolDef[] {
    const onChanged = () => {
      void this.refreshSnapshot();
    };
    return [
      ...createDiaryTools({
        getCfg: () => this.cfg,
        timezone: () => this.ctx.timezone || 'Asia/Shanghai',
        api: this.api,
        cli: this.cli,
        onDiaryChanged: onChanged,
      }),
      ...createBlogTools({
        getCfg: () => this.cfg,
        api: this.api,
        cli: this.cli,
        mediaRoots: () => ({
          botDir: this.ctx.botDir,
          dataDir: this.ctx.dataDir,
        }),
        onStatusChanged: onChanged,
      }),
    ];
  }

  envPromptVars(): Record<string, string> {
    const cfg = this.cfg;
    const s = this.snapshot;
    const diarySummary =
      s.diaries !== null
        ? `当前已有 ${s.diaries} 篇日记${s.latestDiaryId ? `（最新公开 id=${s.latestDiaryId}）` : ''}。`
        : '';
    const xiaoyuStatus =
      s.xiaoyuState !== 'unknown'
        ? s.xiaoyuState
        : '未知（可用 blog_status 查看）';
    return {
      siteUrl: cfg.publicSiteUrl || '未配置公开网址',
      diarySummary,
      xiaoyuStatus,
    };
  }

  /** 纯同步、O(1) 返回面板声明与缓存状态灯。 */
  webUi(language?: string): any {
    const en = language === 'en';
    const cfg = this.cfg;
    const s = this.snapshot;
    const hasToken = resolveApiToken(cfg).length >= 32;

    return {
      label: en ? 'Blog & Xiaoyu' : '博客 · 小鱼的窝',
      lamps: [
        {
          label: en ? 'Blog API' : '博客 HTTP 接口',
          state: s.healthy && hasToken ? 'online' : s.healthy ? 'warn' : 'offline',
          hint: !hasToken
            ? en
              ? `missing token (${cfg.apiTokenEnv})`
              : `缺少写令牌（环境变量 ${cfg.apiTokenEnv}）`
            : s.healthy
              ? `${cfg.apiBaseUrl} · ${cfg.publicSiteUrl}`
              : s.lastError || (en ? 'unreachable' : '连接异常'),
        },
        {
          label: en ? 'CLI Channel' : 'CLI 管理通道',
          state: cfg.cliMode === 'disabled' ? 'offline' : 'online',
          hint:
            cfg.cliMode === 'docker'
              ? `docker:${cfg.dockerContainer}`
              : `${cfg.cliMode}`,
        },
      ],
      badges: [
        {
          label: en ? 'Diaries' : '日记',
          value: s.diaries ?? '-',
          tone: s.diaries ? 'on' : 'plain',
        },
        {
          label: en ? 'Posts' : '文章',
          value: s.posts ?? '-',
          tone: s.posts ? 'on' : 'plain',
        },
        {
          label: en ? 'Xiaoyu' : '状态',
          value: s.xiaoyuState,
          tone: s.xiaoyuState !== 'idle' && s.xiaoyuState !== 'unknown' ? 'on' : 'plain',
        },
      ],
      config: [BLOG_CONFIG_GROUP],
      promptDocs: [
        {
          key: 'worlds.blog.envPrompt',
          title: en ? 'Blog & Xiaoyu · env prompt' : '个人博客与小鱼的窝 · 环境提示词',
          description: en
            ? 'How to write/read Xiaoyu diaries (public vs private) and manage blog posts safely.'
            : '小鱼日记（公开/私密迁移后写法）、状态同步与个人博客文章管理规则。',
          path: ENV_PROMPT_PATH,
          role: 'envPrompt' as const,
          vars: [
            { name: 'siteUrl', description: '博客对外访问地址' },
            { name: 'diarySummary', description: '当前日记总数摘要' },
            { name: 'xiaoyuStatus', description: '小鱼当前在线状态' },
          ],
        },
      ],
    };
  }
}
