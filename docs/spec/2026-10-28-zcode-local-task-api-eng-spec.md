---
lifecycle: active
superseded_by: ''
archived: ''
last_confirmed: '2026-12-11'
authority_refs:
  - '本机任务 API 端点契约（health/auth/tasks/messages/stop/get/events/list/models/tasks-:id-model，见 docs/local-task-api.md）'
  - '开关文件 local-task-api.json 的读取与鉴权语义（enabled/port/token）'
  - 'main↔host 消息对 LocalTaskApiRequest / LocalTaskApiResponse 的 payload 契约'
  - '五态投影与事件类型投影（IZCodeTaskService → HTTP 字段）'
---

# ZCode_技术 Spec — 桌面版本机任务 API（契约 v2）

> 单仓库详细技术规范。dw 专属产物（随 `chore(local-dw):` 提交）；上游文档另见 `docs/local-task-api.md`。
> 取代 2026-10-27 的 webhook bot 入站方案（v1，已全部回退）；变更原因见 `docs/decisions/2026-10-28-webhook-bot-ingress-to-local-task-api.md`。

## 0. 阅读导引（MUST，前置）

- **一句话目的**：外部本机程序通过 loopback HTTP 以「普通桌面对话」的方式驱动 ZCode 任务——多对话并行、运行中可补充消息、GUI 实时可见且可接管。
- **端到端场景**：
  1. 桥接 setup 写 `<appConfigDir>/local-task-api.json`（0600）→ 用户启动 ZCode → Main 读开关文件起 `127.0.0.1:47821` 监听 → 桥接 `GET /health` 得 `{api:"zcode-local-task-api",version:2}`。
  2. 桥接 `POST /api/tasks`（Bearer token，workspace 已在某窗口打开）→ Main 按 workspace 路由到拥有它的窗口 Host → Host 调 `IZCodeTaskService.createTask`（与闲时派发同模式）+ 订阅事件 + `sendPrompt` 首条 → `201 {taskId}`；GUI 任务列表立即可见。
  3. 桥接 `POST /api/tasks/:id/events?after=0&waitMs=25000` 长轮询取粗粒度事件；任务运行中再 `POST /api/tasks/:id/messages`（queue/steer）补充输入；`POST /api/tasks/:id/stop` 停止。
  4. 异常：workspace 未在任何窗口打开 → 自动打开后派发（FR-020；路径无效 400、进程级拦截/超时 409）；token 错 → 401；Host 头非法 → 403；无存活 Host → 503；taskId 不在 Main 归属表 → 404。
- **核心流程图**：
  ```mermaid
  flowchart TD
    A[Main whenReady] --> B[读 local-task-api.json]
    B -->|缺失/损坏/enabled!=true/token<32B| X[不监听]
    B -->|ok| C[listen 127.0.0.1:port]
    C --> D{请求}
    D -->|GET /health| E[200 直接回]
    D -->|其它| F[Host 头校验→Bearer 鉴权→JSON Content-Type→16MiB]
    F -->|违规| G[403/401/415/413]
    F -->|通过| H{op}
    H -->|create/list| I[按 workspacePath 路由到拥有 Host]
    H -->|send/stop/get/events| J[查 Main taskId→workspace 表 → 路由]
    I -->|无拥有 Host| K[自动打开→等待注册<br/>失败: 400 invalid / 409 blocked·timeout]
    J -->|表 miss| L[404]
    I -->|有| M[requestId postMessage → Host responder → IZCodeTaskService]
    J -->|有| M
    M --> N[status+body 透传]
  ```
- **决策表**：

| 输入 / 状态 | 条件 | 走向 | 结果 |
|---|---|---|---|
| 开关文件 | 缺失 / 损坏(warn) / enabled≠true / token 长度<32 | 不监听 | 无监听 |
| `GET /health` | 任何（无鉴权） | 直接回 | 200 `{ok,api,version,zcodeVersion}` |
| 任意 API 请求 | Host 头 ∉ {127.0.0.1:port, localhost:port} | 403（读 body 前） | — |
| 任意 API 请求 | Authorization ≠ `Bearer <token>`（常量时间比较） | 401 | — |
| POST | Content-Type 不含 `application/json` | 415 | — |
| POST | body > 16 MiB | 413（回包后断连） | — |
| create / list | workspacePath 无拥有 Host | 自动打开后派发（FR-020）；未注入 openWorkspace 的部署 409 `{"error":"workspace_not_open"}` | — |
| send/stop/get/events | taskId 不在 Main 归属表 | 404 `{"error":"task_not_found"}` | — |
| send/stop/get/events | 归属 workspace 已无拥有 Host | 同上自动打开（含 models/:id/model，全部 op 经 dispatch） | — |
| 任意转发 | 无存活 Host / Host 应答失败 / 超时 | 503 `{"error":"unavailable_host"}` | — |
| events | after 滑出 Host buffer | 200 `{"resync":true}` | 客户端改查 GET |
| 路径/方法 | 其它 | 404 / 405 | — |

## 1. 范围

- 本仓库做什么：
  - shared：新消息对 `LocalTaskApiRequest`（main→host，op 联合）与 `LocalTaskApiResponse`（host→main，requestId 关联）+ zod schema。
  - desktop Main（新文件 `packages/desktop/src/main/localTaskApi.ts`）：开关文件、HTTP 监听、鉴权、传输层校验、路由（按 workspace 找拥有 Host）、requestId 转发、taskId→workspace 归属表。
  - desktop Host（新文件 `packages/desktop/src/host/localTaskApiResponder.ts`）：六个 op 的处理（调本 Host 的 `IZCodeTaskService`）、事件 ring buffer 与长轮询。
  - 接线：`main/index.ts`（创建 server + 注入路由函数）、`host/index.ts`（1 case + 1 实例 + 1 import）、`desktopHostProcess.ts`（应答回流 + Host 退出结清）、`taskRealtimeBus.ts`（新增 `findHostProcessByWorkspaceKey` 公开方法）。taskId→workspacePath 归属表在 `localTaskApi.ts` 模块内。
  - docs：`docs/local-task-api.md`（英文上游文档）。
- **不做什么**：
  - 不做权限批复 API（`permission.requested` 事件只给摘要，去 GUI 处理）。
  - 不主动管理非本 API 创建的任务：归属表由 create 与重锚定 2xx 回填写入；ZCode 重启后不带 workspacePath 的旧 taskId 404（带则按 FR-015 重锚定恢复接续）。
  - 不改 GUI、不改 bots、不改 Web 服务、不做远端 workspace（workspaceIdentity 非空 → 按 409 处理，本地 workspace 专用）。
  - 不做 TLS；不做 token 轮换；不做事件持久化（Host 内存 ring buffer）。
- **既有系统清单**（穷举不判断；全部已在本分支卡片登记）：

> 本表及本文其余 `文件:行号` 是 2026-10-28 编写时的口径（上游基线 3c5b2276，ZCode v3.x），只作当时的证据；现行位置以 `engineering-context/cards/ZCode/` 卡片与 `engineering-context/dependencies/zai-org__ZCode.md` 里的 `路径#符号` 锚点为准。

