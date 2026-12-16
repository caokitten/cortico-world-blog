/**
 * 每日日记提醒：纯判定 + 状态落盘。
 *
 * 规则：
 * - 只在开启开关、到达配置小时、且当天「小鱼的窝」尚未写日记时推一次内部提醒；
 * - 一天最多一次，先原子落盘再推送，进程重启不重复轰炸；
 * - 只给事实，不替她说话、不强迫写。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface RemindCheckInput {
  today: string;
  nowHour: number;
  remindEnabled: boolean;
  remindHour: number;
  hasTodayDiary: boolean;
  lastRemindedDate: string;
}

export function shouldRemindDiary(input: RemindCheckInput): boolean {
  if (!input.remindEnabled) return false;
  if (input.nowHour < input.remindHour) return false;
  if (input.hasTodayDiary) return false;
  if (input.lastRemindedDate === input.today) return false;
  return true;
}

export function localDayAndHour(timezone: string, nowMs = Date.now()): { today: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone || 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(new Date(nowMs));
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const hourNum = Number(map.hour ?? '0') % 24;
  return {
    today: `${map.year}-${map.month}-${map.day}`,
    hour: Number.isFinite(hourNum) ? hourNum : 0,
  };
}

export function formatDiaryRemindText(input: {
  today: string;
  totalDiaries: number;
  lastDiaryDate: string;
  remindHour: number;
}): string {
  const hh = String(input.remindHour).padStart(2, '0');
  const prev = input.lastDiaryDate ? `，上一篇在 ${input.lastDiaryDate}` : '';
  return (
    `[小鱼的窝 · 日记提醒 ${hh}:00] 今天（${input.today}）还没有写日记`
    + `（当前共 ${input.totalDiaries} 篇${prev}）。`
    + '如果今天有值得留下的事，可以用 diary_write 记进小鱼的窝'
    + '（私密心事请传 visibility="private"）；没什么想写的也可以略过。'
  );
}

export class DiaryRemindStateStore {
  private readonly filePath: string;

  constructor(dataDir: string) {
    this.filePath = join(dataDir || '.', 'diary-remind.json');
  }

  readDate(): string {
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as { date?: unknown };
      return typeof raw?.date === 'string' ? raw.date.trim() : '';
    } catch {
      return '';
    }
  }

  saveDate(date: string): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, JSON.stringify({ date }) + '\n', 'utf8');
    renameSync(tmp, this.filePath);
  }
}
