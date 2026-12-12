/**
 * caokitten-blog HTTP v1 集成客户端（对应博客 docs/cortico.md）。
 *
 * 规则：
 * - 日志与错误信息绝不输出 Bearer Token；
 * - 写日记正文不允许携带 Markdown 图片语法（`![` / `[ref]:`），须先上传资产传 `assets` 数组。
 */
export type XiaoyuState = 'idle' | 'happy' | 'sleeping' | 'thinking' | 'reading' | 'writing';

export interface XiaoyuProfile {
  name?: string;
  english?: string;
  avatar?: string;
  portrait?: string;
  bio?: string;
  birthday?: string;
  personality?: string;
  likes?: string;
  mood?: string;
  [k: string]: unknown;
}

export interface XiaoyuStatus {
  state: XiaoyuState;
  text?: string;
  mood?: string;
  updatedAt?: string | null;
  latest?: string | null;
}

export interface PublicDiary {
  id: string;
  title: string;
  content: string;
  assets: string[];
  mood?: string;
  weather?: string;
  publishedAt: string;
  source: 'cli' | 'cortico';
}

export interface CreateDiaryInput {
  externalId: string;
  title: string;
  content: string;
  mood?: string;
  weather?: string;
  publishedAt: string;
  assets?: string[];
}

export interface CreateDiaryResult {
  id: string;
  duplicate: boolean;
}

export interface ApiClientDeps {
  baseUrl: () => string;
  token: () => string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_IMAGE_MIME = /^image\/(jpeg|png|gif|webp)$/i;
export const FORBIDDEN_DIARY_IMG_RE = /!\[|^\s*\[.*\]:/m;

function statusHint(code: number, action: string): string {
  switch (code) {
    case 400:
      return `${action}被博客接口拒绝（400）：字段格式、时间或资源 ID 不合规。`;
    case 401:
      return `${action}鉴权失败（401）：CORTICO_TOKEN 与博客服务端不一致。`;
    case 405:
      return `${action}被拒绝（405）：接口路径或请求方法未开放。`;
    case 409:
      return `${action}发生冲突（409）：相同 externalId 已存在但内容不同；请改用 diary_edit 或更换内容。`;
    case 413:
      return `${action}失败（413）：请求体超过博客大小限制（JSON ≤ 256 KiB / 图片 ≤ 10 MiB）。`;
    case 415:
      return `${action}失败（415）：Content-Type 不受支持。`;
    case 429:
      return `${action}触发博客限流（429）：每分钟最多 60 次写请求，请稍后再试。`;
    case 503:
      return `${action}不可用（503）：博客服务端未配置有效的 CORTICO_TOKEN（至少 32 字符）。`;
    default:
      return `${action}失败（HTTP ${code}）。`;
  }
}

export class BlogApiClient {
  private readonly getBaseUrl: () => string;
  private readonly getToken: () => string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(deps: ApiClientDeps) {
    this.getBaseUrl = deps.baseUrl;
    this.getToken = deps.token;
    this.fetchFn = deps.fetchImpl ?? fetch;
    this.timeoutMs = deps.timeoutMs ?? 15_000;
  }

  private url(path: string): string {
    const base = this.getBaseUrl().replace(/\/+$/, '');
    return `${base}/api/v1${path}`;
  }

  private async requestJson<T>(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    action: string,
    body?: unknown,
    requireAuth = false,
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (requireAuth) {
      const token = this.getToken();
      if (!token || token.length < 32) {
        throw new Error(`${action}失败：未配置长度 ≥ 32 的 BLOG_CORTICO_TOKEN。`);
      }
      headers.Authorization = `Bearer ${token}`;
    }
    const init: RequestInit = {
      method,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await this.fetchFn(this.url(path), init);
    if (!res.ok) {
      throw new Error(statusHint(res.status, action));
    }
    return (await res.json()) as T;
  }

  async health(): Promise<{ ok: boolean }> {
    return this.requestJson<{ ok: boolean }>('GET', '/health', '博客健康检查');
  }

  async getProfile(): Promise<XiaoyuProfile> {
    return this.requestJson<XiaoyuProfile>('GET', '/xiaoyu/profile', '读取小鱼名片');
  }

  async getStatus(): Promise<XiaoyuStatus> {
    return this.requestJson<XiaoyuStatus>('GET', '/xiaoyu/status', '读取小鱼状态');
  }

  async getPublicDiaries(): Promise<PublicDiary[]> {
    return this.requestJson<PublicDiary[]>('GET', '/xiaoyu/diaries', '读取公开日记');
  }

  async updateProfile(patch: Partial<XiaoyuProfile>): Promise<XiaoyuProfile> {
    return this.requestJson<XiaoyuProfile>('PUT', '/integrations/xiaoyu/profile', '更新小鱼名片', patch, true);
  }

  async updateStatus(input: {
    state: XiaoyuState;
    text?: string;
    mood?: string;
    updatedAt?: string;
  }): Promise<XiaoyuStatus> {
    return this.requestJson<XiaoyuStatus>('PUT', '/integrations/xiaoyu/status', '更新小鱼状态', input, true);
  }

  async uploadAsset(bytes: Buffer, contentType: string): Promise<{ id: string; url: string }> {
    if (!ALLOWED_IMAGE_MIME.test(contentType)) {
      throw new Error(`不支持的图片格式「${contentType}」，仅允许 jpeg / png / gif / webp。`);
    }
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) {
      throw new Error(`图片大小异常（${bytes.length} 字节），须在 1 B 到 10 MiB 之间。`);
    }
    const token = this.getToken();
    if (!token || token.length < 32) {
      throw new Error('上传小鱼图片失败：未配置长度 ≥ 32 的 BLOG_CORTICO_TOKEN。');
    }
    const res = await this.fetchFn(this.url('/integrations/xiaoyu/assets'), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': contentType,
      },
      body: new Uint8Array(bytes),
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(statusHint(res.status, '上传小鱼图片'));
    }
    return (await res.json()) as { id: string; url: string };
  }

  async createDiary(input: CreateDiaryInput): Promise<CreateDiaryResult> {
    if (FORBIDDEN_DIARY_IMG_RE.test(input.content)) {
      throw new Error(
        '日记正文不能直接写 ![图片](...) 或链接定义；请先用 blog_xiaoyu_upload_image 上传图片，再把返回的 64 位 id 放进 assets 参数。',
      );
    }
    return this.requestJson<CreateDiaryResult>('POST', '/integrations/xiaoyu/diaries', '写入小鱼日记', input, true);
  }
}