| 既有模块 / 机制 | 出处 | 本次怎么碰到 | 卡片 |
|---|---|---|---|
| `IZCodeTaskService`（createTask/sendPrompt/enqueueTaskCommand/promoteTaskCommand/stopGeneration/getTaskSnapshot/getTaskMeta/listTasks/listActiveTaskIds/renameTask/onDynamicTaskEvent/onDynamicTaskTerminalOutcome；FR-021 起另用 releaseWorkspacePreparation） | `packages/services/src/session/zcodeTaskService.ts:185-780`；releaseWorkspacePreparation 见 `packages/services/src/session/zcodeTaskService.ts#IZCodeTaskService`、实现 `packages/services/src/zcode-agent/zcodeTaskServiceAdapter.ts#releaseWorkspacePreparation` | Host responder 业务面（r5 起不含 enqueue/promote） | `cards/ZCode/desktop-host-ipc.md`（本次扩为 host 任务面）+ 新域卡 |
| 无界面派发先例（createTask+sendPrompt 参数模式） | `packages/desktop/src/host/index.ts:742-755, 777-804` | 照抄参数形态（deferPersistenceUntilFirstPrompt、clientMode desktop-continuous） | 同上 |
| running 判定（listActiveTaskIds） | `zcodeTaskService.ts:448-456`；使用先例 `host/index.ts:700-705` | get 五态（send op r5 起不再分流，steer 空闲判定除外） | 同上 |
| waiting 判定（runtime 快照字段） | `packages/shared/src/zcode-task-types-core.ts`（ZCodeSessionRuntimeSnapshot 的 pendingPermissions/pendingElicitations，约 1013-1047 行） | get 五态 | 同上 |
| 流事件类型判别（task_run_started/task_complete/task_error/permission_request…） | `zcode-task-types-core.ts:456-988` | 事件投影 | 同上 |
| main→host requestId postMessage 模式 | `resourceManagerHostSampling.ts`（先例）；v1 已实现过同型 dispatcher（本分支 75f60bd3 回退前） | dispatcher 重建 | 同上 |
| workspace→Host 路由（taskRealtimeBus hosts 注册表：hostId→{windowId, child, workspaceKeys}） | `taskRealtimeBus.ts:39-47, 146-183`；workspaceKey 语义 `task-realtime-core.ts:84-89` | Main 路由函数的数据源 | 同上 |
| windowWorkspaceMap（renderer SyncWindowTabs 上报，win.id→本地 workspace 集合） | `main/index.ts:658`；写入 `desktopMainIpcPlatform.ts:276-285` | 路由的间接上游（bus 的 workspaceKeys 源） | 同上 |
| prepareAppQuit / whenReady 接线点 | `main/index.ts`（v1 已用同点，已回退） | server 生命周期 | 同上 |
| architecture unmanaged-new-file 例外机制 | `architecture-policy.yaml:749`（exceptions） | 两个新 src 文件登记 | — |
| `IModelSelectionService.getView()`（模型候选单一来源） | `packages/services/src/model-provider/providerFacadeServices.ts:95-98`；View 类型 `packages/provider/src/facades.ts:184-204` | /api/models 投影（FR-018） | 新增（本轮） |
| GUI 新建对话模型菜单分组与思考档位投影 | `packages/ui/src/lib/modelSelectionGroups.ts:33-78`；`packages/ui/src/lib/modelThoughtOption.ts:5-34`（optionSpecs.reasoningLevel.values） | /api/models 与 GUI 同源的证据链 | 新增（本轮） |
| 主进程打开工作区共用函数 handleOpenWorkspacePath | `packages/desktop/src/main/desktopOAuthDeepLink.ts:188-239`（含 isValidLocalWorkspaceDirectory :120-129、pending 缓存投递 :462-491）；deep link 入口 `main/index.ts:1996-2020`；--open-workspace/second-instance `packages/desktop/src/main/desktopSecondInstanceDeepLink.ts:69`；renderer 加标签 `packages/ui/src/root/useRootPlatformEffects.ts:203-215` | workspace 自动打开（FR-020）注入实现 | 新增（r7 轮） |
| `PlatformChannels.SyncActiveTaskSession` 与 Main 的 `syncActiveTaskSession` 回调 | IPC 注册 `packages/desktop/src/main/desktopCuaPipIpc.ts`；回调在 `packages/desktop/src/main/index.ts`（`desktopMainIpcPlatform` 选项）；renderer 上报 `packages/ui/src/root/useRootPlatformEffects.ts` | 空闲回收「在看」推断：回调顺带记 windowKey → activeTaskId（FR-021） | `cards/ZCode/local-task-api.md` |
| 窗口键约定（webContents.id） | `packages/desktop/src/main/cuaPipFocusRouter.ts#resolveCuaPipWindowKey` | 激活任务表的键；`collectViewedTaskIds` 按 `webContents.id` 取 | 同上 |
| 窗口关闭回调 | `packages/desktop/src/main/index.ts` 的 `app.on("browser-window-created")` → `win.on("closed")` | 删激活任务条目、复查自动打开标记 | 同上 |
| SyncWindowTabs 回调 `syncTaskRealtimeWorkspaceKeys` | 写入 `packages/desktop/src/main/desktopMainIpcPlatform.ts`；回调在 `packages/desktop/src/main/index.ts` | 标签变化后复查自动打开标记 | 同上 |
| `getApplicationWindowsExcludingCuaIndicator` | `packages/desktop/src/main/index.ts#getApplicationWindowsExcludingCuaIndicator` | 取应用窗口判可见与最小化（viewedTaskIds 注入） | 同上 |
| `setModel`（任务换模型）与 GUI 运行中语义 | `packages/services/src/session/zcodeTaskService.ts:599-604`；adapter `zcodeTaskServiceAdapter.ts:2859-2873`；GUI 仅 Highspeed 锁（`SessionPane.tsx:4408-4415` toast「加速期间模型已锁定」） | POST /:id/model（FR-019） | 新增（本轮） |

### 1.1 功能需求（MUST 编号）

