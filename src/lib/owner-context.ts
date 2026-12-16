/**
 * 审批上下文校验：判断提案提出之后，主人是否已在可信入口新发言表态。
 *
 * 与 `cortico-world-social-api` 的 `ownerPrivateContext` 共用不可伪造头部判据，
 * 并增加 `afterCursor` 下界以堵死「同一轮里提案后直接自批」漏洞。
 */
export interface EventReaderLike {
  latestCursor(): number;
  get(cursor: number): any;
}

export interface OwnerContextVerdict {
  ok: boolean;
  where: string;
  uid?: string;
  sample?: string;
}

const OWNER_MARK = '【这条是主人本人说的';
const QQ_PRIVATE = /^\[私聊(\d+)\s/;
const QQ_PRIVATE_OWNER_HEADER = /^\[私聊(\d+)\s[^\]]*\]\s*「主人·/;
const QQ_GROUP = /^\[群(\d+)\s/;
const QQ_GROUP_OWNER_HEADER = /^\[群(\d+)\s[^\]]*\]\s*「主人·([^」]*)」/;
const GROUP_CHAT = /^\[(群|mobile group)/i;
const MOBILE_PRIVATE = /^\[mobile private/i;

function cottageGroupOf(conv: unknown): string {
  const m = /^group\s*[:：]\s*(\d+)$/i.exec(String(conv ?? '').trim());
  return m ? m[1] : '';
}

function uidOfDisplay(display: string): string | undefined {
  const m = /\((\d+)\)\s*$/.exec(String(display ?? '').trim());
  return m ? m[1] : undefined;
}

/**
 * 检查 `(afterCursor, latestCursor()]` 区间内最新一条外部入站消息是否来自主人可信入口。
 *
 * - 只看头部 / `source`，严禁匹配 `→` 之后的正文内容；
 * - 普通群聊、群友、陌生人私聊、未收到新消息（`latest <= afterCursor`）一律拒绝。
 */
export function ownerContextAfter(
  store: EventReaderLike | null | undefined,
  afterCursor: number,
  opts: { scanBack?: number; cottageConv?: string; ownerUid?: string } = {},
): OwnerContextVerdict {
  if (!store) return { ok: false, where: '拿不到事件库（world 还没挂上）' };
  const latest = store.latestCursor();
  if (afterCursor >= 0 && latest <= afterCursor) {
    return { ok: false, where: '提案后尚未收到主人的新回复（禁止同轮自批）' };
  }

  const limit = opts.scanBack ?? 80;
  const floor = Math.max(1, afterCursor + 1);
  const cottageGid = cottageGroupOf(opts.cottageConv);
  const ownerUid = String(opts.ownerUid ?? '').trim();

  for (let i = 0, cursor = latest; i < limit && cursor >= floor; i++, cursor--) {
    const e = store.get(cursor);
    if (!e) continue;
    if (e.origin !== 'external') continue;
    if (e.meta && e.meta.self) continue;
    if (/\.self$/.test(String(e.type ?? ''))) continue;

    const text = String(e.text ?? '');
    const hasOwnerPrefix = text.startsWith(OWNER_MARK);
    let body = text;
    if (hasOwnerPrefix) {
      const nl = text.indexOf('\n');
      if (nl < 0) return { ok: false, where: '带主人标记但没有正文', sample: text.slice(0, 60) };
      body = text.slice(nl + 1);
    }

    const group = QQ_GROUP.exec(body);
    if (group) {
      if (cottageGid && group[1] === cottageGid) {
        const headerOwner = QQ_GROUP_OWNER_HEADER.exec(body);
        if (headerOwner) {
          const uid = uidOfDisplay(headerOwner[2]);
          if (ownerUid && uid !== ownerUid) {
            return {
              ok: false,
              where: '小屋（对方不是主人）',
              ...(uid ? { uid } : {}),
              sample: body.slice(0, 60),
            };
          }
          return { ok: true, where: '小屋（主人本人）', ...(uid ? { uid } : {}), sample: body.slice(0, 60) };
        }
        if (hasOwnerPrefix) {
          if (ownerUid) {
            const shown = /^\[群(\d+)\s[^\]]*\]\s*「([^」]*)」/.exec(body);
            const uid = shown ? uidOfDisplay(shown[2]) : undefined;
            if (uid !== ownerUid) {
              return {
                ok: false,
                where: '小屋（对方不是主人）',
                ...(uid ? { uid } : {}),
                sample: body.slice(0, 60),
              };
            }
          }
          return { ok: true, where: '小屋（主人本人）', sample: body.slice(0, 60) };
        }
        return { ok: false, where: '小屋（对方不是主人）', sample: body.slice(0, 60) };
      }
      return { ok: false, where: '普通群聊', sample: body.slice(0, 60) };
    }

    if (GROUP_CHAT.test(body)) {
      return { ok: false, where: '普通群聊', sample: body.slice(0, 60) };
    }

    if (String(e.source ?? '') === 'console') {
      return { ok: true, where: 'WebUI 控制台（主人本人）', sample: body.slice(0, 60) };
    }

    const headerOwner = QQ_PRIVATE_OWNER_HEADER.exec(body);
    if (headerOwner) {
      const uid = headerOwner[1];
      if (ownerUid && uid !== ownerUid) {
        return { ok: false, where: 'QQ 私聊（对方不是主人）', uid, sample: body.slice(0, 60) };
      }
      return { ok: true, where: 'QQ 私聊（主人本人）', uid, sample: body.slice(0, 60) };
    }

    if (hasOwnerPrefix) {
      const prefixed = QQ_PRIVATE.exec(body);
      if (prefixed) {
        const uid = prefixed[1];
        if (ownerUid && uid !== ownerUid) {
          return { ok: false, where: 'QQ 私聊（对方不是主人）', uid, sample: body.slice(0, 60) };
        }
        return { ok: true, where: 'QQ 私聊（主人本人）', uid, sample: body.slice(0, 60) };
      }
    }

    const qqPrivate = QQ_PRIVATE.exec(body);
    if (qqPrivate) {
      return { ok: false, where: 'QQ 私聊（对方不是主人）', uid: qqPrivate[1], sample: body.slice(0, 60) };
    }

    if (MOBILE_PRIVATE.test(body)) {
      return { ok: true, where: '手机端私聊', sample: body.slice(0, 60) };
    }

    return { ok: false, where: '最近一条不是私聊或小屋主人消息', sample: body.slice(0, 60) };
  }

  return { ok: false, where: '提案后尚未收到主人的新外部回复（禁止同轮自批）' };
}
