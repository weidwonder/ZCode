/* 本机任务 API 自动打开 workspace 的空闲回收（FR-021）的 Main 侧：自动打开标记、空闲计时与
 * 到点判定。所有请求、自动打开的判定、标签全集与窗口状态都在 Main，所以标记与计时器放在这里；
 * Host 只执行 reclaim op（判定查看中与未结束任务、释放 agent 进程与事件缓冲，回 released/busy）。
 * 本文件不 import electron，依赖全部注入以便单测。 */
import { createHash } from "node:crypto";

/** 自动打开的 workspace 距最近一次本 API 请求多久后判定回收。 */
export const LOCAL_TASK_API_RECLAIM_IDLE_MS = 300_000;

/** 日志里的 workspace 标识：路径 sha256 前 8 位，与 Host 侧 localTaskApiResponder.ts 的同名函数
 * 同一算法、可对账（两侧分属不同 tsconfig rootDir，各留一份，localTaskApiReclaim.test.ts 钉住一致）。 */
export function workspaceLogId(workspacePath: string): string {
  return createHash("sha256").update(workspacePath).digest("hex").slice(0, 8);
}

export interface LocalTaskApiReclaimerDeps<H> {
  /** 当前拥有该 workspace 的 Host；与置标记时的 Host 不同（含 null）即视为标签已关。 */
  resolveHost: (workspacePath: string) => H | null;
  /** 向 Host 派发 reclaim op 并等它应答。 */
  sendReclaim: (
    host: H,
    workspacePath: string,
    viewedTaskIds: string[],
  ) => Promise<{ status: number; body: unknown }>;
  /** 到点时可见且未最小化窗口的激活任务（collectViewedTaskIds）。 */
  viewedTaskIds: () => string[];
  idleMs?: number;
  logger?: { warn: (...args: unknown[]) => void };
}

interface ReclaimMark<H> {
  /** 置标记时拥有该 workspace 的 Host：Host 换了（关窗后在别的窗口重开）也算标签已关。 */
  host: H;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * 标记只在本 API 实际自动打开 workspace 时置上，标签关闭时清除；标签开着期间每段空闲（从下一次
 * 请求起算）都可再回收。标签关闭由 syncOpenWorkspaces 在标签变化与窗口关闭时复查，到点判定兜底。
 */
export function createLocalTaskApiReclaimer<H>(deps: LocalTaskApiReclaimerDeps<H>) {
  const idleMs = deps.idleMs ?? LOCAL_TASK_API_RECLAIM_IDLE_MS;
  const marks = new Map<string, ReclaimMark<H>>();

  function schedule(workspacePath: string, mark: ReclaimMark<H>): void {
    if (mark.timer) clearTimeout(mark.timer);
    const timer = setTimeout(() => {
      mark.timer = null;
      void fire(workspacePath, mark);
    }, idleMs);
    timer.unref?.();
    mark.timer = timer;
  }

  function isTabOpen(workspacePath: string, mark: ReclaimMark<H>): boolean {
    return deps.resolveHost(workspacePath) === mark.host;
  }

  function clearMark(workspacePath: string, mark: ReclaimMark<H>): void {
    if (mark.timer) clearTimeout(mark.timer);
    marks.delete(workspacePath);
    deps.logger?.warn(`[local-task-api] reclaim mark cleared ws=${workspaceLogId(workspacePath)}`);
  }

  async function fire(workspacePath: string, mark: ReclaimMark<H>): Promise<void> {
    if (marks.get(workspacePath) !== mark) return;
    if (!isTabOpen(workspacePath, mark)) {
      clearMark(workspacePath, mark);
      return;
    }
    let released = false;
    try {
      const result = await deps.sendReclaim(mark.host, workspacePath, deps.viewedTaskIds());
      const body = result.body as { outcome?: unknown } | null;
      released = result.status === 200 && body?.outcome === "released";
    } catch {
      // 派发失败按 busy 处理：顺延再判。
    }
    // 等应答期间标签已关（标记已清）或有新请求（已重新计时）：以当前状态为准。
    if (marks.get(workspacePath) !== mark || mark.timer) return;
    // busy（查看中 / 未结束任务 / 有请求 / 释放失败）→ 顺延；released → 等下一次请求重新起算。
    if (!released) schedule(workspacePath, mark);
  }

  return {
    /** 本 API 刚自动打开该 workspace（opener 等到了 host 注册）。 */
    markAutoOpened(workspacePath: string, host: H): void {
      const previous = marks.get(workspacePath);
      if (previous?.timer) clearTimeout(previous.timer);
      const mark: ReclaimMark<H> = { host, timer: null };
      marks.set(workspacePath, mark);
      schedule(workspacePath, mark);
    },
    /** 每次本 API 请求派发与应答时调用：已标记的 workspace 重新计时。 */
    noteRequest(workspacePath: string): void {
      const mark = marks.get(workspacePath);
      if (mark) schedule(workspacePath, mark);
    },
    /** 标签或窗口变化后复查：标记时的 Host 已不再拥有该 workspace 即清标记。 */
    syncOpenWorkspaces(): void {
      for (const [workspacePath, mark] of marks) {
        if (!isTabOpen(workspacePath, mark)) clearMark(workspacePath, mark);
      }
    },
  };
}

export interface LocalTaskApiViewableWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  webContents: { id: number };
}

/**
 * 「正在查看」的简化推断（FR-021 ③）：可见且未最小化窗口的激活任务 id。activeTaskByWindowKey 以
 * webContents.id 为键（SyncActiveTaskSession 的窗口键，见 cuaPipFocusRouter.ts#resolveCuaPipWindowKey）。
 * 激活标签停在新建任务空白页时没有激活任务，不产生 id——这类标签认不出、可能被回收（拍板接受）。
 */
export function collectViewedTaskIds(
  windows: readonly LocalTaskApiViewableWindow[],
  activeTaskByWindowKey: ReadonlyMap<number, string | null>,
): string[] {
  const taskIds: string[] = [];
  for (const win of windows) {
    if (win.isDestroyed() || !win.isVisible() || win.isMinimized()) continue;
    const taskId = activeTaskByWindowKey.get(win.webContents.id);
    if (taskId) taskIds.push(taskId);
  }
  return taskIds;
}
