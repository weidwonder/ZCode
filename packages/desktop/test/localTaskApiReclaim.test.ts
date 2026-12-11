import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostLocalTaskApiRequestMessage } from "@zcode/shared";
import { workspaceLogId as hostWorkspaceLogId } from "../src/host/localTaskApiResponder.js";
import { createLocalTaskApiDispatcher } from "../src/main/localTaskApi.js";
import { collectViewedTaskIds, workspaceLogId } from "../src/main/localTaskApiReclaim.js";

const WS = "/ws/auto";
const IDLE_MS = 1_000;
const LIST_OP = { kind: "list", workspacePath: WS } as const;

interface FakeHost {
  name: string;
  postMessage: (message: unknown) => void;
}

/** dispatcher + 假 Host：普通 op 下一个微任务回 200；reclaim op 按 reclaimReply 应答（"hold" 时挂起，
 * 由测试经 replyHeld 放行）。hosts 是 workspace → Host 注册表（resolveHost 查它）。 */
function createHarness(options: { viewedTaskIds?: () => string[] } = {}) {
  const hosts = new Map<string, FakeHost>();
  const sent: Array<{ host: string; message: HostLocalTaskApiRequestMessage }> = [];
  let reclaimReply: { status: number; body: unknown } | "hold" = {
    status: 200,
    body: { outcome: "released" },
  };
  const held: string[] = [];
  const warn = vi.fn();
  // 假 Host 的应答要回到 dispatcher，而 dispatcher 创建时要拿到 Host：经 ref 互相引用。
  const ref: { dispatcher?: ReturnType<typeof createLocalTaskApiDispatcher> } = {};
  const makeHost = (name: string): FakeHost => ({
    name,
    postMessage: (raw) => {
      const message = raw as HostLocalTaskApiRequestMessage;
      sent.push({ host: name, message });
      const reply =
        message.op.kind === "reclaim" ? reclaimReply : { status: 200, body: { tasks: [] } };
      if (reply === "hold") {
        held.push(message.requestId);
        return;
      }
      queueMicrotask(() =>
        ref.dispatcher?.resolveLocalTaskApiResponse({
          requestId: message.requestId,
          ok: reply.status < 500,
          status: reply.status,
          body: reply.body,
        }),
      );
    },
  });
  let opened = 0;
  const ensureWorkspaceReady = vi.fn(async (workspacePath: string) => {
    opened += 1;
    const host = makeHost(`auto-${opened}`);
    hosts.set(workspacePath, host);
    return { kind: "ready" as const, host, autoOpened: true as const };
  });
  const dispatcher = createLocalTaskApiDispatcher({
    resolveHost: (workspacePath) => hosts.get(workspacePath) ?? null,
    ensureWorkspaceReady,
    reclaim: { viewedTaskIds: options.viewedTaskIds ?? (() => []), idleMs: IDLE_MS },
    logger: { warn },
  });
  ref.dispatcher = dispatcher;
  return {
    dispatcher,
    hosts,
    sent,
    makeHost,
    ensureWorkspaceReady,
    warn,
    reclaims: () => sent.filter((entry) => entry.message.op.kind === "reclaim"),
    setReclaimReply: (reply: { status: number; body: unknown } | "hold") => {
      reclaimReply = reply;
    },
    replyHeld: (body: unknown) => {
      for (const requestId of held.splice(0, held.length)) {
        dispatcher.resolveLocalTaskApiResponse({ requestId, ok: true, status: 200, body });
      }
    },
  };
}

const BUSY = { status: 200, body: { outcome: "busy", reason: "unfinished" } };