| 编号 | 需求 |
|---|---|
| FR-001 | 开关文件 `<getAppConfigDir()>/local-task-api.json`：`{"enabled":true,"port":<1-65535>,"token":"<≥32 字符>"}`；缺失/损坏（warn）/enabled≠true/token<32 → 不监听；启动读一次；ZCode 只读。 |
| FR-002 | 监听只绑 `127.0.0.1:<port>`，全应用唯一（Main）；端口占用 warn 不崩；prepareAppQuit 关闭。 |
| FR-003 | `GET /health` → 200 `{"ok":true,"api":"zcode-local-task-api","version":2,"zcodeVersion":"<app version>"}`，无鉴权。 |
| FR-004 | 除 /health 外：Host 头白名单（403，读 body 前）→ Bearer token 常量时间比较（401）→ POST Content-Type 必须含 application/json（415）→ body ≤16 MiB（413）；无 CORS 头；其它方法 405、路径 404。 |
| FR-005 | `POST /api/tasks` `{workspacePath, prompt, mode?, title?, clientRequestId?}` → 201 `{taskId}`：Host 侧 createTask（deferPersistenceUntilFirstPrompt）→ 订阅事件（失败不致命）→ sendPrompt 首条（失败仍 201 带 `warning:"first_prompt_failed"` 并跳过 rename）→ title 非空且首条成功则此刻 renameTask；workspace 无拥有 Host → 409 `workspace_not_open`。`mode` 双层枚举白名单（Main body 校验 + shared schema，对齐 `ZCodeTaskMode` 全集，非法 400）。 |
| FR-006 | `POST /api/tasks/:id/messages` `{text, delivery?:auto\|queue\|steer, clientRequestId?, workspacePath?}` → 202 `{delivery:"sent"\|"queued"\|"steered", commandId}`（空闲任务收到 steer 时按实际去向应答 `sent`；clientRequestId 与 create 同语义：key=task+id、10 分钟去重、in-flight 共享应答、命中回首次应答、失败不缓存）：全部走 `sendPrompt`（底层 v4 sendText）——auto 不带 requestedDelivery（CLI 按会话 followupMode 裁决，= GUI 运行中默认发送）；queue 带 `"queue"`；steer 带 `"guide"`（CLI 即时引导注入，结果经事件流回报 `input.steered`/`steer.injected`/`steer.fellBack`）；taskId 未知 → 404。 |
| FR-007 | `POST /api/tasks/:id/stop` → 202（stopGeneration）；未知 → 404。 |
| FR-008 | `GET /api/tasks/:id` → `{taskId, workspacePath, title, status, turnCount, lastAssistantText, updatedAt}`；五态映射见 §4；快照不存在 → 404。 |
| FR-009 | `GET /api/tasks/:id/events?after=<seq>&waitMs=<0..30000>` → `{events:[{seq,type,at,…}], nextSeq}`；长轮询至 waitMs；无历史可回放 → `{resync:true}`；事件 9 类见 §2。 |
| FR-010 | `GET /api/tasks?workspacePath=...` → `{tasks:[{taskId,title,status,updatedAt}]}`（listTasks 精简投影）。 |
| FR-011 | 多窗口路由：按 workspaceKey（= 本地 workspacePath）经 taskRealtimeBus hosts 注册表找拥有 Host；找不到 → 409；Main 维护 taskId→workspacePath 归属表（仅本 API 创建的任务）。 |
| FR-012 | Host responder 用真实 `IZCodeTaskService` 类型（`Pick` 面）；上游签名变化编译失败。 |
| FR-013 | 日志：生命周期 info + 拒绝原因计数（401/403/415/413/409/503 各计数）；请求体/prompt/token 不落日志。 |
| FR-014 | 上游文档 `docs/local-task-api.md`（英文）+ dw 产物同步（卡片、CHANGELOG、决策记录）。 |
| FR-015 | 带 :taskId 的端点（messages/stop/get/events）接受可选 workspacePath（GET 用 query `?workspacePath=`，POST 放 body）：归属表命中照旧；未命中且带了 workspacePath → 按该工作区路由，Host 用 `getTaskMeta({taskId, workspacePath})`（`zcodeTaskService.ts:526-530`，null 即不属于/不存在 → 404）校验，应答 2xx 时 Main 回填归属表；未命中且未带 → 404。events 缓冲重启后为空是预期：after=0 返回空事件 + 当前 nextSeq，after>0 返回 `{resync:true}`，客户端用 GET task 取状态（seq 编号见 §2）。 |
| FR-016 | create 可选 `clientRequestId`（1..200 字符）：Main 维护 10 分钟去重窗口——命中已完成的记 direct 返回同 `{taskId}`；**in-flight 期间并发同 id 请求 await 同一应答**（同 taskId 或同错误，不重复派发）；失败不缓存；并发数量 ZCode 侧不限流（调用方自限，见文档 Limitations）。 |
| FR-017 | create 可选 `modelSelection`（strict schema：providerId/modelId 非空串、options 只许 reasoningLevel 非空串、多余键拒绝）：Main 先 safeParse 失败即 400（防 Host 侧 shared 拒绝导致 300s 悬挂，与 mode 同理由），合法值经 Host 预检后透传 `createTask` 的 `modelSelection`（deprecated 的 model/thoughtLevel 不用）；r8 轮起：`getView({selection})` 解析——provider/model 不存在、账号态不可用、档位不支持 → 400 `invalid_model_selection`（message=selectionIssue）；缺 reasoningLevel 且模型有档位 → 按 GUI 同源默认补最高档（`completeNewModelSelection` values.at(-1)，provider/src/model-selection-config.ts:58-73）；无 issue → 透传 effectiveSelection（account-plan providerId 归一）。 |
| FR-018 | `GET /api/models?workspacePath=`（鉴权同其它端点；workspace 未打开时与全部端点一致走自动打开 FR-020）：Host 经 `IModelSelectionService.getView()`（GUI 新建对话同源；分组先例 `ui/src/lib/modelSelectionGroups.ts:33`、思考档位 `ui/src/lib/modelThoughtOption.ts:16`、默认 automation 先例 `host/automationModelSelection.ts:23`）投影精简结构：`{providers:[{providerId, displayName, models:[{modelId, displayName, thoughtLevels: optionSpecs.reasoningLevel.values ?? [], defaultThoughtLevel?: values.at(-1)（GUI 新建对话同源默认=最高档，无档位模型不给）, isDefault}]}], preferred?}`；服务缺失 503。 |
| FR-019 | `POST /api/tasks/:id/model` body `{modelSelection（必填，同 FR-017 strict 校验 400）, workspacePath?, clientRequestId?}`：归属校验（getTaskMeta null → 404）→ `setModel({taskId, traceId: 新 uuid, modelSelection})` → 200 `{ok:true}`；运行中允许换模型（GUI 语义，见偏离 #19）；归属校验后同样经模型选择预检（同 FR-017：400 invalid_model_selection / 补默认档位 / 透传 effectiveSelection）再调 setModel；clientRequestId 幂等 key=`model\0<taskId>\0<id>` 与 send 命名空间隔离。 |
| FR-020 | workspace 未打开时自动打开（用户需求 2026-10-28）：dispatcher 解析不到 Host 且注入了 openWorkspace 时，经 Main 注入实现走与 deep link/--open-workspace/Finder 同一条 `handleOpenWorkspacePath` 链路（desktopOAuthDeepLink.ts:188-239；当前窗口加 workspace 标签，不自定义窗口策略），再有界轮询等待 Host 注册（默认 30s/250ms，deps 可注入）；路径非本地目录/网络路径 → 400 `workspace_path_invalid`；进程级拦截（强制升级）→ 409 `workspace_open_blocked`；超时 → 409 `workspace_open_timeout`；同 workspace 并发共享一次打开+等待（in-flight 去重）；等待期间每 2s（reopenEveryMs 可注入）重发一次 openWorkspace 治愈上游 pendingOpenWorkspaceRequest 单槽的跨 workspace 覆盖（重发幂等：renderer handleSelectProject 对已开目录只激活 tab，useRootWorkspaceActions.ts:540-547）；未注入 openWorkspace（单测环境）维持 409 `workspace_not_open`。只对本地路径生效：非本地路径 400 workspace_path_invalid、本地形态但仅存远端 identity 的路径 409 workspace_open_timeout。 |
| FR-021 | 自动打开 workspace 的空闲回收（拍板人 weidwonder，2026-12-11 过稿）：只针对经本 API 自动打开的 workspace（FR-020 实际调用了 openWorkspace 才等到 Host 注册）；用户手动打开、且未被本 API 自动打开的 workspace 不受影响。三个条件同时满足才回收：①距该 workspace 最近一次本 API 请求满 5 分钟；②该 workspace 没有未结束任务（运行中、等权限、等输入）；③用户没有在看它，按简化推断判定：任一可见且未最小化窗口的激活任务（Main 经 `SyncActiveTaskSession` 得到）属于该 workspace 即算在看；激活标签停在该 workspace 的新建任务空白页（没有激活任务）时认不出、照常回收（拍板接受的代价）。①满足而②或③不满足时顺延 5 分钟再判。回收 = 经 `IZCodeTaskService.releaseWorkspacePreparation` 停掉该 workspace 的 agent 进程，并释放本 API 对该 workspace 全部任务的事件缓冲与流订阅。标签保留、标记保留：此后每一段空闲（从下一次本 API 请求起算）满足条件都会再回收，直到该标签被关闭；标签关闭（含拥有它的窗口 Host 已不是自动打开时那个）后标记清除，之后用户手动重开同一目录不回收，本 API 再次自动打开则重新标记。回收进行中到达的请求排在回收结束之后再进入服务层；回收后的请求由服务层懒拉起 agent，会话已落盘不丢。事件不承诺不丢（拍板接受的边界）：回收前客户端尚未读走的缓冲事件随缓冲释放；重建的缓冲从释放时的最后 seq 接着编号，after 恰为该 seq 的客户端照常接着收，落在它之前（漏了被释放的事件）或超过当前 nextSeq 的旧水位回 `{resync:true}`，调用方经 `GET /api/tasks/:id` 取最终状态后从当前 nextSeq 继续，不会静默跳过；回收后产生的事件照常进入新缓冲。 |

## 2. 数据模型 / 数据结构

- **开关文件** zod：`z.object({enabled: z.boolean().optional(), port: z.number().int().min(1).max(65535).optional(), token: z.string().min(32).optional()}).strict()`；监听条件 `enabled===true && port 合法 && token≥32`。
- **main→host 消息** `LocalTaskApiRequest`：
  ```ts
  { type: "local-task-api-request", requestId: string, op:
    | { kind: "create"; workspacePath: string; prompt: string; mode?: string; title?: string }
    | { kind: "send"; workspacePath: string; taskId: string; text: string; delivery: "auto"|"queue"|"steer" }
    | { kind: "stop"; workspacePath: string; taskId: string }
    | { kind: "get"; workspacePath: string; taskId: string }
    | { kind: "events"; workspacePath: string; taskId: string; after: number; waitMs: number }
    | { kind: "list"; workspacePath: string }
    | { kind: "setModel"; workspacePath: string; taskId: string; modelSelection: ModelSelection }
    | { kind: "listModels"; workspacePath: string }
    | { kind: "reclaim"; workspacePath: string; viewedTaskIds: string[] } }
  ```
  （workspacePath 由 Main 从归属表/请求解析后填入——Host 不重复解析路由。`reclaim` 是 Main 内部 op，HTTP 路由不构造它，应答 200 `{outcome:"released"} | {outcome:"busy", reason:"viewing"|"unfinished"|"activity"|"failed"}`，见 §4 第 10 条。）
- **host→main 应答** `LocalTaskApiResponse`：
  ```ts
  { type: "local-task-api-response", requestId: string,
    ok: boolean,          // false → Main 回 503
    status: number,       // 200/201/202/404/409
    body: unknown }
  ```
