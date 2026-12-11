import { describe, expect, it, vi } from "vitest";
import { IModelSelectionService, IZCodeTaskService, ServiceCollection } from "@zcode/services";
import type {
  HostLocalTaskApiRequestMessage,
  HostLocalTaskApiResponseMessage,
} from "@zcode/shared";
import { createLocalTaskApiResponder } from "../src/host/localTaskApiResponder.js";

const WORKSPACE = "/ws";
const TASK_ID = "task-1";

interface Harness {
  responder: ReturnType<typeof createLocalTaskApiResponder>;
  posted: HostLocalTaskApiResponseMessage[];
  eventListeners: Array<(event: unknown) => void>;
  terminalListeners: Array<(outcome: unknown) => void>;
  mock: Record<string, ReturnType<typeof vi.fn>>;
  log: ReturnType<typeof vi.fn>;
}

/** ServiceCollection + 11 个 Pick 面方法全量 mock；post 收集到数组。
 * modelSelectionService 非 undefined 时按原样注册 IModelSelectionService（listModels 与
 * create/setModel 的模型选择预检都用；缺省不注册 → listModels 走 503 分支、create/setModel
 * 的预检透传原样，其余 op 不受影响）。 */
function createHarness(
  overrides: Record<string, unknown> = {},
  modelSelectionService?: { getView: (input?: { selection: unknown }) => Promise<unknown> },
  now?: () => number,
): Harness {
  const eventListeners: Array<(event: unknown) => void> = [];
  const terminalListeners: Array<(outcome: unknown) => void> = [];
  const mock: Record<string, ReturnType<typeof vi.fn>> = {
    createTask: vi.fn(async () => ({
      taskId: TASK_ID,
      traceId: "trace-1",
      title: "",
      workspacePath: WORKSPACE,
      createdAt: 1,
      updatedAt: 1,
      mode: "code",
    })),
    sendPrompt: vi.fn(async () => undefined),
    releaseWorkspacePreparation: vi.fn(async () => undefined),
    stopGeneration: vi.fn(async () => undefined),
    getTaskSnapshot: vi.fn(async () => null),
    // send/stop/events op 现在先过归属校验：默认放行（meta 存在），否则三个 op 全 404。
    getTaskMeta: vi.fn(async () => ({ taskId: TASK_ID, workspacePath: WORKSPACE }) as never),
    listTasks: vi.fn(async () => []),
    listActiveTaskIds: vi.fn(async () => [] as string[]),
    renameTask: vi.fn(async () => null),
    // setModel op（POST /:id/model 落到 Host 的换模型）：应答不消费其返回值。
    setModel: vi.fn(async () => []),
    // 真实签名：onDynamicTaskEvent(params) → Event<T>，再以 listener 调用才得到 IDisposable。
    onDynamicTaskEvent: vi.fn((_params: unknown) => {
      return (listener: (event: unknown) => void) => {
        eventListeners.push(listener);
        return { dispose: vi.fn() };
      };
    }),
    onDynamicTaskTerminalOutcome: vi.fn((_taskId: string) => {
      return (listener: (outcome: unknown) => void) => {
        terminalListeners.push(listener);
        return { dispose: vi.fn() };
      };
    }),
    ...overrides,
  };
  const services = new ServiceCollection();
  services.register(IZCodeTaskService, mock as unknown as IZCodeTaskService);
  if (modelSelectionService) {
    services.register(IModelSelectionService, modelSelectionService as never);
  }
  const posted: HostLocalTaskApiResponseMessage[] = [];
  const log = vi.fn();
  const responder = createLocalTaskApiResponder({
    getServices: () => services,
    post: (message) => posted.push(message),
    log,
    // 终态修剪走真实 timer；小值让修剪用例 20ms 内完成。
    terminalPruneDelayMs: 10,
    ...(now ? { now } : {}),
  });
  return { responder, posted, eventListeners, terminalListeners, mock, log };
}

function request(
  requestId: string,
  op: HostLocalTaskApiRequestMessage["op"],
): HostLocalTaskApiRequestMessage {
  return { type: "local-task-api-request", requestId, op };
}

function snapshotMock(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    meta: { taskId: TASK_ID, title: "T", status: "idle", updatedAt: 123 },
    messages: [
      { role: "user", content: "q" },
      { role: "assistant", content: "hello" },
    ],
    runtime: {},
    ...overrides,
  };
}