describe("本机任务 API 空闲回收（Main 侧标记与计时）", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("自动打开的 workspace 最近一次请求后满空闲时长：向它的 Host 发一次 reclaim op，不早发；请求消息不带 autoOpened", async () => {
    const h = createHarness();
    await h.dispatcher.dispatch(WS, LIST_OP);
    expect(h.ensureWorkspaceReady).toHaveBeenCalledTimes(1);
    expect(Object.keys(h.sent[0]!.message).sort()).toEqual(["op", "requestId", "type"]);

    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(h.reclaims()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.reclaims()).toHaveLength(1);
    expect(h.reclaims()[0]!.host).toBe("auto-1");
    expect(h.reclaims()[0]!.message.op).toEqual({
      kind: "reclaim",
      workspacePath: WS,
      viewedTaskIds: [],
    });
    // released 后不再排期：没有新请求就不再发。
    await vi.advanceTimersByTimeAsync(IDLE_MS * 5);
    expect(h.reclaims()).toHaveLength(1);
  });

  it("Host 回 busy（未结束任务 / 正在查看）→ 顺延一个空闲时长再判，回 released 后停止", async () => {
    const h = createHarness();
    h.setReclaimReply(BUSY);
    await h.dispatcher.dispatch(WS, LIST_OP);
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(h.reclaims()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(h.reclaims()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.reclaims()).toHaveLength(2);
    h.setReclaimReply({ status: 200, body: { outcome: "released" } });
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(h.reclaims()).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(IDLE_MS * 5);
    expect(h.reclaims()).toHaveLength(3);
  });

  it("到点时把当下查看中的任务（注入函数的当前值）随 reclaim op 交给 Host 判定", async () => {
    let viewed = ["task-viewed"];
    const h = createHarness({ viewedTaskIds: () => viewed });
    h.setReclaimReply({ status: 200, body: { outcome: "busy", reason: "viewing" } });
    await h.dispatcher.dispatch(WS, LIST_OP);
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(h.reclaims()[0]!.message.op).toMatchObject({ viewedTaskIds: ["task-viewed"] });
    // 切走 / 最小化后注入函数不再给出它：下一次判定带空列表。
    viewed = [];
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(h.reclaims()[1]!.message.op).toMatchObject({ viewedTaskIds: [] });
  });

  it("每次请求（派发与应答）重置计时；回收后再有请求、再空闲满时长 → 再次回收（标签未关期间可反复）", async () => {
    const h = createHarness();
    await h.dispatcher.dispatch(WS, LIST_OP);
    for (let i = 0; i < 4; i += 1) {
      await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
      await h.dispatcher.dispatch(WS, LIST_OP);
    }
    expect(h.reclaims()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(h.reclaims()).toHaveLength(1);

    // 回收后标签仍开：下一次请求重新起算，空闲满时长再回收。
    await h.dispatcher.dispatch(WS, LIST_OP);
    expect(h.ensureWorkspaceReady).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(h.reclaims()).toHaveLength(2);
    await h.dispatcher.dispatch(WS, LIST_OP);
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(h.reclaims()).toHaveLength(3);
  });

  it("标签关闭（SyncWindowTabs 复查到 Host 已不在）→ 清标记不再回收；之后手动重开同目录不回收；再经本 API 自动打开重新标记", async () => {
    const h = createHarness();
    await h.dispatcher.dispatch(WS, LIST_OP);
    h.hosts.delete(WS);
    h.dispatcher.syncOpenWorkspaces();
    await vi.advanceTimersByTimeAsync(IDLE_MS * 3);
    expect(h.reclaims()).toHaveLength(0);

    // 用户手动重开：Host 已注册，dispatcher 不触发自动打开。
    h.hosts.set(WS, h.makeHost("manual"));
    await h.dispatcher.dispatch(WS, LIST_OP);
    h.dispatcher.syncOpenWorkspaces();
    await vi.advanceTimersByTimeAsync(IDLE_MS * 3);
    expect(h.reclaims()).toHaveLength(0);
    expect(h.ensureWorkspaceReady).toHaveBeenCalledTimes(1);

    // 再关、再经本 API 自动打开：重新标记，空闲后回收。
    h.hosts.delete(WS);
    h.dispatcher.syncOpenWorkspaces();
    await h.dispatcher.dispatch(WS, LIST_OP);
    expect(h.ensureWorkspaceReady).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(h.reclaims()).toHaveLength(1);
    expect(h.reclaims()[0]!.host).toBe("auto-2");
  });

  it("标签已关但未复查（如关窗后在别的窗口手动重开同目录）：到点兜底发现 Host 已换或已不在，清标记不发 reclaim", async () => {
    const h = createHarness();
    await h.dispatcher.dispatch(WS, LIST_OP);
    h.hosts.set(WS, h.makeHost("manual-other-window"));
    await vi.advanceTimersByTimeAsync(IDLE_MS * 3);
    expect(h.reclaims()).toHaveLength(0);

    const h2 = createHarness();
    await h2.dispatcher.dispatch(WS, LIST_OP);
    h2.hosts.delete(WS);
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(h2.reclaims()).toHaveLength(0);
    // 标记已清：同一 Host 之后又出现也不再排期。
    h2.hosts.set(WS, h2.makeHost("manual"));
    await h2.dispatcher.dispatch(WS, LIST_OP);
    await vi.advanceTimersByTimeAsync(IDLE_MS * 3);
    expect(h2.reclaims()).toHaveLength(0);
  });

  it("非自动打开的 workspace（用户手动打开）永不发 reclaim", async () => {
    const h = createHarness();
    h.hosts.set(WS, h.makeHost("manual"));
    await h.dispatcher.dispatch(WS, LIST_OP);
    await vi.advanceTimersByTimeAsync(IDLE_MS * 10);
    expect(h.ensureWorkspaceReady).not.toHaveBeenCalled();
    expect(h.reclaims()).toHaveLength(0);
  });

  it("reclaim 派发失败（Host 应答 503）→ 当作 busy 顺延，标记保留", async () => {
    const h = createHarness();
    h.setReclaimReply({ status: 503, body: { error: "unavailable_host" } });
    await h.dispatcher.dispatch(WS, LIST_OP);
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(h.reclaims()).toHaveLength(1);
    h.setReclaimReply({ status: 200, body: { outcome: "released" } });
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(h.reclaims()).toHaveLength(2);
  });

  it("等 reclaim 应答期间有新请求：以新请求的计时为准，本轮 busy 不额外排期", async () => {
    const h = createHarness();
    h.setReclaimReply("hold");
    await h.dispatcher.dispatch(WS, LIST_OP);
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(h.reclaims()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(IDLE_MS / 2);
    await h.dispatcher.dispatch(WS, LIST_OP); // 新请求重新起算：下一次判定在此刻 + IDLE_MS
    // 新请求之后过一段时间 busy 才到：若按应答时刻重新排期，判定会晚于「新请求 + IDLE_MS」。
    await vi.advanceTimersByTimeAsync(IDLE_MS / 4);
    h.setReclaimReply({ status: 200, body: { outcome: "released" } });
    h.replyHeld({ outcome: "busy", reason: "activity" });
    await vi.advanceTimersByTimeAsync((IDLE_MS * 3) / 4 - 1);
    expect(h.reclaims()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.reclaims()).toHaveLength(2);
  });

  it("标记清除日志只用 ws 短标识，不含 workspace 路径；普通请求不打日志", async () => {
    const h = createHarness();
    await h.dispatcher.dispatch(WS, LIST_OP);
    await h.dispatcher.dispatch(WS, LIST_OP);
    expect(h.warn).not.toHaveBeenCalled();
    h.hosts.delete(WS);
    h.dispatcher.syncOpenWorkspaces();
    const lines = h.warn.mock.calls.map((call) => String(call[0]));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("reclaim mark cleared");
    expect(lines[0]).not.toContain(WS);
    expect(lines[0]).toMatch(/ws=[0-9a-f]{8}\b/);
  });

  it("Main 与 Host 的回收日志 workspace 标识同一算法：同一路径输出一致，8 位十六进制", () => {
    for (const path of [WS, "/Users/dev/项目 a", "C:\\work\\repo"]) {
      expect(workspaceLogId(path)).toBe(hostWorkspaceLogId(path));
      expect(workspaceLogId(path)).toMatch(/^[0-9a-f]{8}$/);
    }
    expect(workspaceLogId("/a")).not.toBe(workspaceLogId("/b"));
  });
});

describe("collectViewedTaskIds（「正在查看」的简化推断）", () => {
  const win = (
    id: number,
    state: { visible?: boolean; minimized?: boolean; destroyed?: boolean },
  ) => ({
    isDestroyed: () => state.destroyed === true,
    isVisible: () => state.visible !== false,
    isMinimized: () => state.minimized === true,
    webContents: { id },
  });

  it("只取可见且未最小化窗口的激活任务（按 webContents.id 对应）；激活标签停在新建任务空白页（无激活任务）时不产生 id", () => {
    const active = new Map<number, string | null>([
      [1, "task-visible"],
      [2, "task-minimized"],
      [3, "task-hidden"],
      [4, null], // 空白页：SyncActiveTaskSession 发来 null
      [6, "task-destroyed"],
    ]);
    const windows = [
      win(1, {}),
      win(2, { minimized: true }),
      win(3, { visible: false }),
      win(4, {}),
      win(5, {}), // 从未同步过激活任务
      win(6, { destroyed: true }),
    ];
    expect(collectViewedTaskIds(windows, active)).toEqual(["task-visible"]);
  });
});
