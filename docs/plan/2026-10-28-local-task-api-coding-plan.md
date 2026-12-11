---
lifecycle: active
superseded_by: ''
archived: ''
last_confirmed: '2026-12-11'
authority_refs:
  - 'Host responder 各 op 的实现分批（行为见 spec §4）'
  - 'createLocalTaskApi(deps) 与 dispatcher 注入形状'
---

# 本机任务 API（契约 v2）Coding Plan

**Goal:** Main 起 loopback 任务 API，按 workspace 路由到拥有 Host，Host 调 IZCodeTaskService 完成建任务/发消息/停止/查询/事件长轮询。
**Architecture:** shared 消息对（op 联合）→ Host responder（业务 + 事件 ring buffer）→ Main HTTP（鉴权/校验/路由/归属表/dispatcher）→ 接线三处小改。
**消息形状:** LocalTaskApiRequest/Response 以 spec §2 为准，本 plan 不另述。
**Worktree:** /Users/weidwonder/projects/ZCode/.worktrees/local-bot-webhook ｜ **Branch:** feat/local-bot-webhook ｜ 合并：派发者负责。

**模型分工（用户要求）**：代码与测试由 model:"haiku" 的内部子代理编写；本会话负责拆分、任务书、审读、修偏、验证与提交。haiku 同一处两次返工不过的部分由本会话接手（总结中写明分工）。

**分工实际执行记录（2026-10-28）**：Task 1（shared 消息对 + Host responder + 16 用例）与 Task 2（Main HTTP + 接线 + 17 用例）各由一个 haiku 子代理一次过（typecheck 0 错、测试全绿，歧义决定合理，主会话复核确认）；本会话审读后仅修 7 处 lint unsafe-optional-chaining 警告（1742b785）。上游文档与全部 dw 产物由本会话编写。

---

### Task 1（haiku）：shared 消息对 + Host responder + 测试

**满足:** FR-012 及 FR-005~FR-010 的 Host 侧 ｜ **依赖:** 无

**Files:**
- Modify: `packages/shared/src/channels.ts`、`packages/shared/src/validation.ts`
- Create: `packages/desktop/src/host/localTaskApiResponder.ts`
- Modify: `packages/desktop/src/host/index.ts`（3 处小改：import、responder 实例、消息 case）
- Create: `packages/desktop/test/localTaskApiResponder.test.ts`

**Interfaces（任务书全文给出，haiku 照抄）:**
- `HostMessageTypes.LocalTaskApiRequest = "local-task-api-request"`；`HostResponseTypes.LocalTaskApiResponse = "local-task-api-response"`。
- zod schema `localTaskApiRequestOpSchema`（discriminated by kind）与两个消息 schema（spec §2 形状）+ TS 类型导出 `HostLocalTaskApiRequestMessage` / `HostLocalTaskApiResponseMessage`。
- `createLocalTaskApiResponder(deps: { getServices, post, now?, randomUUID? })` → `{ handleRequest(msg) }`。
- 业务面类型 `LocalTaskApiTaskService = Pick<IZCodeTaskService, "createTask"|"sendPrompt"|"stopGeneration"|"getTaskSnapshot"|"getTaskMeta"|"listTasks"|"listActiveTaskIds"|"renameTask"|"setModel"|"onDynamicTaskEvent"|"onDynamicTaskTerminalOutcome">`（11 项，与 `localTaskApiResponder.ts` 的实际 Pick 面逐项一致；签名变化编译红）。

**要点:** 六 op 按 spec §4 实现；事件 ring buffer（每 task 500 条 + waiter 长轮询（唤醒按各 waiter 的 after 过滤）+ resync）；订阅生命周期（create/send 受理时建立，任务终态后 10 分钟整体释放订阅与缓冲（懒重建，接着释放时的最后 seq 编号，漏事件的 after>0 回 resync）；其余随 Host 进程退出回收——responder 不单独接入 disposeHostResources 链，属有意取舍）；无 services → status 503 body {error:"unavailable_host"}；异常 catch → ok:false（出站固定文案，原文进日志）。

### Task 1b（评审轮追加，haiku + 主会话）：taskId 重锚定与评审修复

**满足:** FR-015、FR-016 及评审 r2-27/28/29 各项 ｜ **依赖:** Task 1/2

- Main：`:taskId` 端点可选 workspacePath 重锚定（bc566a4c）；clientRequestId 10 分钟去重；mode 枚举白名单；开关文件权限 warn；Host 退出结清在飞请求；拒绝日志与计数输出口；create 登记条件放宽到 2xx 带 taskId。
- Host：send/stop/events 前置 getTaskMeta 归属校验；create 部分失败 201+warning；summary 用真实字段；get 单读快照；终态修剪；op 异常固定文案。
- 测试：Main 21→28、Host 18→24（详见 spec AC-008/009；52/52 实测全绿）。

**验证:** `pnpm test:engineering packages/desktop/test/localTaskApiResponder.test.ts` + `pnpm typecheck`。

### Task 2（haiku）：Main HTTP + 接线 + 测试

**满足:** FR-001~FR-004, FR-011, FR-013 ｜ **依赖:** Task 1 消息常量