- **HTTP 事件条目**（Host buffer 内同构）：
  ```ts
  type LocalTaskApiEvent =
    | { seq: number; type: "turn.started"; at: number; turnId: string }
    | { seq: number; type: "assistant.message"; at: number; text: string }
    | { seq: number; type: "turn.completed"; at: number; text: string }
    | { seq: number; type: "turn.failed"; at: number; error: string }
    | { seq: number; type: "permission.requested"; at: number; summary: string }
    | { seq: number; type: "input.queued"; at: number; commandId: string }
    | { seq: number; type: "input.steered"; at: number; commandId: string }
  | { seq: number; type: "steer.injected"; at: number }
  | { seq: number; type: "steer.fellBack"; at: number; error: string };
  ```
  seq 每 task 单调递增；ring buffer 每 task 上限 500 条。缓冲被释放（终态修剪、空闲回收）后懒重建时，从释放时的最后 seq 接着编号（Host 按释放先后保留最近 10000 个任务的高水位）。没有高水位的新缓冲（首次建缓冲、Host 换进程或应用重启、高水位被淘汰）从时间纪元起编：起点取 max(建缓冲时的毫秒时间, 本进程已发出的最大 seq + 1)，所以 seq 不保证从 1 开始，跨重建也不保证连续。旧 after 落在新缓冲之外而回 `{resync:true}`：本进程内无条件成立；跨进程（Host 换进程、应用重启）的前提是系统时钟不回拨；数值远小于 2^53，JSON 里是安全整数。

## 3. 接口契约（HTTP 面）

| 接口 | 入参 | 出参 | 鉴权 |
|---|---|---|---|
| GET /health | — | 200 见 FR-003 | 无 |
| POST /api/tasks | `{workspacePath, prompt, mode?, title?, modelSelection?, clientRequestId?}` | 201 `{taskId}` / 400（mode/modelSelection/clientRequestId 非法） / 409 | Bearer |
| POST /api/tasks/:id/messages | `{text, delivery?, workspacePath?}` | 202 `{delivery, commandId?}` / 404 / 409 | Bearer |
| POST /api/tasks/:id/stop | body 可选 `{workspacePath?}` | 202 `{ok:true}` / 404 / 409 | Bearer |
| GET /api/tasks/:id | query 可选 `?workspacePath=` | 200 任务摘要 / 404 / 409 | Bearer |
| GET /api/tasks/:id/events | `after`, `waitMs`, query 可选 `?workspacePath=` | 200 `{events,nextSeq}` 或 `{resync:true}` / 404 / 409 | Bearer |
| GET /api/tasks?workspacePath= | query | 200 `{tasks:[…]}` / 409 | Bearer |
| GET /api/models?workspacePath= | query（workspacePath 必填） | 200 `{providers:[…], preferred?}` / 400 / 409 | Bearer |
| POST /api/tasks/:id/model | `{modelSelection, workspacePath?, clientRequestId?}` | 200 `{ok:true}` / 400 / 404 / 409 | Bearer |

> `workspacePath`（可选）的语义（FR-015）：归属表未命中时的重新锚定入口——Host 用 `getTaskMeta` 核实任务确属该工作区，2xx 应答即回填归属表，之后的请求可省略。

**错误码**（HTTP + `error` 字段，lowercase_underscore）：`unauthorized`（401）、`host_header_forbidden`（403）、`unsupported_media_type`（415）、`payload_too_large`（413）、`workspace_not_open`（409）、`workspace_path_invalid`（400，自动打开判定路径非本地目录）、`workspace_open_blocked`（409，进程级拦截如强制升级）、`workspace_open_timeout`（409，打开后 30s 内 Host 未注册）、`task_not_found`（404）、`unavailable_host`（503）、`not_found`/`method_not_allowed`、`invalid_model_selection`（400，模型选择注册表解析失败，body 带 `message`=<selectionIssue>）、`bad_request`（400，body/query 参数校验失败，先于 taskId 归属判定）、`internal_error`（500，处理兜底）。

## 4. 核心逻辑 / 流程

1. **五态投影**（get op，按序判定）：
   ```
   snapshot = getTaskSnapshot({taskId, workspacePath}); null → 404
   runtime.pendingPermissions?.length > 0 → "waiting_permission"
   runtime.pendingElicitations?.length > 0 → "waiting_input"
   (await listActiveTaskIds({workspacePath})).includes(taskId) → "running"
   snapshot.meta.status === "error" → "error"
   else → "idle"
   ```
   `lastAssistantText` = snapshot.messages 反向首条 `role==="assistant"` 的 `content`（无则 `""`）；`turnCount` = messages 里 assistant 条数（meta 无原生字段，见 §12 偏离）；`updatedAt` = meta.updatedAt；`title` = meta.title。
2. **事件投影**（Host responder，订阅 `onDynamicTaskEvent({workspacePath, taskId})` 与 `onDynamicTaskTerminalOutcome(taskId)`）：
   ```
   task_run_started        → {type:"turn.started", turnId}
   permission_request      → {type:"permission.requested", summary: kind+title/description 摘要}
   task_complete           → 读 snapshot 最后 assistant 文本 T：先发 {assistant.message, text:T} 再发 {turn.completed, text:T}
   task_error              → {turn.failed, error}（与 failed 终态 1s 内去重只发一次，见 §12 偏离）
   terminalOutcome stopped → {turn.completed, text:""}（契约无 stopped 类型，见 §12 偏离）
   turn_steer_queued        → {type:"input.steered", commandId:pendingInputId}（steer 受理不自产，以 CLI 事件为准）
   turn_steer_status drained → {type:"steer.injected"}；discarded/rejected → {type:"steer.fellBack", error:reason}
   本 API 自身 auto/queue 受理成功 → {input.queued, commandId}（CLI 无 queue 专属流事件，受理即事实）
   终态到达 → 10 分钟后整体释放该任务的流订阅与事件缓冲（buffers 删除并记下该任务的 seq 高水位；后续 events 查询懒重建空缓冲、接着高水位编号，长驻进程不累积陈旧任务状态）
   ```
3. **create op**：`createTask({workspacePath, ...(mode?{mode}), deferPersistenceUntilFirstPrompt:true})`（mode 经 Main 与 shared 双层枚举白名单，对齐 `ZCodeTaskMode` 全集；`yolo` 即 GUI「完全访问」档）→ 建订阅与 buffer（失败不致命）→ `sendPrompt({taskId, traceId: result.traceId, content: prompt, clientMode:"desktop-continuous"})` → **title 非空则此刻 `renameTask`**（defer 模式下 session 随首条 prompt 落盘，此前 renameSession 报 `Session not found after write`——真机日志 2026-10-28 实锤）→ Main 记归属表 → 201。sendPrompt 失败不整体 503：仍回 `201 {taskId, warning:"first_prompt_failed"}`（副作用可见可接续，错误只进日志；此时跳过 rename）。
4. **send op**（与 GUI 同一条链路：`sendPrompt` 底层即 v4 `sendText`，`zcodeTaskServiceAdapter.ts:457-477`，`requestedDelivery` 字段 `command.ts:101`）：前置 `getTaskMeta` 归属校验（重锚定语义，见第 7 条）→ `sendPrompt({taskId, traceId: 新 uuid, content, clientMode:"desktop-continuous", requestedDelivery?})`：
   - `auto`：不带 requestedDelivery——CLI 按会话 followupMode 裁决（GUI 运行中默认发送行为，默认 queue、可设 guide，`followupModeSettings.ts:8`）；应答 `{delivery:"sent", commandId}`，受理自产 `input.queued` 事件。
   - `queue`：`requestedDelivery:"queue"` → `{delivery:"queued", commandId}`，自产 `input.queued`。
   - `steer`：`requestedDelivery:"guide"`——CLI 即时引导注入（steering→guided/fellBack 状态机，`input-intent.ts` conversationInputSteerSchema）→ `{delivery:"steered", commandId}`；受理**不自产**事件，由 `turn_steer_queued` 流事件投影 `input.steered{commandId:pendingInputId}`；CLI 权威结果 `turn_steer_status` 投影 `steer.injected`（drained，已注入）或 `steer.fellBack{error}`（discarded/rejected，降级/被拒——GUI 的 fellBack 语义如实回报）。
