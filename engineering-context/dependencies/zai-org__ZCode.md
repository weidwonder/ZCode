# 依赖声明：zai-org/ZCode（fork 上游）

- 上游与当前版本：zai-org/ZCode @ v4.2.0（origin/main `82a618d4`）
- 确认时间：2026-12-11

本仓库是 zai-org/ZCode 的 fork；本机任务 API 以补丁形式挂在上游源码上。下表只列补丁调用或扩展的上游接口，升级上游时按接口名逐项核对。

## 用到的部分

| 接口名 | 调用点（文件:行） | 注意事项 |
|---|---|---|
| IZCodeTaskService.createTask | packages/desktop/src/host/localTaskApiResponder.ts:362 | 带 deferPersistenceUntilFirstPrompt:true，session 随首条 prompt 落盘 |
| IZCodeTaskService.sendPrompt | packages/desktop/src/host/localTaskApiResponder.ts:383、:443 | 补丁给它加了 requestedDelivery（packages/services/src/session/zcodeTaskService.ts:312-313，透传 packages/services/src/zcode-agent/zcodeTaskServiceAdapter.ts:477、:2115）；v4.2.0 起返回 CommandAck \| void，本 API 不读返回值（每次新 commandId，不会遇到 duplicate） |
| IZCodeTaskService.renameTask | packages/desktop/src/host/localTaskApiResponder.ts:404 | 必须在首条 sendPrompt 之后 |
| IZCodeTaskService.getTaskMeta | packages/desktop/src/host/localTaskApiResponder.ts:427、:481、:513、:588 | 返回 null 即任务不属于该 workspace（404） |
| IZCodeTaskService.listActiveTaskIds | packages/desktop/src/host/localTaskApiResponder.ts:156、:342、:433、:601 | running 判定与回收前的活跃检查只能用它 |
| IZCodeTaskService.stopGeneration | packages/desktop/src/host/localTaskApiResponder.ts:483 | 无 |
| IZCodeTaskService.getTaskSnapshot | packages/desktop/src/host/localTaskApiResponder.ts:488 | 无 |
| IZCodeTaskService.setModel | packages/desktop/src/host/localTaskApiResponder.ts:595 | 无 |
| IZCodeTaskService.listTasks | packages/desktop/src/host/localTaskApiResponder.ts:600 | 无 |
| IZCodeTaskService.onDynamicTaskEvent / onDynamicTaskTerminalOutcome | packages/desktop/src/host/localTaskApiResponder.ts:257、:295 | 事件类型判别依赖 ZCodeStreamEvent 联合 |
| IZCodeTaskService.releaseWorkspacePreparation | packages/desktop/src/host/localTaskApiResponder.ts:168 | v4.2.0 起带 releasePreparation:true 调 disposeWorkspace：共享本地任务进程上只关闭该 workspace 的会话，不停进程 |
| IModelSelectionService.getView | packages/desktop/src/host/localTaskApiResponder.ts:84、:556 | 模型候选与预检的唯一来源 |
| ZCodeTaskMode（类型） | packages/shared/src/validation.ts（localTaskApiTaskModes 双向互检） | 上游增删 mode 时这里编译失败，同步枚举 |
| HostMessageTypes / HostResponseTypes、hostIncomingMessageSchema / hostResponseMessageSchema | packages/shared/src/channels.ts（LocalTaskApiRequest / LocalTaskApiResponse）、packages/shared/src/validation.ts:1356、:2018 | 补丁条目追加在上游枚举与联合末尾，上游在末尾追加时必冲突，两边都保留 |
| Host 消息分发 parentPort.on("message") | packages/desktop/src/host/index.ts:3340-3343 | 补丁分支放在 `const port = e.ports[0]` 之前 |
| Host 响应解析与 Host 退出 | packages/desktop/src/main/desktopHostProcess.ts:440-443、:796 | 退出时结清在飞请求 |
| TaskRealtimeBus hosts 注册表 | packages/desktop/src/main/taskRealtimeBus.ts:210（补丁新增 findHostProcessByWorkspaceKey，读 registered.workspaceKeys / child） | 本地 workspace 的 key 即 workspacePath |
| handleOpenWorkspacePath / isValidLocalWorkspaceDirectory | packages/desktop/src/main/index.ts:2731、:2737 | 选项 allowWithoutReadyWindow、resolveApplicationWindow；v4.2.0 桌面端打开目录会 saveProject 登记为项目（packages/ui/src/root/useRootWorkspaceActions.ts:620-626） |
| primaryWindowCoordinator.ensurePrimaryWindow、forceUpdateMainWindowCreationBlocked、getApplicationWindowsExcludingCuaIndicator | packages/desktop/src/main/index.ts:2730-2733 | 无 |
| getAppConfigDir | packages/desktop/src/main/localTaskApi.ts:57、:292 | 开关文件路径跟随数据目录，createLocalTaskApi 必须在 setDataBaseDir 之后 |