**Files:**
- Create: `packages/desktop/src/main/localTaskApi.ts`（不 import electron）
- Modify: `packages/desktop/src/main/index.ts`（import + 归属表 + 路由函数 + whenReady 创建 + prepareAppQuit 关闭，≤20 行）
- Modify: `packages/desktop/src/main/desktopHostProcess.ts`（应答回流 case 3 行）
- Create: `packages/desktop/test/localTaskApi.test.ts`

**Interfaces:** `createLocalTaskApi(deps: {readConfig?, dispatch, resolveHost, registerTask?, zcodeVersion, logger}) → Promise<Server|null>`；`createLocalTaskApiDispatcher(deps: {getHost, timeoutMs?})`（v1 同型）；`readLocalTaskApiConfig(configDir?)`。

**要点:** 校验顺序 Host头→Bearer(sha256+timingSafeEqual)→Content-Type→大小；开关 token≥32；路由：URL → taskId 查归属表（send/stop/get/events）→ workspacePath → resolveHost → dispatch；无 Host → 409（create/list）或 503（有归属但 Host 全没了→409，见 spec 决策表）；日志含拒绝计数。

**验证:** `pnpm test:engineering packages/desktop/test/localTaskApi.test.ts` + typecheck。

### Task 3（haiku）：上游文档

**满足:** FR-014（docs 部分） ｜ **依赖:** Task 2 行为定型

`docs/local-task-api.md`（英文）：开关文件、鉴权、端点清单、事件类型、错误码、限制（409/404 语义、重启归属、buffer 500 条）。

### Task 4（本会话）：dw 产物与验证

卡片（desktop-host-ipc 刷新 + 新 local-task-api 域卡 + registry）、CHANGELOG 重写、architecture-policy 例外改新文件名、`ctx lint-cards`、typecheck/lint/单测/architecture:check 全量真跑、spec AC 回填。

### Task 5（模型选择轮，三批 haiku + 主会话）：create 选模型 / GET /api/models / POST /:id/model

**满足:** FR-017、FR-018、FR-019 ｜ **依赖:** Task 1/2 既有管线

- 批 A（haiku）：shared `localTaskApiRequestOpSchema` 增 `modelSelection?`/`setModel`/`listModels` 三 op；幂等模块加 model 命名空间（key 前缀 `model\0`）；Main 侧 `localTaskApiHttpUtil.ts`（纯工具拆出）与 `localTaskApiModelRoutes.ts`（两条模型路由）拆分守 800 行。
- 批 B（haiku）：Host responder——create 透传 modelSelection、listModels 经 `IModelSelectionService.getView()` 投影、setModel 前置归属校验。
- 批 C（haiku）：测试 +15（Main 9 + responder 6，66→81）。
- 主会话：GUI 同源投影链调查（modelSelectionGroups/modelThoughtOption/automationModelSelection 三先例 cite）、文档与卡片、审读、亲跑验证、提交（04b977b1 / 1f04bddf）。

**验证:** 同 Task 4 全量五件套（81/81、lint 0 errors、architecture 0 违规、lint-cards 0 违规）。

### Task 6（workspace 自动打开 + 真机加固轮，两批 haiku + 主会话）：FR-020 与模型预检

**满足:** FR-020 及 r8/r9 评审各项 ｜ **依赖:** Task 2 dispatcher

- 批 1（haiku）：`localTaskApiWorkspaceOpener.ts`（open→有界等待 30s/250ms、同 workspace in-flight 去重、invalid/blocked/timeout 错误码）+ main/index.ts 注入（handleOpenWorkspacePath 同链路）+ 测试 +7。
- 批 2（haiku）：跨 workspace 单槽覆盖修复——等待期每 2s 重发 openWorkspace（幂等：renderer handleSelectProject 已开只激活）+ open 失败日志去路径改 request= 关联 + 跨 workspace 并发用例 + account-connection-unavailable 用例。
- r8（两批 haiku）：shared steerQueued schema 补 inputPresentation（fix 单列提交；v4.2.0 起由上游定义取代，本仓库枚举已删）；responder 模型选择预检（getView({selection})、补 defaultThoughtLevel 最高档、400 invalid_model_selection）+ 用例 +9。
- 主会话：打开链路调查（handleOpenWorkspacePath/completeNewModelSelection cite）、文档与卡片、审读、亲验、提交（6ccaccbb/dbacbbd8/2aee92d8/8cc0de0f/904f6866 及 r9 轮）。

**验证:** 同 Task 4 全量五件套（r9 轮：Main 52 + Host 47 共 99 例 + shared 85 例、lint 0 errors、architecture 0 违规、lint-cards 0 违规）。

### Task 7（上游 v4.2.0 同步后的评审修复，第一阶段，本会话）

**满足:** FR-021 中与回收范围无关的部分（缓冲释放、日志、未结束任务判定）及评审门 B 组 ｜ **依赖:** 合并上游 v4.2.0