5. **events 长轮询**：无 buffer 时先懒重建（接着高水位编号；无高水位从时间纪元起编，见 §2），`after>0` 且不等于重建起点 → `{resync:true}`，否则返回空事件与 nextSeq；有 buffer 时 `after > nextSeq` → `{resync:true}`，`after>0` 且 `after < 第一条保留事件的 seq − 1`（无保留事件时以 nextSeq+1 为第一条）→ `{resync:true}`；命中 `seq>after` 立即返回；否则挂 waiter 至 waitMs 或新事件（waiter 用 notifier Promise，Host 不落盘）。
6. **Main 路由**：`resolveHostByWorkspace(path)` 遍历 taskRealtimeBus hosts 注册表的 `workspaceKeys`（key = workspacePath，本地 workspace identity 为空）取 `child`（utilityProcess 直接可 postMessage）；无 → **自动打开**（FR-020，r7 轮起）：注入的 openWorkspace（main/index.ts 实现走 `handleOpenWorkspacePath` + 强制升级 blocked 判定 + `isValidLocalWorkspaceDirectory` invalid 判定；无窗口时 ensurePrimaryWindow）→ 轮询 resolveHost 至 30s → 命中继续 dispatch；invalid/blocked/timeout 按错误码应答。未注入（单测）→ 409 workspace_not_open。dispatcher 复用 v1 形态（requestId + pending Map + 300s 兜底——events 的 waitMs≤30s 远小于兜底）。
7. **taskId 重锚定（FR-015）**：Main 的 `resolveTaskWorkspace`——归属表命中用表值；未命中且请求带非空 workspacePath 用该值路由，Host 在 send/stop/events op 前置 `getTaskMeta({taskId, workspacePath})` 校验（null → 404，不调任何写操作；get op 的 getTaskSnapshot null 同效），Main 收到 2xx 应答且该请求未走表时回填 `taskWorkspaceByTaskId`。重启后首个请求带 workspacePath 即恢复接续（事件缓冲为空，GET task 可取全量状态）。
7. **鉴权**：`sha256(configToken)` vs `sha256(headerToken)` 后 `crypto.timingSafeEqual`。
8. **listModels op**（FR-018）：Host `getOptional(IModelSelectionService)`（本地容器装配 `services/src/node.ts:2984`；缺失 → 503）→ `getView()`（模型候选即 `view.providers[].models[]`，GUI 分组先例只做展示不改变候选集）→ 投影：每模型 `thoughtLevels = config.optionSpecs?.reasoningLevel?.values ?? []`（GUI 投影先例 `resolveModelThoughtOption`，缺失/空 → 无档位）、`isDefault` 按顶层 `preferredSelection` 的 providerId+modelId 命中、`displayName` 回落 providerId/modelId；顶层 `preferred` 原样透传（可直接作为 create 的 modelSelection）。不做 GUI 的 selectedProvider 菜单过滤（偏离 #18）。
9. **setModel op**（FR-019）：getTaskMeta 归属校验（null → 404，与 send/stop/events 同模式）→ `setModel({taskId, traceId: 新 uuid, modelSelection})`（adapter 直发 agent runtime，`zcodeTaskServiceAdapter.ts:2859-2873`）→ 200 `{ok:true}`（返回的 configOptions 不透出）。运行中不禁止（GUI 语义，偏离 #19）。

10. **自动打开 workspace 的空闲回收**（FR-021）：
    - **状态归属**：自动打开标记、空闲计时、标签是否仍开、用户是否在看，只有 Main 掌握完整信息（所有请求经 Main dispatcher；自动打开由 Main 的 opener 判定；标签全集与窗口状态在 Main），所以标记与计时器在 Main 的 `packages/desktop/src/main/localTaskApiReclaim.ts#createLocalTaskApiReclaimer`（由 `localTaskApi.ts#createLocalTaskApiDispatcher` 创建）：`Map<workspacePath, {host, timer}>`。opener 返回 `autoOpened`（调用了 openWorkspace 且等到 Host 注册）时置标记并记下当时的 Host；dispatcher 每次派发与应答时对已标记的 workspace 重置 5 分钟计时器。Host 不持有标记与计时器，请求消息只有 type/requestId/op。
    - **到点判定（Main）**：(a) `resolveHost(path)`（`taskRealtimeBus.findHostProcessByWorkspaceKey`）不再是标记时的 Host（为空，或换成别的窗口的 Host）→ 标签已关，清标记结束；(b) 否则向该 Host 发 Main 内部 op `{kind:"reclaim", workspacePath, viewedTaskIds}`（走既有 LocalTaskApiRequest 通道、requestId 关联）；Host 回 `busy` 或派发失败 → 顺延 5 分钟；回 `released` → 不再排期，下一次请求重新起算。等应答期间若新请求已重新计时、或标记已清，以当前状态为准。
    - **「在看」的简化推断**（拍板 2026-12-11）：不新增 renderer→Main 通道，不改界面与 preload。renderer 在激活标签或其激活任务变化时经已有的 `PlatformChannels.SyncActiveTaskSession` 发 activeTaskId（`packages/ui/src/root/useRootPlatformEffects.ts`）；Main 的 `syncActiveTaskSession` 回调（`main/index.ts`，窗口键是 webContents.id，同 `cuaPipFocusRouter.ts#resolveCuaPipWindowKey`）在转给 cuaPipFocusRouter 的同时记入 `windowKey → activeTaskId`，窗口 closed 时删除。到点时 `localTaskApiReclaim.ts#collectViewedTaskIds` 取 `!isDestroyed() && isVisible() && !isMinimized()` 窗口的激活任务作为 viewedTaskIds（不要求聚焦：用户可能一边看一边在别的应用里操作）；Host 对其逐个 `getTaskMeta({taskId, workspacePath})`，命中即在看。激活标签停在新建任务空白页时 activeTaskId 为 null，认不出在看、可能被回收（接受的代价）。
    - **「标签关闭」如何检测**：Main 在两个时点复查——renderer 每次 `SyncWindowTabs`（`main/index.ts` 的 `syncTaskRealtimeWorkspaceKeys` 回调，紧随 `taskRealtimeBus.updateHostWorkspaceKeys`）与窗口 closed（`main/index.ts` 删除 `windowWorkspaceMap` 条目处）；对每个已标记路径，Host 不再是标记时的 Host 即清标记与计时器。置标记时该路径必已在注册表（opener 以注册命中为就绪条件），不会被首次同步误清。窗口 closed 时其 Host 进程可能尚未退出、仍在注册表，由到点判定 (a) 兜底；比较 Host 身份保证关窗后在别的窗口手动重开同目录也不被回收。
    - **Host 执行回收**（`localTaskApiResponder.ts#reclaimWorkspace`）：依次判 (1) viewedTaskIds 里有属于本 workspace 的任务 → `busy viewing`；(2) 未结束任务 = `listActiveTaskIds`（sessions-index phase 非终态）∪ 本 API 已缓冲任务中快照 `runtime.pendingPermissions` / `pendingElicitations` 非空者，有 → `busy unfinished`；(3) 判定期间该 workspace 有普通请求在飞或新到达（普通请求到达时同步计数，先于等回收闸）→ `busy activity`；都没有 → 登记回收闸（与判定通过之间没有 await；回收期间到达的普通请求等闸结清再进服务层）→ `releaseWorkspacePreparation({workspacePath, provider})`，成功后对 `TaskEventBuffer.workspacePath` 命中的缓冲执行与终态修剪相同的释放 → `released`；失败只记日志、回 `busy failed`。
    - **等权限/等输入是否一定算「活跃」（核实结论）**：CLI 的阻塞交互（工具权限、AskUserQuestion）发生在轮内、轮未结束，正常路径下这类任务的 phase 仍为 running、在 `listActiveTaskIds` 里；但 CLI 投影把 pendingInteractionCount 与 phase 分开维护（`apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/projection-state.ts#availabilityContextOf`），sessions-index 摘要的 phase 与 pendingInteraction 也是两个字段，schema 不排除终态带交互，上游 `zcodeTaskServiceAdapter.ts#getBotGroupTaskBlockReason` 也把 interaction 先于 running 单独判。因此回收判定另读已缓冲任务的快照兜底；只在 GUI 里操作、本 API 没碰过的任务仍以 phase 为准。
    - **事件边界**（拍板 2026-12-11，不承诺事件不丢）：回收只在没有未结束任务时发生，回收时没有在飞的轮；回收前客户端尚未读走的缓冲事件随缓冲释放，客户端拿到 `{resync:true}` 后经 `GET /api/tasks/:id` 取最终状态（lastAssistantText 等）；回收后产生的事件进入新缓冲，接着旧高水位编号（见 §2、§4 第 5 条），所以新缓冲涨到 ≥ 旧 after 时旧水位仍回 resync。

**设计自检**：新消息对（跨进程必需，FR-011/012）；Host 事件 buffer（Main 不承载业务状态——AGENTS.md；FR-009）；Main 归属表（taskId 无 workspace 反查接口，HTTP URL 又只有 taskId——FR-011）；409 而非自动打开（A2：自动打开需 createWindow+renderer 开 tab+等上报，时机不确定；409 查表即答）。**备选方案**：事件 buffer 放 Main（否——业务状态进 Main 违反仓库架构）；按 taskId 广播全 Host 解析 workspace（否——无接口支撑且时序不定）。

## 5. 错误处理 / 降级 / 失败模型

