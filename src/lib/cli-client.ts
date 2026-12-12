/**
 * caokitten-blog 管理 CLI 客户端（对应博客 cli/server.ts JSON 协议）。
 *
 * 安全设计：
 * - 全部子进程使用 spawn 参数数组（无 shell 拼接，杜绝命令注入）；
 * - 命令白名单硬限制：永久禁止 `post purge`、`backup restore`、`backup download`、`export`、
 *   以及默认禁用 `config push` / `profile push`。
 */
import { spawn } from 'node:child_process';
import { resolveApiToken, type BlogWorldConfig } from '../config.ts';

export interface CliRequest {
  cmd: string;
  args: string[];
  yes?: boolean;
  version?: number;
  data?: unknown;
  body?: string;
  images?: Record<string, string>;
  image?: string;
}

export type CliRunner = (req: CliRequest, cfg: BlogWorldConfig) => Promise<unknown>;

const READ_COMMANDS = new Set([
  'status',
  'doctor',
  'post list',
  'post history',
  'post pull',
  'quote list',
  'about pull',
  'friend list',
  'project list',
  'backup list',
  'xiaoyu profile pull',
  'xiaoyu diary list',
]);

const WRITE_COMMANDS = new Set([
  'post upload',
  'post publish',
  'post unpublish',
  'post delete',
  'post restore',
  'note set',
  'quote add',
  'quote edit',
  'quote remove',
  'about push',
  'friend add',
  'friend remove',
  'project sync',
  'project hide',
  'project show',
  'backup create',
  'xiaoyu diary private',
  'xiaoyu diary upload',
  'xiaoyu diary hide',
  'xiaoyu diary unpublish',
  'xiaoyu diary publish',
  'xiaoyu diary delete',
  'xiaoyu diary restore',
  'xiaoyu profile push',
  'xiaoyu status set',
  'xiaoyu asset upload',
]);

const SITE_CONFIG_COMMANDS = new Set([
  'config pull',
  'config push',
  'profile pull',
  'profile push',
]);

/** 永远不允许模型触发的破坏性命令。 */
const HARD_DENIED_COMMANDS = new Set([
  'post purge',
  'backup restore',
  'backup download',
  'export',
]);

export function assertCliCommandAllowed(cmd: string, cfg: BlogWorldConfig): void {
  if (HARD_DENIED_COMMANDS.has(cmd)) {
    throw new Error(`安全策略禁止通过智能体执行高危博客命令「${cmd}」`);
  }
  if (SITE_CONFIG_COMMANDS.has(cmd)) {
    if (!cfg.allowSiteConfigWrite) {
      throw new Error(`站点全局配置命令「${cmd}」未开放（worlds.blog.allowSiteConfigWrite=false）`);
    }
    return;
  }
  if (!READ_COMMANDS.has(cmd) && !WRITE_COMMANDS.has(cmd)) {
    throw new Error(`未列入白名单的博客 CLI 命令「${cmd}」`);
  }
}

function cleanStderr(raw: string): string {
  return raw
    .split(/\r?\n/)
    .filter((line) => {
      const s = line.trim();
      return s && !s.includes('ExperimentalWarning: SQLite') && !s.includes('--trace-warnings');
    })
    .join('\n')
    .trim();
}

function defaultRunner(req: CliRequest, cfg: BlogWorldConfig): Promise<unknown> {
  if (cfg.cliMode === 'disabled') {
    return Promise.reject(new Error('博客 CLI 通道已禁用（cliMode=disabled）'));
  }

  let command = '';
  let args: string[] = [];
  let cwd: string | undefined;

  if (cfg.cliMode === 'docker') {
    if (!/^[\w.-]+$/.test(cfg.dockerContainer)) {
      return Promise.reject(new Error(`非法的容器名：${cfg.dockerContainer}`));
    }
    command = 'docker';
    args = ['exec', '-i', cfg.dockerContainer, 'node', 'cli/server.ts'];
  } else if (cfg.cliMode === 'local') {
    command = process.execPath;
    args = ['cli/server.ts'];
    cwd = cfg.localDir;
  } else if (cfg.cliMode === 'ssh') {
    if (!/^[a-zA-Z0-9_][\w.@:-]*$/.test(cfg.sshTarget)) {
      return Promise.reject(new Error('cliMode=ssh 时必须配置 worlds.blog.sshTarget'));
    }
    if (!/^\/[\w./-]+$/.test(cfg.localDir) || cfg.localDir.includes('..')) {
      return Promise.reject(new Error(`非法的远端目录：${cfg.localDir}`));
    }
    command = 'ssh';
    args = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8'];
    if (cfg.sshKey) args.push('-i', cfg.sshKey);
    args.push(cfg.sshTarget, `cd ${cfg.localDir} && docker compose exec -T app node cli/server.ts`);
  }

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`博客 CLI「${req.cmd}」执行超时（>${cfg.cliTimeoutMs} ms）`));
    }, cfg.cliTimeoutMs);

    child.stdout.on('data', (d: Buffer) => chunks.push(d));
    child.stderr.on('data', (d: Buffer) => errChunks.push(d));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`启动博客 CLI 失败：${err.message}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(chunks).toString('utf8').trim();
      const stderr = cleanStderr(Buffer.concat(errChunks).toString('utf8'));
      if (code !== 0) {
        reject(new Error(stderr || `博客 CLI「${req.cmd}」退出码 ${String(code)}`));
        return;
      }
      if (!stdout) {
        reject(new Error(`博客 CLI「${req.cmd}」返回空输出`));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error(`博客 CLI「${req.cmd}」返回非 JSON`));
      }
    });

    child.stdin.on('error', () => child.kill());
    child.stdin.end(JSON.stringify(req));
  });
}

export class BlogCliClient {
  private readonly getCfg: () => BlogWorldConfig;
  private readonly runner: CliRunner;

  constructor(getCfg: () => BlogWorldConfig, runner?: CliRunner) {
    this.getCfg = getCfg;
    this.runner = runner ?? defaultRunner;
  }

  async call<T = unknown>(req: CliRequest): Promise<T> {
    const cfg = this.getCfg();
    assertCliCommandAllowed(req.cmd, cfg);
    try {
      return (await this.runner(req, cfg)) as T;
    } catch (error) {
      const token = resolveApiToken(cfg);
      const message = error instanceof Error ? error.message : '博客 CLI 调用失败';
      throw new Error(token ? message.replaceAll(token, '[redacted]') : message);
    }
  }
}