- responder：回收成功后释放该 workspace 全部任务的事件缓冲与流订阅（缓冲记 workspacePath，与终态修剪共用释放函数，只删自己）；events 水位超过当前缓冲 → `{resync:true}`；已缓冲任务快照里等权限/等输入算未结束；回收日志用路径 sha256 前 8 位、错误文本里的路径替换掉、排期不打日志。
- 测试：先红后绿的三条（缓冲释放与订阅 +1、日志不含路径、等权限挡回收）；失败日志断言改为失败分支原文（删分支即红）。
- 测试登记：四个补丁测试文件在 `scripts/engineering-test-files.json`（偏离与理由见依赖声明）。

**验证:** `pnpm typecheck`；`pnpm lint`；`pnpm test:engineering packages/desktop/test/localTaskApi.test.ts packages/desktop/test/localTaskApiResponder.test.ts packages/desktop/test/localTaskApiWorkspaceOpener.test.ts packages/shared/test/localTaskApiProtocol.test.ts`。

### Task 8（FR-021 回收范围，第二阶段）

**满足:** FR-021、AC-013 ｜ **依赖:** spec 过稿（weidwonder 2026-12-11 通过，选简化推断、接受 resync 边界）、Task 7

**Files:**
- Create: `packages/desktop/src/main/localTaskApiReclaim.ts`：Main 持有自动打开标记（记下标记时的 Host）与 5 分钟计时器；到点判定（Host 已不在或已换 → 清标记；否则发 `reclaim` op，busy 或派发失败顺延、released 停）；标签关闭复查入口；`collectViewedTaskIds`（可见且未最小化窗口的激活任务）。
- Modify: `packages/desktop/src/main/localTaskApi.ts`：dispatcher 创建 reclaimer，自动打开时置标记、派发与应答时重置计时，reclaim op 走同一 postToHost；请求消息不再带 autoOpened；导出 `syncLocalTaskApiOpenWorkspaces`；createLocalTaskApi 注入 `viewedTaskIds`。
- Modify: `packages/desktop/src/main/index.ts`：`syncActiveTaskSession` 回调顺带记 `windowKey → activeTaskId`；注入 `viewedTaskIds`；在 `syncTaskRealtimeWorkspaceKeys` 回调与窗口 closed 处调用 `syncLocalTaskApiOpenWorkspaces`（窗口 closed 同时删激活任务条目）。不改 channels / platform / preload / renderer / web / client / ui。
- Modify: `packages/shared/src/validation.ts`：op 联合加 Main 内部 `reclaim`（带 viewedTaskIds）；删除请求消息的 `autoOpened` 字段。
- Modify: `packages/desktop/src/host/localTaskApiResponder.ts`：删除 Host 侧标记与计时器，实现 `reclaim` op（查看中、未结束任务、请求活动三项判定 → 回收闸 → 释放 agent 与缓冲，回 released/busy）。
- Modify: `architecture-policy.yaml`（新文件登记）、`scripts/engineering-test-files.json`（新测试登记）、`docs/local-task-api.md`、卡片、依赖声明、CHANGELOG。
- Tests: `packages/desktop/test/localTaskApiReclaim.test.ts`（新建：Main 计时、viewedTaskIds、标签关闭复查与到点兜底、反复回收、busy 与派发失败顺延、日志；collectViewedTaskIds 的可见/最小化/空白页）、`localTaskApiResponder.test.ts`（reclaim op 各分支）、`localTaskApi.test.ts`（请求消息只有 type/requestId/op）、`packages/shared/test/localTaskApiProtocol.test.ts`（reclaim op schema、autoOpened 被 strict 拒绝）。

- 复审修复（2026-12-11）：缓冲释放后重建接着释放时的最后 seq 编号（终态修剪与空闲回收共用，旧水位落在新缓冲起点之前回 resync），没有高水位的新缓冲从 max(当前毫秒时间, 本进程已发出的最大 seq + 1) 起编（weidwonder 2026-12-11 拍板）；回收闸覆盖「release + 释放缓冲」整段；requestActivity 归零即删；Main 与 Host 的 workspaceLogId 各留一份、测试钉住一致（Host 的 rootDir 只含 src/host）；dispatch 的 op 收窄为 shared 的 `LocalTaskApiHttpOp`。

**验证:** `pnpm typecheck`；`pnpm lint`；`pnpm architecture:check --changed`；`pnpm test:engineering` 五个补丁测试文件；`oxfmt --check`；AC-013 十项逐条对应用例。

---

## Risks
| Risk | Impact | Mitigation |
|---|---|---|
| haiku 类型漂移/编译错 | M | 任务书全文给类型；typecheck 先行；两次返工本会话接手 |
| sendPrompt traceId 语义误用 | M | create 首条用 createResult.traceId（先例 host/index.ts:777）；续聊新 randomUUID |
| 事件订阅泄漏 | M | 终态 10 分钟整体释放订阅与缓冲（懒重建）；其余随 Host 进程退出回收 |
| taskRealtimeBus hosts 注册表访问方式不确定 | M | Task 2 前本会话先核实 bus 实例暴露形态（main/index.ts） |

## 替换清单核销
（v1 已整体回退，无遗留替换物。）

## 完成与自动合并
评审门/合并门由派发者负责。