| 失败分类 | 恢复行为 | 重启后存活性 |
|---|---|---|
| 开关文件损坏/非法 | warn 不监听；改文件重启生效 | 不跨重启 |
| 端口占用 | warn 不监听，应用正常 | 同上 |
| 无 Host / Host 死 / 应答超时 | 503 unavailable_host；Host 退出时立即结清其在飞请求（desktopHostProcess exit 钩子），兜底超时 300s | — |
| Host responder 抛错 | ok:false → 503（出站固定文案，原始错误只进日志） | — |
| workspace 归属 Host 消失（窗口关闭） | 自动打开重新成为标签后派发（FR-020；超时 409 workspace_open_timeout，重试先查注册表） | 归属表进程内存，重启丢（旧 taskId → 404） |
| buffer 溢出 | resync:true，客户端查 GET | buffer 进程内存 |

## 6. 安全 / 鉴权 / 配置 / 不变量

- 信任边界：loopback + Host 头 + Bearer 三层；token 只进内存比较（sha256 摘要比较），不落日志；请求体（prompt/text）不落日志。
- 开关文件由写入方（用户/桥接 setup）负责 0600；ZCode 只读。
- **安全不变量**：
  ```
  Invariant 1: 监听只绑 127.0.0.1（listen 固定 host 参数）
  Invariant 2: 同一应用进程至多一个 task API server（whenReady 单次创建）
  Invariant 3: /health 之外所有处理在 Host 头与 Bearer 双校验通过后才开始
  Invariant 4: token 比较必须常量时间（sha256+timingSafeEqual），无短路字符串比较路径
  ```

## 7. 可观测性

- `[local-task-api]` 前缀；info：`listening on 127.0.0.1:<port>`、`created task=<taskId>`、`duplicate create request=<clientRequestId> task=<taskId>`；warn：config invalid、listen failed、dispatch failed（requestId+reason，不含路径/内容）、workspace open blocked/invalid/timeout/unexpected error（request=<requestId> 关联，不含路径）、host exited settled n、rejected <reason> count=<n>（每次拒绝一行）、request handler error、开关文件 group/other 可读提醒、create 部分失败的原始错误（Host log）。
- 空闲回收（FR-021，warn）：Host log `reclaim deferred ws=<id> reason=<viewing|unfinished|activity>`（unfinished 另带 ` unfinishedTasks=<n>`）、`reclaim released ws=<id>`、`reclaim auto-opened workspace failed ws=<id>: <error>`（error 里出现的路径替换为 `<ws:<id>>`）；Main `[local-task-api] reclaim mark cleared ws=<id>`（标签已关）。`<id>` = workspacePath 的 sha256 前 8 位十六进制，Main 与 Host 同一算法，不可逆、同一路径稳定可对账。普通请求与计时不打日志。
- 不记录：prompt/text/title 内容、token、body、workspacePath。

## 8. 兼容性 / 迁移

### 8.1 兼容取舍决策（拍板：上级任务书 2026-10-28）

| 被改变的既有行为 | 谁在依赖它 | 决定 | 确认时间 |
|---|---|---|---|
| v1 webhook 入站全部改动 | 无人（未交付） | 全部回退（75f60bd3），不留半成品 | 2026-10-28 |
| 其余 | — | 纯新增能力，无其它既有行为变化 | 2026-10-28 |
| 用户手动打开的 workspace | 用户 | 不受空闲回收影响：只回收本 API 自动打开且标签未关的 workspace | 2026-12-11（weidwonder） |
| 自动打开会把目录登记为项目 | 用户的项目列表 | 接受上游 v4.2.0 行为：桌面端打开目录即 saveProject（`packages/ui/src/root/useRootWorkspaceActions.ts#handleSelectProject`），本 API 自动打开走同一链路，不另做规避；文档写明 | 2026-12-11（weidwonder） |
| 回收范围：由「回收一次即清标记」改为「标签开着期间每段空闲都回收、正在查看的标签不回收」 | 本 API 调用方、用户 | 按新范围（FR-021） | 2026-12-11（weidwonder） |
| 「用户正在看」的判定 | 用户 | 简化推断：可见且未最小化窗口经 `SyncActiveTaskSession` 上报的激活任务属于该 workspace 即算在看；不新增 renderer→Main 通道、不改界面与 preload；激活标签停在新建任务空白页时认不出、可能被回收，接受 | 2026-12-11（weidwonder） |
| 回收后旧事件水位 | 长轮询客户端 | 回 `{resync:true}`，与终态释放同一契约；不承诺事件不丢，回收前未读走的缓冲事件随缓冲释放，调用方经 `GET /api/tasks/:id` 取最终状态 | 2026-12-11（weidwonder） |
| 事件 seq 从 1 编号、缓冲重建时从 1 重计 | 长轮询客户端 | 释放后重建接着释放时的最后 seq 编号；没有高水位的新缓冲（首次建缓冲、Host 换进程、应用重启、高水位被淘汰）从时间纪元起编，seq 不保证从 1 开始、跨重建不保证连续；换来旧编号触发 `{resync:true}`、不再静默跳过新一轮事件——本进程内无条件，跨进程以系统时钟不回拨为前提 | 2026-12-11（weidwonder） |

### 8.2 替换清单

| 被取代物 | 类型 | 取代者 | 处置 |
|---|---|---|---|
| v1 webhook 入站（消息对/应答器/Main ingress/UI/文档/架构例外） | 代码段 | 本 spec v2 | 已随 75f60bd3 回退到 origin/main 原样 |
| 本仓库 `zcodeRuntimeInputPresentationSchema` 7 值枚举（`packages/shared/src/zcode-protocol/index.ts`） | 代码段 | 上游 v4.2.0 `zcodeTurnSteerQueuedEventPayloadSchema.inputPresentation`（`nonEmptyString` 可选） | 已在合并上游 v4.2.0 时删除，已核销（2026-12-11） |
| `packages/shared/test/zcodeProtocol.test.ts` 里本仓库加的 inputPresentation 用例 | 测试段 | 上游删除整个文件；本 API 自己的 schema 用例在 `packages/shared/test/localTaskApiProtocol.test.ts` | 已删除，已核销（2026-12-11） |
| 请求消息上的 `autoOpened` 字段与 Host 侧回收标记、计时器 | 代码段 | Main 持有标记与计时（`localTaskApiReclaim.ts`）、Host 执行 `reclaim` op（§4 第 10 条） | 已删除，已核销（2026-12-11） |

### 8.3 数据迁移

无（v1 未持久化任何数据；v2 归属表进程内存）。

## 9.（不含 AI 推理面变更——任务仍由既有 Agent 运行时执行，跳过）

## 10.（状态机：任务状态由既有 sessions-index 权威管理，本 API 只投影，不引入新状态机）

## 11. 完成定义

