import { describe, expect, it, vi } from "vitest";
import { createLocalTaskApiWorkspaceOpener } from "../src/main/localTaskApiWorkspaceOpener.js";

const host = { postMessage: vi.fn() };
const logger = { warn: vi.fn() };

describe("localTaskApiWorkspaceOpener autoOpened 标注", () => {
  it("workspace 已注册：直接 ready，不触发 openWorkspace，不带 autoOpened", async () => {
    const openWorkspace = vi.fn(() => "opened" as const);
    const opener = createLocalTaskApiWorkspaceOpener({
      resolveHost: () => host,
      openWorkspace,
      logger,
    });
    const result = await opener.ensureWorkspaceReady("/ws");
    expect(result).toEqual({ kind: "ready", host });
    expect(result.kind === "ready" && result.autoOpened).toBeFalsy();
    expect(openWorkspace).not.toHaveBeenCalled();
  });

  it("本次由 openWorkspace 打开后 Host 注册：ready 且 autoOpened 为 true", async () => {
    let registered = false;
    const openWorkspace = vi.fn(() => {
      registered = true;
      return "opened" as const;
    });
    const opener = createLocalTaskApiWorkspaceOpener({
      resolveHost: () => (registered ? host : null),
      openWorkspace,
      pollMs: 1,
      logger,
    });
    const result = await opener.ensureWorkspaceReady("/ws");
    expect(result).toEqual({ kind: "ready", host, autoOpened: true });
    expect(openWorkspace).toHaveBeenCalledTimes(1);
  });
});
