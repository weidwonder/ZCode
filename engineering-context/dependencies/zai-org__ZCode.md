# 依赖声明：zai-org/ZCode（fork 上游）

- 上游与当前版本：zai-org/ZCode @ v4.2.0（origin/main `82a618d4`）
- 确认时间：2026-12-11

本仓库是 zai-org/ZCode 的 fork；本机任务 API 以补丁形式挂在上游源码上。下表只列补丁调用或扩展的上游接口；升级上游时按接口名逐项核对签名与语义，接口的权威说明与陷阱见业务域卡 [local-task-api](../cards/ZCode/local-task-api.md)、[desktop-host-ipc](../cards/ZCode/desktop-host-ipc.md)。调用点用 `路径#符号` 锚点。

## 用到的部分

| 接口名 | 调用点 | 升级时核对 |
|---|---|---|
| IZCodeTaskService.createTask | `packages/desktop/src/host/localTaskApiResponder.ts#dispatch`（create op） | deferPersistenceUntilFirstPrompt 是否仍存在、session 是否仍随首条 prompt 落盘 |
| IZCodeTaskService.sendPrompt | 同上（create / send op） | 补丁加的 requestedDelivery 透传（`packages/services/src/session/zcodeTaskService.ts#IZCodeTaskService`、`packages/services/src/zcode-agent/zcodeTaskServiceAdapter.ts#sendPromptToAgent`）是否仍到达 v4 sendText；返回值形态（v4.2.0 为 `CommandAck \| void`，本 API 不读） |
| IZCodeTaskService.renameTask | 同上（create op） | 仍须在首条 sendPrompt 之后 |
| IZCodeTaskService.getTaskMeta | 同上（send / stop / events / setModel op 的归属校验）；`localTaskApiResponder.ts#reclaimWorkspace`（在看判定：viewedTaskIds 是否属于本 workspace） | 按 workspace 查不到仍返回 null |
| IZCodeTaskService.listActiveTaskIds | 同上（get / list / steer 判定）；`localTaskApiResponder.ts#countUnfinishedTasks`（回收判定） | 「活跃」的口径（v4.2.0 为 sessions-index phase 非终态） |
| IZCodeTaskService.stopGeneration / getTaskSnapshot / setModel / listTasks | `localTaskApiResponder.ts#dispatch` | 快照 runtime.pendingPermissions / pendingElicitations 字段仍在 |
| IZCodeTaskService.onDynamicTaskEvent / onDynamicTaskTerminalOutcome | `localTaskApiResponder.ts#ensureSubscriptions` | ZCodeStreamEvent 联合里被投影的事件类型 |
| IZCodeTaskService.releaseWorkspacePreparation | `localTaskApiResponder.ts#reclaimWorkspace` | 释放语义（是否停进程、共享进程上的行为），见 local-task-api 卡陷阱项 |
| IModelSelectionService.getView | `localTaskApiResponder.ts#resolveModelSelectionForOp`、`#dispatch`（listModels op） | View 字段（providers / preferredSelection / selectionIssue / effectiveSelection） |
| ZCodeTaskMode（类型） | `packages/shared/src/validation.ts#localTaskApiTaskModes`（双向互检） | 上游增删 mode 时这里编译失败，同步枚举 |
| HostMessageTypes / HostResponseTypes、hostIncomingMessageSchema / hostResponseMessageSchema | `packages/shared/src/channels.ts#HostMessageTypes`、`#HostResponseTypes`；`packages/shared/src/validation.ts#hostIncomingMessageSchema`、`#hostResponseMessageSchema` | 补丁条目追加在枚举与联合末尾，上游在末尾追加时必冲突，两边都保留 |
| Host 消息分发 parentPort.on("message") | `packages/desktop/src/host/index.ts`（LocalTaskApiRequest 分支） | 分支须在 `const port = e.ports[0]` 之前 |
| Host 响应解析与 Host 退出 | `packages/desktop/src/main/desktopHostProcess.ts#spawnHostProcess` | LocalTaskApiResponse 回流与 exit 时结清在飞请求 |
| TaskRealtimeBus hosts 注册表 | `packages/desktop/src/main/taskRealtimeBus.ts#findHostProcessByWorkspaceKey`（补丁新增，读 workspaceKeys / child） | 本地 workspace 的 key 是否仍为 workspacePath |
| handleOpenWorkspacePath / isValidLocalWorkspaceDirectory | `packages/desktop/src/main/index.ts`（createLocalTaskApi 的 openWorkspace 注入） | 选项 allowWithoutReadyWindow、resolveApplicationWindow；打开后的 renderer 行为（v4.2.0 会登记为项目） |
| primaryWindowCoordinator.ensurePrimaryWindow、forceUpdateMainWindowCreationBlocked、getApplicationWindowsExcludingCuaIndicator | `packages/desktop/src/main/index.ts`（同上；getApplicationWindowsExcludingCuaIndicator 另供 createLocalTaskApi 的 viewedTaskIds 注入） | 窗口仍是 BrowserWindow（isDestroyed / isVisible / isMinimized / webContents.id，`packages/desktop/src/main/localTaskApiReclaim.ts#collectViewedTaskIds` 用） |
| PlatformChannels.SyncActiveTaskSession（renderer 上报激活任务） | `packages/desktop/src/main/index.ts` 的 `syncActiveTaskSession` 回调（转给 cuaPipFocusRouter 的同时记 windowKey → activeTaskId，供空闲回收推断在看） | 上报时机仍为激活标签或其激活任务变化（`packages/ui/src/root/useRootPlatformEffects.ts`）；payload 仍为 activeTaskId 或 null（新建任务空白页为 null）；窗口键仍为 webContents.id（`packages/desktop/src/main/desktopCuaPipIpc.ts`、`packages/desktop/src/main/cuaPipFocusRouter.ts#resolveCuaPipWindowKey`） |
| SyncWindowTabs 回调 syncTaskRealtimeWorkspaceKeys、窗口 closed 回调 | `packages/desktop/src/main/index.ts`（两处都调 `syncLocalTaskApiOpenWorkspaces` 复查自动打开标记；closed 处另删 windowKey 条目） | 标签关闭仍触发 SyncWindowTabs 全集上报并先更新 taskRealtimeBus workspaceKeys；`browser-window-created` 的 closed 回调仍缓存 webContents id |
| getAppConfigDir | `packages/desktop/src/main/localTaskApi.ts#readLocalTaskApiConfig`、`#createLocalTaskApi` | 开关文件路径跟随数据目录，createLocalTaskApi 必须在 setDataBaseDir 之后 |

## 对上游清单的偏离

| 上游清单 | 偏离 | 理由 | 同步上游时 |
|---|---|---|---|
| `scripts/engineering-test-files.json`（v4.2.0 起根 vitest 只收集它登记的文件；上游已退役 App 单测，见 docs/testing/pre-push-hook.md） | 补丁把自己的测试登记进去：`packages/desktop/test/localTaskApi.test.ts`、`localTaskApiReclaim.test.ts`、`localTaskApiResponder.test.ts`、`localTaskApiWorkspaceOpener.test.ts`、`packages/shared/test/localTaskApiProtocol.test.ts`（拍板人 weidwonder，2026-12-11） | 补丁需长期跟随上游 rebase，需要回归保护；不登记则 `pnpm vitest run <文件>` 报 No test files found | 每次同步该文件都可能冲突：两边都保留（上游的增删照收，补丁的五行留着） |
