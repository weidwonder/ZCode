import { describe, expect, it } from "vitest";
import {
  hostIncomingMessageSchema,
  hostLocalTaskApiRequestMessageSchema,
  hostLocalTaskApiResponseMessageSchema,
  hostResponseMessageSchema,
  localTaskApiRequestOpSchema,
  localTaskApiTaskModes,
} from "@zcode/shared";

const workspacePath = "/Users/dev/project";

describe("本机任务 API 的 Host 消息 schema", () => {
  it("main → host 请求进入 hostIncomingMessageSchema 的判别联合", () => {
    const message = {
      type: "local-task-api-request",
      requestId: "req_1",
      op: { kind: "get", workspacePath, taskId: "task_1" },
    };
    expect(hostIncomingMessageSchema.parse(message)).toEqual(message);
    expect(hostLocalTaskApiRequestMessageSchema.parse(message)).toEqual(message);
  });

  it("host → main 应答进入 hostResponseMessageSchema 的判别联合，status 限 200–599", () => {
    const message = {
      type: "local-task-api-response",
      requestId: "req_1",
      ok: true,
      status: 200,
      body: { taskId: "task_1" },
    };
    expect(hostResponseMessageSchema.parse(message)).toEqual(message);
    expect(() =>
      hostLocalTaskApiResponseMessageSchema.parse({ ...message, status: 199 }),
    ).toThrow();
    expect(() =>
      hostLocalTaskApiResponseMessageSchema.parse({ ...message, status: 600 }),
    ).toThrow();
  });

  it("请求与 op 都是 strict：多余字段整条拒绝", () => {
    expect(() =>
      hostLocalTaskApiRequestMessageSchema.parse({
        type: "local-task-api-request",
        requestId: "req_1",
        op: { kind: "list", workspacePath },
        extra: true,
      }),
    ).toThrow();
    expect(() =>
      localTaskApiRequestOpSchema.parse({ kind: "list", workspacePath, taskId: "task_1" }),
    ).toThrow();
  });

  it("接受全部八种 op", () => {
    const modelSelection = { providerId: "zai", modelId: "glm-5" };
    const ops = [
      { kind: "create", workspacePath, prompt: "hi", mode: "plan", title: "t" },
      { kind: "send", workspacePath, taskId: "task_1", text: "go", delivery: "steer" },
      { kind: "stop", workspacePath, taskId: "task_1" },
      { kind: "get", workspacePath, taskId: "task_1" },
      { kind: "events", workspacePath, taskId: "task_1", after: 0, waitMs: 30_000 },
      { kind: "list", workspacePath },
      { kind: "setModel", workspacePath, taskId: "task_1", modelSelection },
      { kind: "listModels", workspacePath },
    ];
    for (const op of ops) {
      const parsed = localTaskApiRequestOpSchema.safeParse(op);
      expect(parsed.success, JSON.stringify(parsed.error?.issues ?? null)).toBe(true);
    }
  });

  it("create 的 mode 只认 localTaskApiTaskModes 全集", () => {
    for (const mode of localTaskApiTaskModes) {
      expect(() =>
        localTaskApiRequestOpSchema.parse({ kind: "create", workspacePath, prompt: "p", mode }),
      ).not.toThrow();
    }
    expect(() =>
      localTaskApiRequestOpSchema.parse({
        kind: "create",
        workspacePath,
        prompt: "p",
        mode: "bogus",
      }),
    ).toThrow();
  });

  it("send 的 delivery 只认 auto/queue/steer", () => {
    const base = { kind: "send", workspacePath, taskId: "task_1", text: "x" };
    for (const delivery of ["auto", "queue", "steer"]) {
      expect(() => localTaskApiRequestOpSchema.parse({ ...base, delivery })).not.toThrow();
    }
    expect(() => localTaskApiRequestOpSchema.parse({ ...base, delivery: "guide" })).toThrow();
  });

  it("events 的 after 为非负整数，waitMs 限 0–30000", () => {
    const base = { kind: "events", workspacePath, taskId: "task_1" };
    expect(() => localTaskApiRequestOpSchema.parse({ ...base, after: -1, waitMs: 0 })).toThrow();
    expect(() => localTaskApiRequestOpSchema.parse({ ...base, after: 1.5, waitMs: 0 })).toThrow();
    expect(() =>
      localTaskApiRequestOpSchema.parse({ ...base, after: 0, waitMs: 30_001 }),
    ).toThrow();
  });

  it("workspacePath 不得为空串", () => {
    expect(() => localTaskApiRequestOpSchema.parse({ kind: "list", workspacePath: "" })).toThrow();
  });

  it("reclaim op（Main 内部，不对 HTTP 暴露）：viewedTaskIds 必填、可为空数组、元素非空，未知字段 strict 拒绝", () => {
    const base = { kind: "reclaim", workspacePath };
    expect(localTaskApiRequestOpSchema.safeParse({ ...base, viewedTaskIds: [] }).success).toBe(
      true,
    );
    expect(
      localTaskApiRequestOpSchema.safeParse({ ...base, viewedTaskIds: ["task_1"] }).success,
    ).toBe(true);
    expect(localTaskApiRequestOpSchema.safeParse(base).success).toBe(false);
    expect(localTaskApiRequestOpSchema.safeParse({ ...base, viewedTaskIds: [""] }).success).toBe(
      false,
    );
    expect(
      localTaskApiRequestOpSchema.safeParse({ ...base, viewedTaskIds: [], extra: 1 }).success,
    ).toBe(false);
  });

  it("请求消息只有 type/requestId/op：autoOpened 等额外字段被 strict 拒绝", () => {
    const base = {
      type: "local-task-api-request",
      requestId: "r1",
      op: { kind: "list", workspacePath: "/ws" },
    };
    expect(hostLocalTaskApiRequestMessageSchema.safeParse(base).success).toBe(true);
    expect(
      hostLocalTaskApiRequestMessageSchema.safeParse({ ...base, autoOpened: true }).success,
    ).toBe(false);
    expect(hostLocalTaskApiRequestMessageSchema.safeParse({ ...base, extra: 1 }).success).toBe(
      false,
    );
  });
});