| 编号 | 验收项 | 满足 |
|---|---|---|
| AC-001 | §0 齐全 | — |
| AC-002 | Main 契约测试（真实监听随机端口）：health 形状、403/401/415/413、404/405、无 CORS、开关三态、端口占用、Bearer 正确通过、token<32 不监听 | FR-001~FR-004 |
| AC-003 | Host responder 单测（mock IZCodeTaskService，类型绑定 Pick 面）：create 参数形态（deferPersistenceUntilFirstPrompt、clientMode）、send 三 delivery（requestedDelivery 断言：auto 无/queue/steer=guide）、steer 流事件投影（input.steered/steer.injected/steer.fellBack）、rename 在 sendPrompt 后、stop、五态投影、events 立即返回/长轮询唤醒/resync、input.queued 事件 | FR-005~FR-010, FR-012 |
| AC-004 | Main 路由单测：归属表 miss→404、无 Host→409/503、dispatcher requestId 回流/超时 | FR-011 |
| AC-005 | 上游文档 + dw 产物（卡片/CHANGELOG/决策记录/v1 spec 转 superseded） | FR-014 |
| AC-006 | typecheck / lint / 相关单测 / architecture:check --changed 真跑记录（2026-10-28 实测：typecheck 0 错；lint 0 errors / 96 条存量 warnings（本次文件零命中）；Host responder 16 用例 + Main 17 用例共 33 例全绿；architecture:check --changed OK——两新 src 文件经 unmanaged-new-file 例外登记；ctx lint-cards 0 违规。评审修复轮后实测（2026-10-28 第二轮）：typecheck 0 错；Main 28 + Host 24 共 52 例全绿；lint 0 errors / 96 条存量 warnings 零命中；architecture:check --changed 0 违规；lint-cards 0 违规。第三轮修复后实测（2026-10-28 第三轮）：typecheck 0 错；Main 30 + Host 28 共 58 例全绿；lint 0 errors / 96 条存量 warnings 零命中；architecture:check --changed 0 违规；lint-cards 0 违规。真机反馈修复后实测（2026-10-28 真机轮）：typecheck 0 错；Host 28 + Main 30 共 58 例全绿。第五轮修复后实测（2026-10-28 第五轮）：typecheck 0 错；Main 35 + Host 31 共 66 例全绿；lint 0 errors（96 条存量 warnings）；architecture:check 0 违规；lint-cards 0 违规；clientRequestId 幂等抽独立模块 localTaskApiClientRequestId.ts（Main 文件回到 800 行限内）。模型选择轮实测（2026-10-28 第六轮）：typecheck 0 错；Main 44 + Host 37 共 81 例全绿；lint 0 errors / 96 条存量 warnings；architecture:check 0 违规（新拆 localTaskApiHttpUtil.ts / localTaskApiModelRoutes.ts 登记例外）；lint-cards 0 违规。workspace 自动打开轮实测（2026-10-28 r7 轮）：typecheck 0 错；Main 51 + Host 37 共 88 例全绿；lint 0 errors；architecture:check 0 违规（localTaskApiWorkspaceOpener.ts 登记例外）；lint-cards 0 违规。真机加固轮实测（2026-10-28 r8 轮）：typecheck 0 错；Main 51 + Host 46 共 97 例全绿 + shared zcodeProtocol 85 例全绿；lint 0 errors；architecture:check 0 违规；lint-cards 0 违规。第七轮修复实测（2026-10-28 r9 轮）：typecheck 0 错；Main 52 + Host 47 共 99 例全绿；lint 0 errors；architecture:check 0 违规；lint-cards 0 违规） | — |
| AC-007 | 日志断言：拒绝路径计数、无 prompt 内容 | FR-013 |
| AC-008 | 重锚定测试：重启（表空）后带 workspacePath 续聊成功且回填（后续请求可省略）；带错 workspacePath 404 透传且不回填；不带 404；Host 侧 send/stop/events 对不属于该 workspace 的任务 404 且不触发写操作 | FR-015 |
| AC-009 | 评审轮补充测试：create 部分失败（sendPrompt reject）仍 201 带 warning 且 taskId 可用；订阅建立失败不影响 201；auto/queue 受理后 buffer 即有 input.queued；waiting_input 五态分支；mode 非法 400；clientRequestId 命中返回同 taskId 不再派发；Host 退出结清在飞请求；终态后流订阅释放；op 异常出站固定文案 + 日志留痕 | FR-005/FR-013/FR-016 及评审项 |
| AC-010 | 第三轮补充测试：长轮询唤醒只含 after 之后的新事件；懒重建后 after>0（不等于释放时的高水位）回 `{resync:true}`、after=0 得空事件与当前 nextSeq；没有高水位的新缓冲（全新、高水位被淘汰）从时间纪元起编，send 后涨到 3 条时 after=2 仍回 resync；rename 失败 201 带 `rename_failed`（与 first_prompt_failed 优先级）；clientRequestId 并发同 id 只派发一次且两请求同 taskId、失败不缓存。第五轮补充：CLI 真实形状下 `input.steered.commandId === 202 应答 commandId`（inputId 关联）；空闲任务 steer 应答 sent；messages clientRequestId 同 create 语义（命中回首次应答、in-flight 共享、失败不缓存） | r3-37 #3、r3-39 #1/#2/#3/#4 |
| AC-011 | 模型选择测试：create modelSelection 非法三形状 400 不 dispatch / 合法透传；GET /api/models 403/401/400/409/200 透传与 op 深等；POST /:id/model 400 先于 404、归属 miss 404、重锚定透传、幂等代答与失败不缓存；responder create 透传、listModels 投影深等（displayName 回落/thoughtLevels 缺省/defaultThoughtLevel=最高档且无档位不给/isDefault/preferred）、服务缺失 503、setModel 404 前置/成功参数（uuid traceId）/抛错 503 固定文案。r8 补：create/setModel 预检——缺档位补最高档、无档位模型原样透传、三种 issue 400 invalid_model_selection 且不调 createTask/setModel、无 issue 透传归一 effectiveSelection、服务缺失原样透传、setModel 归属校验先于预检；shared steerQueued 的 inputPresentation 字段用上游定义（ZCode v4.2.0 起 `nonEmptyString` 可选，本仓库不复制枚举、不另测） | FR-017/FR-018/FR-019 及 r8 |
| AC-012 | workspace 自动打开测试：未注入 openWorkspace 回归 409；invalid 400 不触达 Host 且 openWorkspace 恰一次；blocked 409；opened+注册及时派发成功（op 形状断言）；opened+超时 409（warn 留痕，request= 关联不含路径）；并发同 workspace openWorkspace 恰一次且两请求都派发；openWorkspace 抛错 503 固定文案；r9 补：跨 workspace 并发在「单槽覆盖」模拟下被覆盖方靠重发自愈（open 调用 ≥2 次）且两请求都派发 | FR-020 |
| AC-013 | 空闲回收测试（Main 用 fake timers、注入短空闲时长）：①自动打开的 workspace 最近一次请求后满空闲时长 → Main 向其 Host 发一次 reclaim op（不早发）；Host 无查看中任务、无未结束任务、无请求活动 → releaseWorkspacePreparation 恰一次、回 released，Main 不再排期；②有运行中任务 / 已缓冲任务快照里有等权限或等输入（listActiveTaskIds 为空时也要挡住）→ busy unfinished、不回收，Main 顺延，结束后下一次判定回收；③可见且未最小化窗口的激活任务属于该 workspace（getTaskMeta 命中）→ busy viewing、顺延；切走或最小化后 viewedTaskIds 不再含它 → 回收；只取可见未最小化窗口的激活任务；激活任务属于别的 workspace 不算在看；激活标签停在新建任务空白页（无激活任务）→ 认不出、照常回收；④每次请求（派发与应答）重置计时；回收后再有请求、再空闲满时长 → 再次回收（标签未关期间可反复）；⑤标签关闭（SyncWindowTabs 复查）→ 标记清除、不再回收；之后手动重开同目录不回收；再经本 API 自动打开重新标记；未经复查时到点兜底（Host 已不在或已换）清标记、不发 reclaim；⑥非自动打开的 workspace 永不回收；Host 不自行排期；请求消息只有 type/requestId/op（autoOpened 被 strict 拒绝）；⑦回收进行中到达的请求在回收结清后才进入服务层；判定期间有请求在飞或新到达 → busy activity；⑧回收成功后该 workspace 的事件缓冲与流订阅被释放：再发消息新建缓冲、订阅次数 +1，旧水位 events 回 `{resync:true}`；重建的缓冲接着旧高水位编号，新缓冲刚建或已涨到 ≥ 旧 after 时旧水位仍回 resync、恰为高水位的接着收（终态修剪路径同一条）；回收闸覆盖「release + 释放缓冲」整段，回收中到达的 send 新建的订阅不被释放；⑨回收失败只记日志不抛出、回 busy failed，之后再收 reclaim 照常执行；Main 把 busy 与派发失败（503）都当顺延，标记保留；⑩回收日志（Host 顺延/失败、Main 清标记）不含 workspacePath（断言 `ws=<8 位十六进制>` 形态），普通请求不打日志 | FR-021 |

**覆盖自查**：FR-001→AC-002；FR-002→AC-002；FR-003→AC-002；FR-004→AC-002；FR-005→AC-003/AC-009；FR-006→AC-003/AC-010；FR-007→AC-003；FR-008→AC-003；FR-009→AC-003/AC-010；FR-010→AC-003；FR-011→AC-004；FR-012→AC-003；FR-013→AC-007/AC-009；FR-014→AC-005；FR-015→AC-008；FR-016→AC-009/AC-010；FR-017→AC-011；FR-018→AC-011；FR-019→AC-011；FR-020→AC-012；FR-021→AC-013。



## 12. 契约偏离（对上级契约 v2 文本；最终总结会重复列出）

