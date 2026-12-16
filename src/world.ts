/**
 * 「个人博客 · 小鱼的窝」World 主类。
 *
 * 原则：
 * - webUi() 保持纯同步、零网络/子进程 I/O（O(1)），只读内存快照与本地提案计数；
 * - start() 时后台刷新一次快照，并在写操作成功时异步刷新快照；
 * - 工具集 = 7 个 diary_*（接管日记）+ 17 个 blog_*（小鱼自留地、便签、受控博客写操作与审批）。
 */
import { fileURLToPath } from 'node:url';
import type { ToolDef, World, WorldHost } from 'cortico/core/types.ts';
import {
  BLOG_CONFIG_GROUP,
  BLOG_ID,
  readCottageConv,
  readGlobalOwnerQq,
  resolveApiToken,
  resolveConfig,
  type BlogWorldConfig,
} from './config.ts';
import { BlogApiClient } from './lib/api-client.ts';
import { BlogCliClient, type CliRunner } from './lib/cli-client.ts';
import { createDiaryTools, dayInTz, type DiaryRecord } from './lib/diary-tools.ts';
import { createBlogTools, XIAOYU_STATES } from './lib/blog-tools.ts';
import { BlogBodyChunkStore } from './lib/body-chunks.ts';
import { BlogWriteProposalStore } from './lib/write-proposals.ts';
import {
  DiaryRemindStateStore,
  formatDiaryRemindText,
  localDayAndHour,
  shouldRemindDiary,
} from './lib/remind.ts';