/** 时钟固定为 0：没有高水位的新缓冲从 0 起编（时间纪元），断言绝对 seq 的用例用它。 */
const FIXED_SEQ_EPOCH = (): number => 0;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe("localTaskApiResponder", () => {
  it("create：建任务（deferPersistence）+ 直接 sendPrompt 首条输入，按 201 应答", async () => {
    const { responder, posted, mock } = createHarness();

    await responder.handleRequest(
      request("r1", { kind: "create", workspacePath: WORKSPACE, prompt: "hi" }),
    );

    expect(mock.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ workspacePath: WORKSPACE, deferPersistenceUntilFirstPrompt: true }),
    );
    expect(mock.sendPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: TASK_ID,
        traceId: "trace-1",
        content: "hi",
        clientMode: "desktop-continuous",
      }),
    );
    expect(posted.at(-1)).toMatchObject({ ok: true, status: 201, body: { taskId: TASK_ID } });
  });

  it("create：带 title 走 renameTask，且 rename 在首条 sendPrompt 成功之后（defer 落盘依赖）", async () => {
    const { responder, posted, mock } = createHarness();

    await responder.handleRequest(
      request("r1", {
        kind: "create",
        workspacePath: WORKSPACE,
        prompt: "hi",
        title: "T",
        mode: "plan",
      }),
    );

    expect(mock.renameTask).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: TASK_ID, workspacePath: WORKSPACE, title: "T" }),
    );
    expect(mock.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ workspacePath: WORKSPACE, mode: "plan" }),
    );
    // 顺序钉死：首条 sendPrompt（defer 模式下 session 随它落盘）必须先于 renameTask，
    // 否则底层 renameSession 报 Session not found after write（真机日志）。
    expect(mock.sendPrompt.mock.invocationCallOrder[0]!).toBeLessThan(
      mock.renameTask.mock.invocationCallOrder[0]!,
    );
    // 两者都成功：无 warning。
    expect(posted.at(-1)).toMatchObject({ ok: true, status: 201, body: { taskId: TASK_ID } });
    expect((posted.at(-1)!.body as { warning?: string }).warning).toBeUndefined();
  });

  it("create：订阅两个动态事件，投影 task_run_started 后 events op 能读到 turn.started", async () => {
    const { responder, posted, eventListeners, mock } = createHarness(
      {},
      undefined,
      FIXED_SEQ_EPOCH,
    );

    await responder.handleRequest(
      request("r1", { kind: "create", workspacePath: WORKSPACE, prompt: "hi" }),
    );
    expect(mock.onDynamicTaskEvent).toHaveBeenCalledTimes(1);
    expect(mock.onDynamicTaskEvent).toHaveBeenCalledWith({
      workspacePath: WORKSPACE,
      taskId: TASK_ID,
    });
    expect(mock.onDynamicTaskTerminalOutcome).toHaveBeenCalledTimes(1);
    expect(mock.onDynamicTaskTerminalOutcome).toHaveBeenCalledWith(TASK_ID);

    eventListeners[0]!({ type: "task_run_started", turnId: "t1" });
    await responder.handleRequest(
      request("r2", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        after: 0,
        waitMs: 0,
      }),
    );

    expect(posted.at(-1)).toMatchObject({
      ok: true,
      status: 200,
      body: {
        nextSeq: 1,
        events: [expect.objectContaining({ seq: 1, type: "turn.started", turnId: "t1" })],
      },
    });
  });

  it("send auto：sendPrompt 不带 requestedDelivery（跟随会话 followupMode），应答 delivery=sent + commandId", async () => {
    const { responder, posted, mock } = createHarness();

    await responder.handleRequest(
      request("r1", {
        kind: "send",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        text: "hello",
        delivery: "auto",
      }),
    );

    expect(mock.sendPrompt).toHaveBeenCalledTimes(1);
    expect(mock.sendPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: TASK_ID,
        content: "hello",
        clientMode: "desktop-continuous",
      }),
    );
    const params = mock.sendPrompt.mock.calls[0]![0] as {
      traceId: string;
      requestedDelivery?: string;
    };
    expect(params.traceId).toMatch(UUID_RE);
    expect(params.requestedDelivery).toBeUndefined();
    const body = posted.at(-1)!.body as { delivery: string; commandId: string };
    expect(body.delivery).toBe("sent");
    expect(body.commandId).toMatch(UUID_RE);
    // 受理也发 input.queued：GUI 运行中默认提交会被 CLI 排队或引导，对账方需要知道有输入进入。
    await responder.handleRequest(
      request("r2", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        after: 0,
        waitMs: 0,
      }),
    );
    const events = (posted.at(-1)!.body as { events: Array<{ type: string; commandId: string }> })
      .events;
    expect(events.at(-1)).toMatchObject({ type: "input.queued", commandId: body.commandId });
  });

  it("send queue：sendPrompt 带 requestedDelivery=queue，应答 delivery=queued + commandId", async () => {
    const { responder, posted, mock } = createHarness();

    await responder.handleRequest(
      request("r1", {
        kind: "send",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        text: "hello",
        delivery: "queue",
      }),
    );

    expect(mock.sendPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: TASK_ID,
        content: "hello",
        clientMode: "desktop-continuous",
        requestedDelivery: "queue",
      }),
    );
    const body = posted.at(-1)!.body as { delivery: string; commandId: string };
    expect(body.delivery).toBe("queued");
    expect(body.commandId).toMatch(UUID_RE);
  });

  it("send steer（运行中）：sendPrompt 带 requestedDelivery=guide，应答 delivery=steered，受理时无自产事件", async () => {
    const { responder, posted, mock } = createHarness();
    mock.listActiveTaskIds.mockImplementation(async () => [TASK_ID]); // 运行中：steer 语义保留

    await responder.handleRequest(
      request("r1", {
        kind: "send",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        text: "hello",
        delivery: "steer",
      }),
    );

    expect(mock.sendPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: TASK_ID,
        content: "hello",
        clientMode: "desktop-continuous",
        requestedDelivery: "guide",
      }),
    );
    const body = posted.at(-1)!.body as { delivery: string; commandId: string };
    expect(body.delivery).toBe("steered");
    expect(body.commandId).toMatch(UUID_RE);

    await responder.handleRequest(
      request("r2", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        after: 0,
        waitMs: 0,
      }),
    );
    const events = (posted.at(-1)!.body as { events: Array<{ type: string }> }).events;
    // 受理不自产 input.steered：由 turn_steer_queued 流事件投影统一发出。
    expect(events.some((event) => event.type === "input.steered")).toBe(false);
    // 运行态判定确实做了：steer 应答前查过 active 集合（空闲时会降级为 sent，另有用例）。
    expect(mock.listActiveTaskIds).toHaveBeenCalledWith({ workspacePath: WORKSPACE });
  });

  it("steer 权威投影：turn_steer_queued 的 inputId → input.steered(commandId)；status drained/discarded → injected/fellBack", async () => {
    const { responder, posted, eventListeners, mock } = createHarness();
    mock.listActiveTaskIds.mockImplementation(async () => [TASK_ID]); // 运行中：steer 语义保留
    // send 受理即补订阅：listener 已就位，直接投递 CLI 流事件。
    await responder.handleRequest(
      request("r1", {
        kind: "send",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        text: "hello",
        delivery: "steer",
      }),
    );

    // CLI 真实形状：pendingInputId 带 "queue_" 前缀，inputId=envelope.commandId 才与应答可对账。
    eventListeners[0]!({
      type: "turn_steer_queued",
      pendingInputId: "queue_pi-1",
      inputId: "pi-1",
    });
    eventListeners[0]!({ type: "turn_steer_status", status: "drained" });
    eventListeners[0]!({ type: "turn_steer_status", status: "discarded", reason: "turn ended" });

    await responder.handleRequest(
      request("r2", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        after: 0,
        waitMs: 0,
      }),
    );
    const events = (
      posted.at(-1)!.body as { events: Array<{ type: string; commandId?: string; error?: string }> }
    ).events;
    expect(
      events.some((event) => event.type === "input.steered" && event.commandId === "pi-1"),
    ).toBe(true);
    expect(events.some((event) => event.type === "steer.injected")).toBe(true);
    const fellBack = events.find((event) => event.type === "steer.fellBack");
    expect(fellBack).toMatchObject({ type: "steer.fellBack", error: "turn ended" });
  });

  it("send steer（运行中）CLI 真实形状：input.steered.commandId 与 202 应答 commandId 对账（不被 queue_ 前缀污染）", async () => {
    const { responder, posted, mock, eventListeners } = createHarness();
    mock.listActiveTaskIds.mockImplementation(async () => [TASK_ID]); // 运行中：steer 语义保留

    await responder.handleRequest(
      request("r1", {
        kind: "send",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        text: "hello",
        delivery: "steer",
      }),
    );
    const accepted = posted.at(-1)!.body as { delivery: string; commandId: string };
    expect(accepted.delivery).toBe("steered");

    // P1 核心：CLI admission 给 pendingInputId 加 "queue_" 前缀（command-inbox），
    // inputId=envelope.commandId 才与 202 应答相等；修复前会投影成 "queue_<commandId>"。
    eventListeners[0]!({
      type: "turn_steer_queued",
      pendingInputId: `queue_${accepted.commandId}`,
      inputId: accepted.commandId,
    });

    await responder.handleRequest(
      request("r2", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        after: 0,
        waitMs: 0,
      }),
    );
    const events = (posted.at(-1)!.body as { events: Array<{ type: string; commandId?: string }> })
      .events;
    const steered = events.find((event) => event.type === "input.steered");
    expect(steered).toMatchObject({ type: "input.steered", commandId: accepted.commandId });
    expect(steered!.commandId).not.toBe(`queue_${accepted.commandId}`);
  });

  it("send steer（空闲）：CLI 空闲分支不看 delivery 直接普通起轮且不发 steer 事件 → 按实际去向应答 sent（拍板 r6-52 #2②）", async () => {
    const { responder, posted, mock } = createHarness(); // listActiveTaskIds 默认 []：任务空闲

    await responder.handleRequest(
      request("r1", {
        kind: "send",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        text: "hello",
        delivery: "steer",
      }),
    );

    expect(mock.listActiveTaskIds).toHaveBeenCalledWith({ workspacePath: WORKSPACE });
    // 降级为普通发送：不带 requestedDelivery（跟随会话 followupMode）。
    const params = mock.sendPrompt.mock.calls[0]![0] as { requestedDelivery?: string };
    expect(params.requestedDelivery).toBeUndefined();
    const body = posted.at(-1)!.body as { delivery: string; commandId: string };
    expect(body.delivery).toBe("sent");
    expect(body.commandId).toMatch(UUID_RE);
    // 普通发送受理自产 input.queued（运行中 steer 才不自产）。
    await responder.handleRequest(
      request("r3", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        after: 0,
        waitMs: 0,
      }),
    );
    const events = (posted.at(-1)!.body as { events: Array<{ type: string; commandId: string }> })
      .events;
    expect(events.at(-1)).toMatchObject({ type: "input.queued", commandId: body.commandId });
  });

  it("steer 投影回落：旧 CLI 事件无 inputId → 兜底投影 pendingInputId", async () => {
    const { responder, posted, mock, eventListeners } = createHarness();
    mock.listActiveTaskIds.mockImplementation(async () => [TASK_ID]);
    await responder.handleRequest(
      request("r1", {
        kind: "send",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        text: "hello",
        delivery: "steer",
      }),
    );

    eventListeners[0]!({ type: "turn_steer_queued", pendingInputId: "pi-legacy" });

    await responder.handleRequest(
      request("r4", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        after: 0,
        waitMs: 0,
      }),
    );
    const events = (posted.at(-1)!.body as { events: Array<{ type: string; commandId?: string }> })
      .events;
    expect(
      events.some((event) => event.type === "input.steered" && event.commandId === "pi-legacy"),
    ).toBe(true);
  });

  it("stop：stopGeneration 以 {taskId, workspacePath} 调用，应答 202", async () => {
    const { responder, posted, mock } = createHarness();

    await responder.handleRequest(
      request("r1", { kind: "stop", workspacePath: WORKSPACE, taskId: TASK_ID }),
    );

    expect(mock.stopGeneration).toHaveBeenCalledWith({ taskId: TASK_ID, workspacePath: WORKSPACE });
    expect(posted.at(-1)).toMatchObject({ ok: true, status: 202, body: { ok: true } });
  });

  it("get：空闲快照投影 status/turnCount/lastAssistantText/title/updatedAt", async () => {
    const { responder, posted, mock } = createHarness();
    mock.getTaskSnapshot.mockImplementation(async () => snapshotMock());

    await responder.handleRequest(
      request("r1", { kind: "get", workspacePath: WORKSPACE, taskId: TASK_ID }),
    );

    expect(posted.at(-1)).toMatchObject({
      ok: true,
      status: 200,
      body: {
        taskId: TASK_ID,
        workspacePath: WORKSPACE,
        title: "T",
        status: "idle",
        turnCount: 1,
        lastAssistantText: "hello",
        updatedAt: 123,
      },
    });
  });

  it("get：pendingPermissions 判定在前（不查 listActive）", async () => {
    const { responder, posted, mock } = createHarness();
    mock.getTaskSnapshot.mockImplementation(async () =>
      snapshotMock({ runtime: { pendingPermissions: [{}] }, meta: { status: "error" } }),
    );

    await responder.handleRequest(
      request("r1", { kind: "get", workspacePath: WORKSPACE, taskId: TASK_ID }),
    );

    expect(mock.listActiveTaskIds).not.toHaveBeenCalled();
    expect(posted.at(-1)).toMatchObject({ status: 200, body: { status: "waiting_permission" } });
  });

  it("get：active 集合命中 → running；meta.status=error → error", async () => {
    const running = createHarness();
    running.mock.listActiveTaskIds.mockImplementation(async () => [TASK_ID]);
    running.mock.getTaskSnapshot.mockImplementation(async () => snapshotMock());
    await running.responder.handleRequest(
      request("r1", { kind: "get", workspacePath: WORKSPACE, taskId: TASK_ID }),
    );
    expect((running.posted.at(-1)!.body as { status: string }).status).toBe("running");

    const errored = createHarness();
    errored.mock.getTaskSnapshot.mockImplementation(async () =>
      snapshotMock({ meta: { taskId: TASK_ID, title: "T", status: "error", updatedAt: 123 } }),
    );
    await errored.responder.handleRequest(
      request("r2", { kind: "get", workspacePath: WORKSPACE, taskId: TASK_ID }),
    );
    expect((errored.posted.at(-1)!.body as { status: string }).status).toBe("error");
  });

  it("get：快照 null → 404 task_not_found", async () => {
    const { responder, posted } = createHarness();

    await responder.handleRequest(
      request("r1", { kind: "get", workspacePath: WORKSPACE, taskId: TASK_ID }),
    );

    expect(posted.at(-1)).toMatchObject({ status: 404, body: { error: "task_not_found" } });
  });

  it("events：长轮询在事件到达后立刻 resolve 且带新事件", async () => {
    const { responder, posted, eventListeners } = createHarness({}, undefined, FIXED_SEQ_EPOCH);
    await responder.handleRequest(
      request("r1", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        after: 0,
        waitMs: 0,
      }),
    );
    expect(posted.at(-1)).toMatchObject({ status: 200, body: { events: [], nextSeq: 0 } });

    const pending = responder.handleRequest(
      request("r2", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        after: 0,
        waitMs: 5000,
      }),
    );
    eventListeners[0]!({ type: "task_run_started", turnId: "t1" });
    await pending;

    expect(posted.at(-1)).toMatchObject({
      status: 200,
      body: {
        nextSeq: 1,
        events: [expect.objectContaining({ seq: 1, type: "turn.started", turnId: "t1" })],
      },
    });
  }, 8000);

  it("events：after=0 不 resync 返回全部；client 落后出缺口 → {resync:true}", async () => {
    const { responder, posted, eventListeners } = createHarness({}, undefined, FIXED_SEQ_EPOCH);
    await responder.handleRequest(
      request("r0", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        after: 0,
        waitMs: 0,
      }),
    );

    for (let i = 0; i < 3; i += 1) {
      eventListeners[0]!({ type: "task_run_started", turnId: `t${i}` });
    }
    await responder.handleRequest(
      request("r1", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        after: 0,
        waitMs: 0,
      }),
    );
    const all = posted.at(-1)!.body as {
      events: unknown[];
      nextSeq: number;
      resync?: true;
    };
    expect(all.events).toHaveLength(3);
    expect(all.nextSeq).toBe(3);
    expect(all.resync).toBeUndefined();

    // 再投 499 条触发 500 上限裁剪：buffer 只留 seq 3..502，after=1 与最老 seq 之间缺 seq 2。
    for (let i = 0; i < 499; i += 1) {
      eventListeners[0]!({ type: "task_run_started", turnId: `bulk-${i}` });
    }
    await responder.handleRequest(
      request("r2", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        after: 1,
        waitMs: 0,
      }),
    );
    expect(posted.at(-1)).toEqual({
      type: "local-task-api-response",
      requestId: "r2",
      ok: true,
      status: 200,
      body: { resync: true },
    });
  });

  it("send：getTaskMeta 查不到任务 → 404 前置，不触达 sendPrompt/listActive", async () => {
    const { responder, posted, mock } = createHarness({
      getTaskMeta: vi.fn(async () => null),
    });

    await responder.handleRequest(
      request("r1", {
        kind: "send",
        workspacePath: WORKSPACE,
        taskId: "task-other",
        text: "hello",
        delivery: "auto",
      }),
    );

    expect(mock.getTaskMeta).toHaveBeenCalledWith({
      taskId: "task-other",
      workspacePath: WORKSPACE,
    });
    expect(mock.sendPrompt).not.toHaveBeenCalled();
    expect(mock.listActiveTaskIds).not.toHaveBeenCalled();
    expect(posted.at(-1)).toMatchObject({ status: 404, body: { error: "task_not_found" } });
  });

  it("stop/events：getTaskMeta null → 404 前置；meta 命中 → 正常走 stopGeneration 与 buffer", async () => {
    const denied = createHarness({ getTaskMeta: vi.fn(async () => null) });
    await denied.responder.handleRequest(
      request("r1", { kind: "stop", workspacePath: WORKSPACE, taskId: TASK_ID }),
    );
    await denied.responder.handleRequest(
      request("r2", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        after: 0,
        waitMs: 0,
      }),
    );
    expect(denied.mock.stopGeneration).not.toHaveBeenCalled();
    expect(denied.mock.onDynamicTaskEvent).not.toHaveBeenCalled();
    expect(denied.posted.at(-2)).toMatchObject({ status: 404, body: { error: "task_not_found" } });
    expect(denied.posted.at(-1)).toMatchObject({ status: 404, body: { error: "task_not_found" } });

    const allowed = createHarness({}, undefined, FIXED_SEQ_EPOCH);
    await allowed.responder.handleRequest(
      request("r1", { kind: "stop", workspacePath: WORKSPACE, taskId: TASK_ID }),
    );
    expect(allowed.mock.stopGeneration).toHaveBeenCalledWith({
      taskId: TASK_ID,
      workspacePath: WORKSPACE,
    });
    expect(allowed.posted.at(-1)).toMatchObject({ ok: true, status: 202, body: { ok: true } });

    await allowed.responder.handleRequest(
      request("r2", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        after: 0,
        waitMs: 0,
      }),
    );
    expect(allowed.mock.onDynamicTaskEvent).toHaveBeenCalledTimes(1);
    expect(allowed.posted.at(-1)).toMatchObject({ status: 200, body: { events: [], nextSeq: 0 } });
  });

  it("服务缺失（getServices 返回 null）→ 503 unavailable_host", async () => {
    const posted: HostLocalTaskApiResponseMessage[] = [];
    const responder = createLocalTaskApiResponder({
      getServices: () => null,
      post: (message) => posted.push(message),
    });

    await responder.handleRequest(request("r1", { kind: "list", workspacePath: WORKSPACE }));

    expect(posted.at(-1)).toMatchObject({ status: 503, body: { error: "unavailable_host" } });
  });

  it("op 抛错（createTask reject）→ ok=false + 503 固定文案，原始错误只进 log", async () => {
    const { responder, posted, mock, log } = createHarness();
    mock.createTask.mockImplementation(async () => {
      throw new Error("boom");
    });

    await responder.handleRequest(
      request("r1", { kind: "create", workspacePath: WORKSPACE, prompt: "hi" }),
    );

    expect(posted.at(-1)).toMatchObject({
      ok: false,
      status: 503,
      body: { error: "unavailable_host" },
    });
    expect(JSON.stringify(posted.at(-1)!.body)).not.toContain("boom");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("boom"));
  });

  it("list：tasks 投影按 active 集合标 running/idle", async () => {
    const { responder, posted, mock } = createHarness();
    mock.listTasks.mockImplementation(
      async () =>
        [
          { taskId: "a", title: "A", updatedAt: 1 },
          { taskId: "b", title: "B", updatedAt: 2 },
        ] as never,
    );
    mock.listActiveTaskIds.mockImplementation(async () => ["a"]);

    await responder.handleRequest(request("r1", { kind: "list", workspacePath: WORKSPACE }));

    const tasks = (posted.at(-1)!.body as { tasks: Array<Record<string, unknown>> }).tasks;
    expect(tasks[0]).toMatchObject({ taskId: "a", title: "A", status: "running", updatedAt: 1 });
    expect(tasks[1]).toMatchObject({ taskId: "b", title: "B", status: "idle", updatedAt: 2 });
  });

  it("get：pendingElicitations → waiting_input", async () => {
    const { responder, posted, mock } = createHarness();
    mock.getTaskSnapshot.mockImplementation(async () =>
      snapshotMock({ runtime: { pendingElicitations: [{}] } }),
    );

    await responder.handleRequest(
      request("r1", { kind: "get", workspacePath: WORKSPACE, taskId: TASK_ID }),
    );

    expect(posted.at(-1)).toMatchObject({ status: 200, body: { status: "waiting_input" } });
  });

  it("send auto：受理即补订阅（onDynamicTaskEvent 挂上），随后 events 立即可查 input.queued", async () => {
    const { responder, posted, mock } = createHarness();

    await responder.handleRequest(
      request("r1", {
        kind: "send",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        text: "hello",
        delivery: "auto",
      }),
    );
    expect(mock.onDynamicTaskEvent).toHaveBeenCalledTimes(1);
    expect(posted.at(-1)).toMatchObject({ status: 202, body: { delivery: "sent" } });

    await responder.handleRequest(
      request("r2", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        after: 0,
        waitMs: 0,
      }),
    );
    const events = (posted.at(-1)!.body as { events: Array<{ type: string }> }).events;
    expect(events.some((event) => event.type === "input.queued")).toBe(true);
  });

  it("create：首条 prompt 失败 → 仍 201 + warning=first_prompt_failed，且不再尝试 renameTask", async () => {
    const { responder, posted, mock, log } = createHarness();
    mock.sendPrompt.mockImplementation(async () => {
      throw new Error("prompt rejected");
    });

    await responder.handleRequest(
      request("r1", { kind: "create", workspacePath: WORKSPACE, prompt: "hi", title: "T" }),
    );

    expect(posted.at(-1)).toMatchObject({
      status: 201,
      body: { taskId: TASK_ID, warning: "first_prompt_failed" },
    });
    expect((posted.at(-1)!.body as { taskId: string }).taskId).toBe(TASK_ID);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("prompt rejected"));
    // 首 prompt 已失败时 defer 模式的 session 仍可能未落盘：跳过 rename，避免再一次必然失败。
    expect(mock.renameTask).not.toHaveBeenCalled();
  });

  it("create：订阅建立失败不回滚 → 仍 201 且 taskId 在、sendPrompt 照发", async () => {
    const { responder, posted, mock } = createHarness({
      onDynamicTaskEvent: vi.fn(() => {
        throw new Error("subscription failed");
      }),
    });

    await responder.handleRequest(
      request("r1", { kind: "create", workspacePath: WORKSPACE, prompt: "hi" }),
    );

    expect(posted.at(-1)).toMatchObject({ ok: true, status: 201 });
    expect((posted.at(-1)!.body as { taskId?: string }).taskId).toBe(TASK_ID);
    expect(mock.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it("op 抛错（stopGeneration reject）→ 出站固定文案 unavailable_host，不含原始错误文本", async () => {
    const { responder, posted, mock, log } = createHarness();
    mock.stopGeneration.mockImplementation(async () => {
      throw new Error("stop exploded");
    });

    await responder.handleRequest(
      request("r1", { kind: "stop", workspacePath: WORKSPACE, taskId: TASK_ID }),
    );

    expect(posted.at(-1)).toMatchObject({
      ok: false,
      status: 503,
      body: { error: "unavailable_host" },
    });
    expect(JSON.stringify(posted.at(-1)!.body)).not.toContain("stop exploded");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("stop exploded"));
  });

  it("终态修剪：succeeded 终态后延迟释放 buffer，流事件不再入 buffer、events 查询懒建新 buffer", async () => {
    const { responder, posted, eventListeners, terminalListeners, mock } = createHarness(
      {},
      undefined,
      FIXED_SEQ_EPOCH,
    );

    await responder.handleRequest(
      request("r1", { kind: "create", workspacePath: WORKSPACE, prompt: "hi" }),
    );
    expect(mock.onDynamicTaskEvent).toHaveBeenCalledTimes(1);
    const streamListener = eventListeners[0]!;
    const terminalListener = terminalListeners[0]!;

    // 三种 outcome 都算终态：succeeded 也会排修剪 timer（terminalPruneDelayMs=10）。
    terminalListener({ outcome: "succeeded" });
    await new Promise((resolve) => setTimeout(resolve, 30));

    // 修剪后 buffer 已移除：流事件（含 disposed 订阅迟到的投递）不再累积。
    streamListener({ type: "task_run_started", turnId: "after-prune" });
    await responder.handleRequest(
      request("r2", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        after: 0,
        waitMs: 0,
      }),
    );

    expect(posted.at(-1)).toMatchObject({
      ok: true,
      status: 200,
      body: { events: [], nextSeq: 0 },
    });
    // events 查询懒建了新 buffer（第 2 次订阅），证明旧 buffer 已被修剪释放。
    expect(mock.onDynamicTaskEvent).toHaveBeenCalledTimes(2);
  });

  it("events：挂起唤醒按该请求的 after 过滤——只投新事件，不重发已读旧事件", async () => {
    const { responder, posted, eventListeners } = createHarness({}, undefined, FIXED_SEQ_EPOCH);
    await responder.handleRequest(
      request("r0", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        after: 0,
        waitMs: 0,
      }),
    );
    eventListeners[0]!({ type: "task_run_started", turnId: "t1" });
    eventListeners[0]!({ type: "task_run_started", turnId: "t2" });

    // after=2（两条旧事件都已读过）：请求时无积压 → 真挂起；唤醒只应投第 3 条。
    // （若 after=1 且 seq2 已在 buffer，seq2 已满足 seq>after，会在注册 waiter 前走积压即返，测不到唤醒过滤。）
    const pending = responder.handleRequest(
      request("r1", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        after: 2,
        waitMs: 5000,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0)); // 等挂起注册落地
    eventListeners[0]!({ type: "task_run_started", turnId: "t3" });
    await pending;

    const body = posted.at(-1)!.body as {
      events: Array<{ seq: number; turnId: string }>;
      nextSeq: number;
    };
    expect(body.nextSeq).toBe(3);
    expect(body.events).toHaveLength(1);
    expect(body.events[0]).toMatchObject({ seq: 3, type: "turn.started", turnId: "t3" });
    expect(body.events.some((event) => event.seq <= 2)).toBe(false);
  }, 8000);

  it("events：终态修剪懒重建后旧水位落在高水位之前 → resync；after=0 → 从当前 nextSeq 开始跟", async () => {
    const { responder, posted, eventListeners, terminalListeners } = createHarness(
      {},
      undefined,
      FIXED_SEQ_EPOCH,
    );

    await responder.handleRequest(
      request("r1", { kind: "create", workspacePath: WORKSPACE, prompt: "hi" }),
    );
    eventListeners[0]!({ type: "task_run_started", turnId: "t1" });
    eventListeners[0]!({ type: "task_run_started", turnId: "t2" });
    terminalListeners[0]!({ outcome: "succeeded" });
    await new Promise((resolve) => setTimeout(resolve, 30)); // terminalPruneDelayMs=10，确保修剪已落地

    // 旧 buffer 已整体释放、seq 2 未读：旧水位 after=1 只能 resync（先 ensure 新 buffer 收集后续事件）。
    await responder.handleRequest(
      request("r2", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        after: 1,
        waitMs: 0,
      }),
    );
    expect(posted.at(-1)).toMatchObject({ ok: true, status: 200, body: { resync: true } });

    // after=0：新 buffer 已存在（上一次调用懒建），从当前 nextSeq（释放时的高水位）开始跟。
    await responder.handleRequest(
      request("r3", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        after: 0,
        waitMs: 0,
      }),
    );
    expect(posted.at(-1)).toMatchObject({
      ok: true,
      status: 200,
      body: { events: [], nextSeq: 2 },
    });
  });

  it("events：没有高水位的新缓冲从时间纪元起编——全新 responder 上 send 后涨到 3 条，旧水位 after=2 → resync", async () => {
    const { responder, posted, eventListeners } = createHarness();
    await responder.handleRequest(
      request("r1", {
        kind: "send",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        text: "hi",
        delivery: "auto",
      }),
    );
    // send 的 input.queued + 两条流事件：新缓冲共 3 条。
    eventListeners[0]!({ type: "task_run_started", turnId: "t1" });
    eventListeners[0]!({ type: "task_run_started", turnId: "t2" });
    await responder.handleRequest(
      request("r2", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        after: 2,
        waitMs: 0,
      }),
    );
    expect(posted.at(-1)).toMatchObject({ ok: true, status: 200, body: { resync: true } });

    await responder.handleRequest(
      request("r3", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        after: 0,
        waitMs: 0,
      }),
    );
    const body = posted.at(-1)!.body as { events: Array<{ seq: number }>; nextSeq: number };
    expect(body.events).toHaveLength(3);
    expect(Number.isSafeInteger(body.nextSeq)).toBe(true);
    expect(body.events[0]!.seq).toBeGreaterThan(1_000_000);
    expect(body.events.map((event) => event.seq - body.events[0]!.seq)).toEqual([0, 1, 2]);
  });

  it("events：高水位被淘汰的任务重建时不接旧编号——释放前 nextSeq 为 H，重建后 after=H → resync", async () => {
    const { responder, posted, eventListeners } = createHarness({}, undefined, FIXED_SEQ_EPOCH);
    const send = (id: string, taskId: string) =>
      responder.handleRequest(
        request(id, {
          kind: "send",
          workspacePath: WORKSPACE,
          taskId,
          text: "hi",
          delivery: "auto",
        }),
      );
    const eventsBody = async (id: string, taskId: string, after: number) => {
      await responder.handleRequest(
        request(id, { kind: "events", workspacePath: WORKSPACE, taskId, after, waitMs: 0 }),
      );
      return posted.at(-1)!.body as { nextSeq?: number; resync?: true };
    };
    // 第一个任务先建缓冲，再有 10000 个任务建缓冲；一次回收按建缓冲先后释放全部，
    // 高水位表超上限，第一个任务的高水位被淘汰。
    await send("r0", TASK_ID);
    const highWater = (await eventsBody("r0-events", TASK_ID, 0)).nextSeq!;
    for (let index = 0; index < 10_000; index += 1) await send(`r-${index}`, `task-other-${index}`);
    await responder.handleRequest(
      request("rc", { kind: "reclaim", workspacePath: WORKSPACE, viewedTaskIds: [] }),
    );
    expect(posted.at(-1)).toMatchObject({ body: { outcome: "released" } });

    await send("r1", TASK_ID);
    eventListeners.at(-1)!({ type: "task_run_started", turnId: "t1" });
    eventListeners.at(-1)!({ type: "task_run_started", turnId: "t2" });
    // 高水位若没被淘汰，重建会接着 H 编号、after=H 照常接着收；被淘汰则只能 resync。
    expect(await eventsBody("r2", TASK_ID, highWater)).toEqual({ resync: true });
  }, 30_000);

  it("events：时钟固定时连建两个新缓冲，第二个起点 = 第一个已发出的最大 seq + 1", async () => {
    const { responder, posted, eventListeners } = createHarness({}, undefined, () => 1_000);
    await responder.handleRequest(
      request("r1", {
        kind: "send",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        text: "hi",
        delivery: "auto",
      }),
    );
    eventListeners[0]!({ type: "task_run_started", turnId: "t1" });
    eventListeners[0]!({ type: "task_run_started", turnId: "t2" });
    // 第一个缓冲起点 1000：input.queued 1001，两条流事件 1002、1003。
    await responder.handleRequest(
      request("r2", {
        kind: "events",
        workspacePath: WORKSPACE,
        taskId: "task-2",
        after: 0,
        waitMs: 0,
      }),
    );
    expect(posted.at(-1)).toMatchObject({ body: { events: [], nextSeq: 1_004 } });
  });

  it("events：时钟回拨后高水位被淘汰的任务，重建起点仍大于旧 after", async () => {
    let clock = 5_000;
    const { responder, posted, eventListeners } = createHarness({}, undefined, () => clock);
    const send = (id: string, taskId: string) =>
      responder.handleRequest(
        request(id, {
          kind: "send",
          workspacePath: WORKSPACE,
          taskId,
          text: "hi",
          delivery: "auto",
        }),
      );
    const eventsBody = async (id: string, after: number) => {
      await responder.handleRequest(
        request(id, {
          kind: "events",
          workspacePath: WORKSPACE,
          taskId: TASK_ID,
          after,
          waitMs: 0,
        }),
      );
      return posted.at(-1)!.body as { nextSeq?: number; resync?: true };
    };
    await send("r0", TASK_ID);
    for (let index = 0; index < 20_000; index += 1) {
      eventListeners[0]!({ type: "task_run_started", turnId: `t${index}` });
    }
    const oldAfter = (await eventsBody("r0-events", 0)).nextSeq!;
    clock = 0; // 时钟回拨
    for (let index = 0; index < 10_000; index += 1) await send(`r-${index}`, `task-other-${index}`);
    await responder.handleRequest(
      request("rc", { kind: "reclaim", workspacePath: WORKSPACE, viewedTaskIds: [] }),
    );

    const rebuilt = await eventsBody("r1", 0);
    expect(rebuilt.nextSeq!).toBeGreaterThan(oldAfter);
    expect(await eventsBody("r2", oldAfter)).toEqual({ resync: true });
  }, 30_000);

  it("create：renameTask 失败（发生在 sendPrompt 成功后）→ 201 + warning=rename_failed", async () => {
    const renamed = createHarness({
      renameTask: vi.fn(async () => {
        throw new Error("rename rejected");
      }),
    });
    await renamed.responder.handleRequest(
      request("r1", { kind: "create", workspacePath: WORKSPACE, prompt: "hi", title: "T" }),
    );
    expect(renamed.posted.at(-1)).toMatchObject({
      status: 201,
      body: { taskId: TASK_ID, warning: "rename_failed" },
    });
    expect(renamed.log).toHaveBeenCalledWith(expect.stringContaining("rename rejected"));
    // rename 在首条 prompt 成功之后才被尝试。
    expect(renamed.mock.sendPrompt).toHaveBeenCalledTimes(1);
    expect(renamed.mock.renameTask.mock.invocationCallOrder[0]!).toBeGreaterThan(
      renamed.mock.sendPrompt.mock.invocationCallOrder[0]!,
    );

    // rename 与首条 prompt 同败时：rename 被跳过，warning 取 first_prompt_failed。
    const both = createHarness({
      sendPrompt: vi.fn(async () => {
        throw new Error("prompt rejected");
      }),
      renameTask: vi.fn(async () => null),
    });
    await both.responder.handleRequest(
      request("r2", { kind: "create", workspacePath: WORKSPACE, prompt: "hi", title: "T" }),
    );
    expect(both.mock.renameTask).not.toHaveBeenCalled();
    expect(both.posted.at(-1)).toMatchObject({
      status: 201,
      body: { taskId: TASK_ID, warning: "first_prompt_failed" },
    });
  });

  it("create：modelSelection 透传进 createTask（与 deferPersistence 并存）", async () => {
    const { responder, posted, mock } = createHarness();

    await responder.handleRequest(
      request("r1", {
        kind: "create",
        workspacePath: WORKSPACE,
        prompt: "hi",
        modelSelection: { providerId: "glm", modelId: "glm-4.7" },
      }),
    );

    expect(mock.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        workspacePath: WORKSPACE,
        deferPersistenceUntilFirstPrompt: true,
        modelSelection: { providerId: "glm", modelId: "glm-4.7" },
      }),
    );
    expect(posted.at(-1)).toMatchObject({ ok: true, status: 201, body: { taskId: TASK_ID } });
  });

  it("listModels：getView() 投影 providers/models（displayName 回落、thoughtLevels 缺省空、defaultThoughtLevel 同源 values.at(-1)、isDefault 按 preferred）", async () => {
    // 形状对齐 ModelSelectionView：providerName 可缺省；config.optionSpecs 按
    // RegistryModelConfigObject 恒存在（reasoningLevel 才可缺省）。
    const view = {
      revision: 1,
      providers: [
        {
          providerId: "glm",
          providerName: "智谱 GLM",
          config: {},
          models: [
            {
              modelId: "glm-4.7",
              config: { optionSpecs: { reasoningLevel: { values: ["low", "high"] } } },
            },
            { modelId: "glm-4.7-air", config: { optionSpecs: {} } },
          ],
        },
        {
          providerId: "bare",
          config: {},
          models: [{ modelId: "m1", config: { optionSpecs: {} } }],
        },
      ],
      preferredSelection: {
        providerId: "glm",
        modelId: "glm-4.7",
        options: { reasoningLevel: "high" },
      },
    };
    const { responder, posted } = createHarness({}, { getView: async () => view });

    await responder.handleRequest(request("r2", { kind: "listModels", workspacePath: WORKSPACE }));

    expect(posted.at(-1)).toEqual({
      type: "local-task-api-response",
      requestId: "r2",
      ok: true,
      status: 200,
      body: {
        providers: [
          {
            providerId: "glm",
            displayName: "智谱 GLM",
            models: [
              {
                modelId: "glm-4.7",
                displayName: "glm-4.7",
                thoughtLevels: ["low", "high"],
                // 与 GUI 新建对话补档位同源：values.at(-1)。
                defaultThoughtLevel: "high",
                isDefault: true,
              },
              {
                modelId: "glm-4.7-air",
                displayName: "glm-4.7-air",
                thoughtLevels: [],
                isDefault: false,
              },
            ],
          },
          {
            providerId: "bare",
            displayName: "bare", // providerName 缺省回落 providerId
            models: [{ modelId: "m1", displayName: "m1", thoughtLevels: [], isDefault: false }],
          },
        ],
        preferred: { providerId: "glm", modelId: "glm-4.7", options: { reasoningLevel: "high" } },
      },
    });
  });

  it("listModels：IModelSelectionService 未注册 → 503 unavailable_host", async () => {
    const { responder, posted } = createHarness(); // 缺省不注册模型服务

    await responder.handleRequest(request("r1", { kind: "listModels", workspacePath: WORKSPACE }));

    expect(posted.at(-1)).toMatchObject({
      ok: true,
      status: 503,
      body: { error: "unavailable_host" },
    });
  });

  it("setModel：getTaskMeta 查不到 → 404 前置，不触达 setModel", async () => {
    const { responder, posted, mock } = createHarness({
      getTaskMeta: vi.fn(async () => null),
    });

    await responder.handleRequest(
      request("r1", {
        kind: "setModel",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        modelSelection: { providerId: "p", modelId: "m" },
      }),
    );

    expect(mock.getTaskMeta).toHaveBeenCalledWith({ taskId: TASK_ID, workspacePath: WORKSPACE });
    expect(mock.setModel).not.toHaveBeenCalled();
    expect(posted.at(-1)).toMatchObject({ status: 404, body: { error: "task_not_found" } });
  });

  it("setModel：meta 命中 → setModel 以 uuid traceId 调用，应答 200 {ok:true}", async () => {
    const { responder, posted, mock } = createHarness();

    await responder.handleRequest(
      request("r1", {
        kind: "setModel",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        modelSelection: { providerId: "p", modelId: "m" },
      }),
    );

    expect(mock.setModel).toHaveBeenCalledWith({
      taskId: TASK_ID,
      traceId: expect.stringMatching(UUID_RE),
      modelSelection: { providerId: "p", modelId: "m" },
    });
    expect(posted.at(-1)).toMatchObject({ ok: true, status: 200, body: { ok: true } });
  });

  it("setModel：setModel 抛错 → 503 固定文案，原始错误只进 log 一行", async () => {
    const { responder, posted, log } = createHarness({
      setModel: vi.fn(async () => {
        throw new Error("boom");
      }),
    });

    await responder.handleRequest(
      request("r1", {
        kind: "setModel",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        modelSelection: { providerId: "p", modelId: "m" },
      }),
    );

    expect(posted.at(-1)).toMatchObject({
      ok: false,
      status: 503,
      body: { error: "unavailable_host" },
    });
    expect(JSON.stringify(posted.at(-1)!.body)).not.toContain("boom");
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("boom"));
  });

  it("create：reasoning-level-missing 按 GUI 同源补最高档（values.at(-1)），posted 201", async () => {
    const getView = vi.fn(async () => ({
      providers: [
        {
          providerId: "p",
          config: {},
          models: [
            {
              modelId: "m",
              config: { optionSpecs: { reasoningLevel: { values: ["low", "high"] } } },
            },
          ],
        },
      ],
      selectionIssue: "reasoning-level-missing",
    }));
    const { responder, posted, mock } = createHarness({}, { getView });

    await responder.handleRequest(
      request("r1", {
        kind: "create",
        workspacePath: WORKSPACE,
        prompt: "hi",
        modelSelection: { providerId: "p", modelId: "m" },
      }),
    );

    expect(getView).toHaveBeenCalledWith({ selection: { providerId: "p", modelId: "m" } });
    expect(mock.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        modelSelection: { providerId: "p", modelId: "m", options: { reasoningLevel: "high" } },
      }),
    );
    expect(posted.at(-1)).toMatchObject({ ok: true, status: 201, body: { taskId: TASK_ID } });
  });

  it("create：reasoning-level-missing 但模型无档位 → 原样透传（CLI 对无档位模型不要求）", async () => {
    const { responder, posted, mock } = createHarness(
      {},
      {
        getView: async () => ({
          providers: [
            {
              providerId: "p",
              config: {},
              models: [{ modelId: "m", config: { optionSpecs: {} } }],
            },
          ],
          selectionIssue: "reasoning-level-missing",
        }),
      },
    );

    await responder.handleRequest(
      request("r1", {
        kind: "create",
        workspacePath: WORKSPACE,
        prompt: "hi",
        modelSelection: { providerId: "p", modelId: "m" },
      }),
    );

    expect(mock.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ modelSelection: { providerId: "p", modelId: "m" } }),
    );
    expect(posted.at(-1)).toMatchObject({ ok: true, status: 201 });
  });

  it("create：provider-not-found → 400 invalid_model_selection，不触达 createTask", async () => {
    const { responder, posted, mock } = createHarness(
      {},
      {
        getView: async () => ({ selectionIssue: "provider-not-found" }),
      },
    );

    await responder.handleRequest(
      request("r1", {
        kind: "create",
        workspacePath: WORKSPACE,
        prompt: "hi",
        modelSelection: { providerId: "nope", modelId: "m" },
      }),
    );

    expect(posted.at(-1)).toMatchObject({
      ok: true,
      status: 400,
      body: { error: "invalid_model_selection", message: "provider-not-found" },
    });
    expect(mock.createTask).not.toHaveBeenCalled();
  });

  it("create：model-not-found → 400 invalid_model_selection，不触达 createTask", async () => {
    const { responder, posted, mock } = createHarness(
      {},
      {
        getView: async () => ({ selectionIssue: "model-not-found" }),
      },
    );

    await responder.handleRequest(
      request("r1", {
        kind: "create",
        workspacePath: WORKSPACE,
        prompt: "hi",
        modelSelection: { providerId: "p", modelId: "nope" },
      }),
    );

    expect(posted.at(-1)).toMatchObject({
      ok: true,
      status: 400,
      body: { error: "invalid_model_selection", message: "model-not-found" },
    });
    expect(mock.createTask).not.toHaveBeenCalled();
  });

  it("create：reasoning-level-not-supported → 400 invalid_model_selection，不触达 createTask", async () => {
    const { responder, posted, mock } = createHarness(
      {},
      {
        getView: async () => ({ selectionIssue: "reasoning-level-not-supported" }),
      },
    );

    await responder.handleRequest(
      request("r1", {
        kind: "create",
        workspacePath: WORKSPACE,
        prompt: "hi",
        modelSelection: { providerId: "p", modelId: "m", options: { reasoningLevel: "turbo" } },
      }),
    );

    expect(posted.at(-1)).toMatchObject({
      ok: true,
      status: 400,
      body: { error: "invalid_model_selection", message: "reasoning-level-not-supported" },
    });
    expect(mock.createTask).not.toHaveBeenCalled();
  });

  it("create：account-connection-unavailable → 400 invalid_model_selection 且不建任务", async () => {
    const { responder, posted, mock } = createHarness(
      {},
      {
        getView: async () => ({ selectionIssue: "account-connection-unavailable" }),
      },
    );

    await responder.handleRequest(
      request("r1", {
        kind: "create",
        workspacePath: WORKSPACE,
        prompt: "hi",
        modelSelection: {
          providerId: "account:bigmodel-individual-coding-plan",
          modelId: "GLM-5.3-Flash",
        },
      }),
    );

    expect(mock.createTask).not.toHaveBeenCalled();
    expect(posted.at(-1)).toMatchObject({
      ok: true,
      status: 400,
      body: { error: "invalid_model_selection", message: "account-connection-unavailable" },
    });
  });

  it("create：无 issue → 透传 effectiveSelection（服务端归一后的选择，不用请求原值）", async () => {
    const { responder, posted, mock } = createHarness(
      {},
      {
        getView: async () => ({
          effectiveSelection: {
            providerId: "real-provider",
            modelId: "m",
            options: { reasoningLevel: "high" },
          },
        }),
      },
    );

    await responder.handleRequest(
      request("r1", {
        kind: "create",
        workspacePath: WORKSPACE,
        prompt: "hi",
        modelSelection: { providerId: "account:plan-x", modelId: "m" },
      }),
    );

    expect(mock.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        modelSelection: {
          providerId: "real-provider",
          modelId: "m",
          options: { reasoningLevel: "high" },
        },
      }),
    );
    expect(posted.at(-1)).toMatchObject({ ok: true, status: 201 });
  });

  it("create：模型服务缺失 → 原样透传（旧行为，不阻断建会话）", async () => {
    const { responder, posted, mock } = createHarness(); // 缺省不注册 IModelSelectionService

    await responder.handleRequest(
      request("r1", {
        kind: "create",
        workspacePath: WORKSPACE,
        prompt: "hi",
        modelSelection: { providerId: "p", modelId: "m" },
      }),
    );

    expect(mock.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ modelSelection: { providerId: "p", modelId: "m" } }),
    );
    expect(posted.at(-1)).toMatchObject({ ok: true, status: 201, body: { taskId: TASK_ID } });
  });

  it("setModel：reasoning-level-missing 补最高档后调 setModel，应答 200 {ok:true}", async () => {
    const { responder, posted, mock } = createHarness(
      {},
      {
        getView: async () => ({
          providers: [
            {
              providerId: "p",
              config: {},
              models: [
                {
                  modelId: "m",
                  config: { optionSpecs: { reasoningLevel: { values: ["low", "high"] } } },
                },
              ],
            },
          ],
          selectionIssue: "reasoning-level-missing",
        }),
      },
    );

    await responder.handleRequest(
      request("r1", {
        kind: "setModel",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        modelSelection: { providerId: "p", modelId: "m" },
      }),
    );

    expect(mock.setModel).toHaveBeenCalledWith({
      taskId: TASK_ID,
      traceId: expect.stringMatching(UUID_RE),
      modelSelection: { providerId: "p", modelId: "m", options: { reasoningLevel: "high" } },
    });
    expect(posted.at(-1)).toMatchObject({ ok: true, status: 200, body: { ok: true } });
  });

  it("setModel：provider-not-found → 归属校验在前（getTaskMeta 已调）、400 且不调 setModel", async () => {
    const { responder, posted, mock } = createHarness(
      {},
      {
        getView: async () => ({ selectionIssue: "provider-not-found" }),
      },
    );

    await responder.handleRequest(
      request("r1", {
        kind: "setModel",
        workspacePath: WORKSPACE,
        taskId: TASK_ID,
        modelSelection: { providerId: "nope", modelId: "m" },
      }),
    );

    expect(mock.getTaskMeta).toHaveBeenCalledWith({ taskId: TASK_ID, workspacePath: WORKSPACE });
    expect(mock.setModel).not.toHaveBeenCalled();
    expect(posted.at(-1)).toMatchObject({
      ok: true,
      status: 400,
      body: { error: "invalid_model_selection", message: "provider-not-found" },
    });
  });

  describe("reclaim op（自动打开 workspace 的空闲回收，Host 侧执行）", () => {
    const listOp = { kind: "list", workspacePath: WORKSPACE } as const;
    const reclaimRequest = (id: string, viewedTaskIds: string[] = []) =>
      request(id, { kind: "reclaim", workspacePath: WORKSPACE, viewedTaskIds });
    const replyOf = (posted: HostLocalTaskApiResponseMessage[], id: string) =>
      posted.find((message) => message.requestId === id);
    function deferred<T>() {
      let resolve: (value: T) => void = () => {};
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    }

    it("无未结束任务、无查看中任务、无在飞请求 → releaseWorkspacePreparation 恰一次，回 released", async () => {
      const { responder, mock, posted } = createHarness();
      await responder.handleRequest(reclaimRequest("rc1"));
      expect(mock.releaseWorkspacePreparation).toHaveBeenCalledTimes(1);
      expect(mock.releaseWorkspacePreparation).toHaveBeenCalledWith({
        workspacePath: WORKSPACE,
        provider: "glm",
      });
      expect(replyOf(posted, "rc1")).toMatchObject({
        ok: true,
        status: 200,
        body: { outcome: "released" },
      });
    });

    it("Host 不再自行排期：普通请求之后无论多久都不回收", async () => {
      vi.useFakeTimers();
      try {
        const { responder, mock } = createHarness();
        await responder.handleRequest(request("r1", listOp));
        await vi.advanceTimersByTimeAsync(3_600_000);
        expect(mock.releaseWorkspacePreparation).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("有运行中任务 → busy unfinished，不回收；任务结束后再收 reclaim → released", async () => {
      let active = ["task-busy"];
      const { responder, mock, posted } = createHarness({
        listActiveTaskIds: vi.fn(async () => active),
      });
      await responder.handleRequest(reclaimRequest("rc1"));
      expect(mock.releaseWorkspacePreparation).not.toHaveBeenCalled();
      expect(replyOf(posted, "rc1")).toMatchObject({
        status: 200,
        body: { outcome: "busy", reason: "unfinished" },
      });
      active = [];
      await responder.handleRequest(reclaimRequest("rc2"));
      expect(mock.releaseWorkspacePreparation).toHaveBeenCalledTimes(1);
      expect(replyOf(posted, "rc2")).toMatchObject({ body: { outcome: "released" } });
    });

    it("等权限/等输入的已缓冲任务算未结束（listActiveTaskIds 为空也挡住）；交互结束后 released", async () => {
      let pending = true;
      const { responder, mock, posted } = createHarness({
        getTaskSnapshot: vi.fn(async () =>
          snapshotMock({
            runtime: pending ? { pendingElicitations: [{ requestId: "e1" }] } : {},
          }),
        ),
      });
      // create 建缓冲；listActiveTaskIds 恒为空，只有快照里的等输入能挡住回收。
      await responder.handleRequest(
        request("r1", { kind: "create", workspacePath: WORKSPACE, prompt: "hi" }),
      );
      await responder.handleRequest(reclaimRequest("rc1"));
      expect(mock.releaseWorkspacePreparation).not.toHaveBeenCalled();
      expect(replyOf(posted, "rc1")).toMatchObject({
        body: { outcome: "busy", reason: "unfinished" },
      });
      pending = false;
      await responder.handleRequest(reclaimRequest("rc2"));
      expect(mock.releaseWorkspacePreparation).toHaveBeenCalledTimes(1);
    });

    it("查看中的任务属于本 workspace（getTaskMeta 命中）→ busy viewing；属于别的 workspace 或没有查看中任务（新建任务空白页）→ released", async () => {
      const { responder, mock, posted } = createHarness({
        getTaskMeta: vi.fn(async ({ taskId }: { taskId: string }) =>
          taskId === "task-here" ? ({ taskId, workspacePath: WORKSPACE } as never) : null,
        ),
      });
      await responder.handleRequest(reclaimRequest("rc1", ["task-elsewhere", "task-here"]));
      expect(mock.getTaskMeta).toHaveBeenCalledWith({
        taskId: "task-here",
        workspacePath: WORKSPACE,
      });
      expect(mock.releaseWorkspacePreparation).not.toHaveBeenCalled();
      expect(replyOf(posted, "rc1")).toMatchObject({
        body: { outcome: "busy", reason: "viewing" },
      });

      await responder.handleRequest(reclaimRequest("rc2", ["task-elsewhere"]));
      expect(replyOf(posted, "rc2")).toMatchObject({ body: { outcome: "released" } });
      // 空白页没有激活任务：Main 给空列表，认不出「正在看」，照常回收（拍板接受的边界）。
      await responder.handleRequest(reclaimRequest("rc3", []));
      expect(replyOf(posted, "rc3")).toMatchObject({ body: { outcome: "released" } });
      expect(mock.releaseWorkspacePreparation).toHaveBeenCalledTimes(2);
    });

    it("有在飞请求 → busy activity，不回收；在飞请求结清后 released", async () => {
      const listing = deferred<never[]>();
      const { responder, mock, posted } = createHarness({
        listTasks: vi.fn(() => listing.promise),
      });
      const inFlight = responder.handleRequest(request("r1", listOp));
      await responder.handleRequest(reclaimRequest("rc1"));
      expect(mock.releaseWorkspacePreparation).not.toHaveBeenCalled();
      expect(replyOf(posted, "rc1")).toMatchObject({
        body: { outcome: "busy", reason: "activity" },
      });
      listing.resolve([]);
      await inFlight;
      await responder.handleRequest(reclaimRequest("rc2"));
      expect(replyOf(posted, "rc2")).toMatchObject({ body: { outcome: "released" } });
    });

    it("判定期间有新请求到达（已处理完）→ busy activity，本轮不回收", async () => {
      const activeCheck = deferred<string[]>();
      let calls = 0;
      const { responder, mock, posted } = createHarness({
        listActiveTaskIds: vi.fn(() => {
          calls += 1;
          // 第 1 次是 reclaim 的未结束判定，挂起到测试放行；其余（list op 自己）立即返回。
          return calls === 1 ? activeCheck.promise : Promise.resolve([]);
        }),
      });
      const reclaiming = responder.handleRequest(reclaimRequest("rc1"));
      await responder.handleRequest(request("r2", listOp));
      activeCheck.resolve([]);
      await reclaiming;
      expect(mock.releaseWorkspacePreparation).not.toHaveBeenCalled();
      expect(replyOf(posted, "rc1")).toMatchObject({
        body: { outcome: "busy", reason: "activity" },
      });
    });

    it("release 进行中到达的请求等回收结清后才进入服务层", async () => {
      const releasing = deferred<void>();
      const { responder, mock, posted } = createHarness({
        releaseWorkspacePreparation: vi.fn(() => releasing.promise),
      });
      const reclaiming = responder.handleRequest(reclaimRequest("rc1"));
      await vi.waitFor(() => expect(mock.releaseWorkspacePreparation).toHaveBeenCalledTimes(1));

      const during = responder.handleRequest(request("r-during", listOp));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(mock.listTasks).not.toHaveBeenCalled();
      expect(replyOf(posted, "r-during")).toBeUndefined();

      releasing.resolve();
      await reclaiming;
      await during;
      expect(mock.listTasks).toHaveBeenCalledTimes(1);
      expect(replyOf(posted, "r-during")).toBeDefined();
      expect(replyOf(posted, "rc1")).toMatchObject({ body: { outcome: "released" } });
    });

    it("回收闸覆盖释放缓冲整段：回收进行中到达的 send 在回收结束后新建的订阅不被释放、照常收事件", async () => {
      // 防的回归：把释放缓冲挪到闸外（闸只盖 release）并在两者之间插入 await，等闸的 send 会先重建
      // 缓冲与订阅、随后被本次释放误删。现有实现下微任务顺序本就安全，本用例不证明修复的必要性。
      const releasing = deferred<void>();
      const disposes: Array<ReturnType<typeof vi.fn>> = [];
      const { responder, mock, posted, eventListeners } = createHarness({
        releaseWorkspacePreparation: vi.fn(() => releasing.promise),
        onDynamicTaskEvent: vi.fn(() => (listener: (event: unknown) => void) => {
          eventListeners.push(listener);
          const dispose = vi.fn();
          disposes.push(dispose);
          return { dispose };
        }),
      });
      await responder.handleRequest(
        request("r1", { kind: "create", workspacePath: WORKSPACE, prompt: "hi" }),
      );
      const reclaiming = responder.handleRequest(reclaimRequest("rc1"));
      await vi.waitFor(() => expect(mock.releaseWorkspacePreparation).toHaveBeenCalledTimes(1));
      const during = responder.handleRequest(
        request("r-send", {
          kind: "send",
          workspacePath: WORKSPACE,
          taskId: TASK_ID,
          text: "again",
          delivery: "auto",
        }),
      );
      releasing.resolve();
      await reclaiming;
      await during;

      expect(mock.onDynamicTaskEvent).toHaveBeenCalledTimes(2);
      expect(disposes[0]).toHaveBeenCalledTimes(1);
      expect(disposes[1]).not.toHaveBeenCalled();
      eventListeners.at(-1)!({ type: "task_run_started", turnId: "n1" });
      await responder.handleRequest(
        request("r-events", {
          kind: "events",
          workspacePath: WORKSPACE,
          taskId: TASK_ID,
          after: 0,
          waitMs: 0,
        }),
      );
      const body = replyOf(posted, "r-events")!.body as { events: Array<{ type: string }> };
      expect(body.events.map((event) => event.type)).toContain("turn.started");
    });

    it("回收成功后释放该 workspace 的事件缓冲与流订阅：再发消息新建缓冲、订阅 +1，旧水位回 resync", async () => {
      const disposes: Array<ReturnType<typeof vi.fn>> = [];
      const { responder, mock, posted, eventListeners } = createHarness({
        onDynamicTaskEvent: vi.fn(() => (listener: (event: unknown) => void) => {
          eventListeners.push(listener);
          const dispose = vi.fn();
          disposes.push(dispose);
          return { dispose };
        }),
      });
      await responder.handleRequest(
        request("r1", { kind: "create", workspacePath: WORKSPACE, prompt: "hi" }),
      );
      expect(mock.onDynamicTaskEvent).toHaveBeenCalledTimes(1);
      eventListeners[0]!({ type: "task_run_started", taskId: TASK_ID, turnId: "turn-1" });
      eventListeners[0]!({ type: "task_run_started", taskId: TASK_ID, turnId: "turn-2" });

      await responder.handleRequest(reclaimRequest("rc1"));
      expect(mock.releaseWorkspacePreparation).toHaveBeenCalledTimes(1);
      expect(disposes[0]).toHaveBeenCalledTimes(1);

      await responder.handleRequest(
        request("r2", {
          kind: "send",
          workspacePath: WORKSPACE,
          taskId: TASK_ID,
          text: "again",
          delivery: "auto",
        }),
      );
      expect(mock.onDynamicTaskEvent).toHaveBeenCalledTimes(2);

      await responder.handleRequest(
        request("r3", {
          kind: "events",
          workspacePath: WORKSPACE,
          taskId: TASK_ID,
          after: 1,
          waitMs: 0,
        }),
      );
      expect(posted.at(-1)).toMatchObject({ ok: true, status: 200, body: { resync: true } });
    });

    it("回收后重建的缓冲接着旧高水位编号：新缓冲刚建或已涨到 ≥ 旧 after 时，旧水位都回 resync；恰为高水位的接着收", async () => {
      const { responder, posted, eventListeners } = createHarness({}, undefined, FIXED_SEQ_EPOCH);
      const eventsAfter = async (id: string, after: number) => {
        await responder.handleRequest(
          request(id, {
            kind: "events",
            workspacePath: WORKSPACE,
            taskId: TASK_ID,
            after,
            waitMs: 0,
          }),
        );
        return posted.at(-1)!.body as {
          events?: Array<{ seq: number }>;
          nextSeq?: number;
          resync?: true;
        };
      };
      await responder.handleRequest(
        request("r1", { kind: "create", workspacePath: WORKSPACE, prompt: "hi" }),
      );
      for (const turnId of ["t1", "t2", "t3"]) {
        eventListeners[0]!({ type: "task_run_started", turnId });
      }
      await responder.handleRequest(reclaimRequest("rc1")); // 旧高水位 3，客户端只读到 1

      await responder.handleRequest(
        request("r2", {
          kind: "send",
          workspacePath: WORKSPACE,
          taskId: TASK_ID,
          text: "again",
          delivery: "auto",
        }),
      );
      expect(await eventsAfter("r3", 1)).toEqual({ resync: true }); // 新缓冲只有 send 的 input.queued
      for (const turnId of ["n1", "n2", "n3"]) {
        eventListeners.at(-1)!({ type: "task_run_started", turnId });
      }
      expect(await eventsAfter("r4", 1)).toEqual({ resync: true }); // 新缓冲已涨过旧 after
      // 新缓冲从 4 编号：send 的 input.queued 是 4，新一轮 3 条是 5..7。
      const caughtUp = await eventsAfter("r5", 3);
      expect(caughtUp.nextSeq).toBe(7);
      expect(caughtUp.events?.map((event) => event.seq)).toEqual([4, 5, 6, 7]);
    });

    it("release 失败只记日志、不抛出，回 busy failed；之后再收 reclaim 照常执行", async () => {
      let fail = true;
      const { responder, mock, posted, log } = createHarness({
        releaseWorkspacePreparation: vi.fn(async () => {
          if (fail) throw new Error("boom");
        }),
      });
      await responder.handleRequest(reclaimRequest("rc1"));
      expect(replyOf(posted, "rc1")).toMatchObject({
        ok: true,
        status: 200,
        body: { outcome: "busy", reason: "failed" },
      });
      // 断言失败分支自己的日志原文：其它回收日志不含这句，删掉失败分支即变红。
      expect(
        log.mock.calls.some(
          (call) =>
            String(call[0]).includes("reclaim auto-opened workspace failed") &&
            String(call[0]).includes("boom"),
        ),
      ).toBe(true);
      fail = false;
      await responder.handleRequest(reclaimRequest("rc2"));
      expect(mock.releaseWorkspacePreparation).toHaveBeenCalledTimes(2);
      expect(replyOf(posted, "rc2")).toMatchObject({ body: { outcome: "released" } });
    });

    it("回收日志不含 workspace 路径（ws=8 位十六进制）；普通请求不打日志", async () => {
      let active = ["task-busy"];
      const { responder, log } = createHarness({
        listActiveTaskIds: vi.fn(async () => active),
        releaseWorkspacePreparation: vi.fn(async () => {
          throw new Error(`cannot release ${WORKSPACE}`);
        }),
      });
      await responder.handleRequest(request("r1", listOp));
      await responder.handleRequest(request("r2", listOp));
      expect(log).not.toHaveBeenCalled();

      await responder.handleRequest(reclaimRequest("rc1")); // deferred
      active = [];
      await responder.handleRequest(reclaimRequest("rc2")); // failed
      const lines = log.mock.calls.map((call) => String(call[0]));
      expect(lines.some((line) => line.includes("reclaim deferred"))).toBe(true);
      expect(lines.some((line) => line.includes("reclaim auto-opened workspace failed"))).toBe(
        true,
      );
      for (const line of lines) {
        expect(line).not.toContain(WORKSPACE);
        expect(line).toMatch(/ws=[0-9a-f]{8}\b/);
      }
    });
  });
});