| # | 偏离 | 理由 |
|---|---|---|
| 1 | `turnCount` = snapshot.messages 中 assistant 条数 | `ZCodeTaskMeta` 无原生 turnCount 字段（zcode-task-types-core.ts:276-363） |
| 2 | `steer` = `sendPrompt` 带 `requestedDelivery:"guide"`（与 GUI 同一条 v4 sendText 链路，CLI 权威裁决注入或 fellBack 降级，结果经事件流回报）——第一版 enqueue+promote 近似经真机证实只是插队首，已废弃 | sendPrompt 底层即 v4 sendText（zcodeTaskServiceAdapter.ts:457-477、command.ts:101 requestedDelivery），加参数透传即同链路 |
| 3 | stopped 终态 → `turn.completed`（text 空） | 契约事件闭集无 stopped 类型 |
| 4 | ZCode 重启后旧 taskId 需在首个请求带 `workspacePath` 重新锚定（Host `getTaskMeta` 校验后回填归属表），不带则 404；events 缓冲重启后为空 | tasks-index 无按 taskId 反查 workspace 的服务接口；getTaskMeta 按 workspace 校验是现成原语。已按上级 2026-10-28 追加要求从「直接 404」升级为可选重锚定 |
| 5 | workspace 未打开 → **自动打开后派发**（r7 轮起，用户需求）：与 deep link/--open-workspace/Finder 同一条 `handleOpenWorkspacePath` 链路（当前窗口加标签），有界等待 Host 注册 30s；路径无效 400、进程级拦截 409 `workspace_open_blocked`、超时 409 `workspace_open_timeout`；同 workspace 并发去重；跨 workspace 并发靠等待期每 2s 重发自愈（上游 pending 单槽后到覆盖先到；重发幂等有 renderer tab 去重保证）。未注入 openWorkspace 的部署（单测）维持 409 `workspace_not_open` | 原「自动打开链长时机不定」经用户需求推翻；有界等待+去重控制时机与副作用 |
| 6 | workspaceIdentity 非空（远端 workspace）经此 API 不可达：非本地目录路径先被 400 `workspace_path_invalid` 拒绝；本地形态但仅存远端 identity 的路径等不到 Host 注册 → 30s 后 409 `workspace_open_timeout` | v2 只做本地 workspace；路由表 workspaceKeys 只含本地（r7 自动打开后错误码从统一 409 细化为两分支） |
| 7 | 检查顺序：Host 头(403) → Bearer(401) → Content-Type(415) → 大小(413)；路径级 404/405 在鉴权前返回；POST body 参数校验（400 bad_request）先于 taskId 归属判定（404） | DNS rebinding 防护先于鉴权；契约未定顺序 |
| 8 | `input.queued`（auto/queue 受理）由 API 自产；`input.steered` 由 CLI `turn_steer_queued` 流事件投影（commandId=pendingInputId）；CLI 权威结果另投影 `steer.injected`（drained）/`steer.fellBack{error}`（discarded/rejected） | queue 无专属流事件、受理即事实；steer 有 CLI 权威事件则以事件为准 |
| 9 | 事件字段形状：`turn.started{turnId}`、`assistant.message{text}`、`turn.completed{text}`、`turn.failed{error}`、`permission.requested{summary}`、`input.queued{commandId}`（auto/queue 受理自产）、`input.steered{commandId}`（CLI `turn_steer_queued` 投影，commandId=事件 inputId=envelope.commandId=202 应答 commandId；该类事件也可能来自 GUI 侧对同一任务的引导，消费方按 commandId 对账）、`steer.injected{}`（`turn_steer_status` drained：已注入当前轮）、`steer.fellBack{error}`（discarded/rejected：引导降级/被拒）；seq 编号与重建语义见 §2；缓冲每任务 500 条、溢出 `{resync:true}`；长轮询唤醒按各客户端 `after` 过滤只发新事件；`task_error` 流事件与 failed 终态 1s 内去重只发一次；任务终态后 10 分钟整体释放订阅与缓冲（懒重建） | 契约正文未逐一点名字段名；去重防重复 failed；修剪防长驻进程累积 |
| 10 | POST `/stop` 空 body 放行（无 Content-Type 也可）；`?workspacePath=`/body 空字符串视为未提供 | 传输层宽容语义已在文档写明 |
| 11 | create 的 `mode` 经双层枚举白名单（对齐 `ZCodeTaskMode` 全集），非法值 400；上游文档列取值与权限含义（bypass 类档位会跳过权限闸门，含明确警示） | 评审拍板①；防 shared schema 拒绝导致的 300s 悬挂与免审批档位静默可达 |
| 12 | create 接受可选 `clientRequestId`（1..200 字符）：Main 维护 10 分钟去重窗口，命中直接返回同一 `{taskId}` 不再派发 | 评审拍板②；create 有真实 agent 运行成本，HTTP 超时盲重试不应重复建任务 |
| 13 | create 部分失败仍回 `201 {taskId, warning}`：`first_prompt_failed`（首条 prompt 失败，此时跳过 rename）优先于 `rename_failed`（sendPrompt 后 rename 失败）；订阅建立失败不影响 201。rename 在 sendPrompt 之后执行——defer 模式下 session 随首条 prompt 落盘（真机日志：此前 renameSession 报 Session not found after write） | 副作用可见可接续；title 是对账锚点 |
| 14 | Host 退出时 Main 立即结清该 Host 的在飞请求（503），不等 300s 兜底；并发数量 ZCode 侧不限流（文档写明由调用方自限）；开关文件 group/other 可读仅 warn 不拒启 | 评审拍板③④与 r2-29 #3 |
| 15 | （已并入 #2/#8——enqueue+promote 近似随真机轮废弃，promote_failed 分支不复存在） | r3-39 #1 的场景随路径消失 |
| 16 | clientRequestId 并发同 id：in-flight 期间后续请求 await 同一应答（同 taskId 或同错误），不重复派发；失败不缓存（后续请求可重试） | 评审 r3-39 #3：HTTP 超时早于 create 应答时重试落进 in-flight 窗口，占位共享才能保证幂等 |
| 17 | create 的 `modelSelection` 用 shared strict schema 双层校验（r8 起另经 getView 预检，见 #21）（Main safeParse 先 400 + Host 侧 schema），形状=ModelSelection：`{providerId, modelId, options?{reasoningLevel}}`，多余键/空串拒绝；deprecated 的 model/thoughtLevel 不暴露 | 上级 2026-10-28 追加需求；strict 拒绝发生在 Host 侧会悬挂 300s，Main 先 400 |
| 18 | /api/models 返回精简投影：`{providers:[{providerId, displayName(回落 providerId), models:[{modelId, displayName=modelId, thoughtLevels(缺失→[]), defaultThoughtLevel?(最高档 values.at(-1)，无档位不给), isDefault}]}], preferred?}`（r8 起含 defaultThoughtLevel）；不做 GUI 的 selectedProvider 菜单过滤；仍按 workspace 路由到拥有 Host（getView 本身不吃 workspace，但路由/409/鉴权语义与其余端点一致） | 上级要求复用 GUI 同源（IModelSelectionService.getView + buildRegistryModelSelectGroups/resolveModelThoughtOption 投影链）不自行拼装；view.providers 即 Registry 执行目录 |
| 19 | POST /:id/model 运行中**允许**换模型（不加 409；r8 起同经预检见 #21）：GUI 普通运行中不锁模型（SessionPane 仅 Highspeed 卡激活时锁并 toast）；Highspeed 是 UI 运行态 Host 侧不可见，agent 侧拒绝时表现为 503 unavailable_host；setModel 返回的 configOptions 不透出 | 上级条件句「GUI 若禁止则 409」经调查不成立；configOptions 是 GUI 投影面，API 不需要 |
| 20 | /:id/model 的 clientRequestId 幂等为独立 model 命名空间（key=`model\0<taskId>\0<id>`），与 send/create 均隔离 | 同一 clientRequestId 先用于 messages 再用于换模型不应互相代答 |
| 21 | create/:id/model 的模型选择经 Host 预检：注册表可判定的失败（provider/model 不存在、账号态不可用、档位不支持）→ 400 `invalid_model_selection`（message=selectionIssue 码，不再 503）；缺 reasoningLevel 且模型有档位 → 自动补 GUI 同源默认（最高档 `values.at(-1)`，与 `completeNewModelSelection`/GUI 新建对话一致，`GET /api/models` 的 `defaultThoughtLevel` 同值）；无 issue → 透传服务端 `effectiveSelection`（account-plan providerId 归一，与请求原值可能不同）；模型服务缺失时不预检、透传原样（CLI 侧报错按 503 表现，旧行为） | 真机 2026-10-28：缺档位建会话失败被错报 503；上级拍板「可判定参数错归 400 + 按同一默认补齐」 |

## 13. 过稿记录（MUST）

- 2026-10-28 ｜ 拍板人显式跳过 ｜ 上级任务书延续 v1 的跳过声明（方案变更指令即拍板）。
- 2026-12-11 ｜ FR-021 / AC-013 / §4 第 10 条 / §8.1 ｜ weidwonder 过稿通过 FR-021/AC-013，选简化推断、接受 resync 边界。
- 2026-12-11 ｜ §2 / §8.1 ｜ weidwonder 拍板事件编号：释放后接续、重启/淘汰后从时间纪元起编。