const ENV_PROMPT_PATH = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));
const REMIND_CHECK_INTERVAL_MS = 10 * 60_000;
const REMIND_BOOT_DELAY_MS = 45_000;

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
  /** 测试注入：覆盖底层 HTTP fetch、CLI runner 与时钟。 */
  fetchImpl?: typeof fetch;
  cliRunner?: CliRunner;
  now?: () => number;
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
  private readonly remindStore: DiaryRemindStateStore;
  private readonly proposals: BlogWriteProposalStore;
  private readonly chunks: BlogBodyChunkStore;
  private host: WorldHost | null = null;
  private refreshing: Promise<void> | null = null;
  private remindTimer: ReturnType<typeof setInterval> | null = null;
  private remindBootTimer: ReturnType<typeof setTimeout> | null = null;
  private checkingRemind = false;
  private lastRemindedDate = '';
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
    this.remindStore = new DiaryRemindStateStore(this.ctx.dataDir ?? '.');
    this.proposals = new BlogWriteProposalStore(this.ctx.dataDir ?? '.', this.ctx.now);
    this.chunks = new BlogBodyChunkStore(this.ctx.dataDir ?? '.', this.ctx.now);
    this.lastRemindedDate = this.remindStore.readDate();
  }

  private get cfg(): BlogWorldConfig {
    return resolveConfig(this.ctx.cfg);
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.lastRemindedDate = this.remindStore.readDate();
    this.startReminder();
    void this.refreshSnapshot();
  }

  async stop(): Promise<void> {
    if (this.remindTimer) clearInterval(this.remindTimer);
    if (this.remindBootTimer) clearTimeout(this.remindBootTimer);
    this.remindTimer = null;
    this.remindBootTimer = null;
    this.host = null;
  }

  private startReminder(): void {
    if (this.remindTimer) clearInterval(this.remindTimer);
    if (this.remindBootTimer) clearTimeout(this.remindBootTimer);
    // 定时器常驻以便面板开启开关后下一拍立即热生效；关掉时 checkDiaryReminder 直接短路零开销。
    this.remindTimer = setInterval(() => {
      void this.checkDiaryReminder();
    }, REMIND_CHECK_INTERVAL_MS);
    this.remindTimer.unref?.();
    this.remindBootTimer = setTimeout(() => {
      void this.checkDiaryReminder();
    }, REMIND_BOOT_DELAY_MS);
    this.remindBootTimer.unref?.();
  }

  /** 检查今天是否需要提醒写日记（供定时器与测试共用）。 */
  async checkDiaryReminder(): Promise<{ pushed: boolean; reason: string }> {
    if (!this.host) return { pushed: false, reason: 'not-started' };
    if (this.checkingRemind) return { pushed: false, reason: 'busy' };
    const cfg = this.cfg;
    const tz = this.ctx.timezone || 'Asia/Shanghai';
    const nowMs = this.ctx.now ? this.ctx.now() : Date.now();
    const { today, hour } = localDayAndHour(tz, nowMs);

    if (!cfg.diaryRemindEnabled) return { pushed: false, reason: 'disabled' };
    if (hour < cfg.diaryRemindHour) return { pushed: false, reason: 'before-hour' };
    if (this.lastRemindedDate === today) return { pushed: false, reason: 'already-reminded' };

    this.checkingRemind = true;
    try {
      let rows: DiaryRecord[];
      if (cfg.cliMode !== 'disabled') {
        rows = ((await this.cli.call<DiaryRecord[]>({ cmd: 'xiaoyu diary list', args: [] })) || []).filter(
          (d) => !d.deleted,
        );
      } else {
        rows = await this.api.getPublicDiaries();
      }
      rows.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));

      const hasTodayDiary = rows.some((d) => dayInTz(d.publishedAt, tz) === today);
      if (
        !shouldRemindDiary({
          today,
          nowHour: hour,
          remindEnabled: cfg.diaryRemindEnabled,
          remindHour: cfg.diaryRemindHour,
          hasTodayDiary,
          lastRemindedDate: this.lastRemindedDate,
        })
      ) {
        return { pushed: false, reason: hasTodayDiary ? 'already-written' : 'skipped' };
      }

      const lastDiaryDate = rows[0] ? dayInTz(rows[0].publishedAt, tz) : '';
      const text = formatDiaryRemindText({
        today,
        totalDiaries: rows.length,
        lastDiaryDate,
        remindHour: cfg.diaryRemindHour,
      });

      // 先落盘再推事件，宁可少提醒一次也不重复轰炸。
      this.lastRemindedDate = today;
      this.remindStore.saveDate(today);
      await this.host.pushEvent({
        type: 'blog.diary_remind',
        ts: new Date(nowMs).toISOString(),
        source: BLOG_ID,
        origin: 'internal',
        text,
        meta: { date: today, totalDiaries: rows.length, remindHour: cfg.diaryRemindHour },
      });
      return { pushed: true, reason: 'pushed' };
    } catch (err) {
      this.ctx.log?.warn?.(`日记提醒检查失败：${(err as Error)?.message ?? String(err)}`);
      return { pushed: false, reason: 'error' };
    } finally {
      this.checkingRemind = false;
    }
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
        proposals: this.proposals,
        chunks: this.chunks,
        getEventStore: () => (this.host as any)?.store,
        getOwnerCtxOpts: () => ({
          cottageConv: readCottageConv(this.ctx.botDir),
          ownerUid: readGlobalOwnerQq(this.ctx.botDir),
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
    const siteWritePolicyNote =
      cfg.siteWritePolicy === 'readonly'
        ? '当前博客本体写策略为 readonly（代码层只读锁定：文章/短句/关于页/友链/作品/备份均不可写）。'
        : cfg.siteWritePolicy === 'open'
          ? '当前博客本体写策略为 open（仍受“未经主人明确委托不动手”及文章草稿线约束）。'
          : '当前博客本体写策略为 approval（文章/短句/关于页/友链/作品/备份均须先提案，等主人在私聊、控制台或小屋新发消息点头后调 blog_write_approve 才生效）。';
    return {
      siteUrl: cfg.publicSiteUrl || '未配置公开网址',
      diarySummary,
      xiaoyuStatus,
      siteWritePolicyNote,
    };
  }

  /** 纯同步、O(1) 返回面板声明与缓存状态灯。 */
  webUi(language?: string): any {
    const en = language === 'en';
    const cfg = this.cfg;
    const s = this.snapshot;
    const hasToken = resolveApiToken(cfg).length >= 32;
    const pendingWrites = this.proposals.pendingCount();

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
        {
          label: en ? 'Diary Reminder' : '日记提醒',
          state: cfg.diaryRemindEnabled ? 'online' : 'offline',
          hint: cfg.diaryRemindEnabled
            ? en
              ? `daily after ${String(cfg.diaryRemindHour).padStart(2, '0')}:00 (last: ${this.lastRemindedDate || 'none'})`
              : `每天 ${String(cfg.diaryRemindHour).padStart(2, '0')}:00 后检查（上次：${this.lastRemindedDate || '未触发'}）`
            : en
              ? 'disabled in config'
              : '已在配置中关闭',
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
        {
          label: en ? 'Site Write' : '博客写',
          value: cfg.siteWritePolicy,
          tone: cfg.siteWritePolicy === 'open' ? 'plain' : 'on',
        },
        {
          label: en ? 'Pending' : '待批写',
          value: pendingWrites,
          tone: pendingWrites ? 'on' : 'plain',
        },
        {
          label: en ? 'Remind' : '提醒',
          value: cfg.diaryRemindEnabled ? `${String(cfg.diaryRemindHour).padStart(2, '0')}:00` : 'off',
          tone: cfg.diaryRemindEnabled ? 'on' : 'off',
        },
      ],
      config: [BLOG_CONFIG_GROUP],
      promptDocs: [
        {
          key: 'worlds.blog.envPrompt',
          title: en ? 'Blog & Xiaoyu · env prompt' : '个人博客与小鱼的窝 · 环境提示词',
          description: en
            ? 'Boundaries between Xiaoyu’s space and the owner’s blog posts/site management.'
            : '小鱼的窝（自留地）、侧栏便签与主人博客本体（审批闸门）的边界规则。',
          path: ENV_PROMPT_PATH,
          role: 'envPrompt' as const,
          vars: [
            { name: 'siteUrl', description: '博客对外访问地址' },
            { name: 'diarySummary', description: '当前日记总数摘要' },
            { name: 'xiaoyuStatus', description: '小鱼当前在线状态' },
            { name: 'siteWritePolicyNote', description: '当前博客本体写权限策略说明' },
          ],
        },
      ],
    };
  }
}
