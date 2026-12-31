# Deadly Trick AI 玩家中间层

本目录实现独立于游戏程序集的 LLM 中间层，与 `src/Game/AiPlayers/` 的模组层配对。模组层负责创建和驱动“类正常玩家”的合成玩家，只暴露正常玩家可见状态并按人类节奏执行低级意图；中间层负责把 LLM 的计划、会议推理和发言编译成这些意图。

当前 AI 分支以游戏 `0.2.5.1` 构建，已通过 .NET 构建、31 项 C# 纯逻辑测试与 180 项 Node.js 测试。Steam 最新游戏为 `0.2.6` 系列，兼容修复位于独立分支 `fix/0.2.6-compat`，尚未与 AI 代码合并；照片、光照、擦除、聊天与断电设备定时仍需完成 0.2.6 迁移。

## 目录

```text
ai-player/
├── bin/dttool.js        CLI 入口
├── src/
│   ├── client.js        模组 HTTP 客户端（默认 http://127.0.0.1:19450）
│   ├── protocol.js      状态/事件解析、意图白名单、计划 DSL 编译
│   ├── state.js         世界模型、队伍面板、事件日志
│   ├── human.js         类人节奏与聊天/移动预算
│   ├── scheduler.js     分阶段优先级调度
│   ├── policies.js      白/黑/黑幕的策略提案
│   ├── core.js          AiRuntime：轮询、调度、执行与角色同步
│   ├── brain.js         阶段计划、话术与会议建议转计划
│   ├── evidence.js      证据/命题/照片规范化与可信度
│   ├── meeting.js       会议推理、矛盾、追问与投票建议
│   ├── prompts.js       分层上下文与系统提示
│   ├── mcp.js           MCP stdio 服务与工具
│   ├── spatial-registry.js 语义点与自定义坐标校验
│   ├── resource-broker.js 受控 AI 间的短时软租约
│   ├── task-orchestrator.js 异步任务、后台等待与失效恢复
│   ├── trace-ledger.js 自己的公开证据时间槽
│   ├── alibi-planner.js 白色角色不在场证明行为
│   ├── auto-mission.js 测试局无受支持任务时随机补发
│   ├── auto-round.js 自动整局策略配置与进度跟踪
│   ├── agent-middleware.js 外部计划服务装配与心率
│   └── cli.js           dttool 命令与中间层 HTTP 服务
└── tests/               Node.js 纯逻辑与 HTTP 接口测试
```

## 先决条件

- Node.js 20 或更新版本；运行时没有 npm 依赖。
- 已构建并部署本工作树的 `DT_Tools.dll`，游戏内 `WebConsole` 已启用。
- 模组 `WebConsole` 默认端口 `19450`；中间层默认端口 `3170`。`AiRuntime` 通过 `AI_PLAYER_MOD_URL`（或 `serve --url`）连接模组。
- 房主大厅中至少有一个空余座位与出生点；AI 使用名额受房间容量、`StartPosList.Count`、`MaxAiPlayers` 和 16 个座位共同限制。

## 测试环境

- 工作区隔离测试副本位于 `.tmps/dt-ai-client/game`，不是 `.tmps/game-copy`；该目录不是 Git 分支或工作树。副本通过 Goldberg、`UserData` 和 `ClientIsolation` 与正式安装隔离。
- 测试副本已升级到游戏 `0.2.6`，与 Steam 正式副本游戏文件哈希一致。升级前 115 个文件备份在 `.tmps/dt-ai-client/backup-pre-026-20261231-220838`。
- 测试副本当前部署无 AI 功能的 `DT_Tools 0.2.6.2`，路径 `game/BepInEx/plugins/00_DT_Tools/DT_Tools.dll`，SHA-256 为 `F6B3FF9C20EB36E4A19C901D56B0F257E362A55218A4A9086FCE8B90FF4079DE`。该构建不含 `AiPlayers` 类型或 AI HTTP 接口，当前不能用于注册 AI。
- 测试副本使用 WebConsole `29450`、WebSocket `29451`、MCP `29452`。AI 模组迁移到 0.2.6 后，中间层使用以下命令连接测试副本：

```bash
cd ai-player
node bin/dttool.js serve --url http://127.0.0.1:29450
```

- 当前 AI 分支仍按 `0.2.5.1` 构建，直接改用 `0.2.6` 程序集时无法编译；独立兼容分支 `fix/0.2.6-compat@cd061a0` 虽可对 `0.2.6` 构建，但不含 AI 玩家代码。
- 副本的隔离机制、启动命令、日志路径和重置方法位于 `.tmps/dt-ai-client/README.md`。

## 启动

构建模组：

```bash
dotnet build src/DT_Tools.csproj -c Release -p:SkipWebUIBuild=true --nologo
```

部署 `src/bin/Release/netstandard2.1/DT_Tools.dll` 后重启游戏，由房主进入大厅。启动中间层：

```bash
cd ai-player
node bin/dttool.js serve
```

默认监听 `127.0.0.1:3170`，连接 `http://127.0.0.1:19450` 的模组。修改监听地址或模组地址：

```bash
AI_PLAYER_PORT=3170 AI_PLAYER_MOD_URL=http://127.0.0.1:19450 node bin/dttool.js serve
```

默认会向模组发送控制器心跳，并在退出时调用安全停机保留游戏内 AI 会话。需要让新任务编排器自动驱动已排队任务时设置 `AI_PLAYER_AUTODRIVE=1`；同时允许白色 AI 在空闲时自动排队不在场证明行为时设置 `AI_PLAYER_AUTO_ALIBI=1`。

测试局需要自动随机补发当前受支持的任务，并压缩中间层决策等待时，使用：

```bash
cd ai-player
AI_PLAYER_FAST_TEST=1 AI_PLAYER_AUTO_TEST_MISSIONS=1 node bin/dttool.js serve --url http://127.0.0.1:19450
```

`AI_PLAYER_FAST_TEST=1` 只调整中间层轮询、移动重规划间隔和外部冷却，不修改角色速度，也不绕过模组的交互锁与服务端状态。`AI_PLAYER_AUTO_TEST_MISSIONS=1` 只在生存阶段且没有当前可执行的受支持任务时，从 `taskCoverage().auto` 中按实时设备状态筛选，再随机调用 `givemission` 补发一个任务。当前受支持集合为 `2, 3, 4, 10, 11, 12, 13, 15, 17, 18, 20, 23, 25, 26, 27, 28, 30, 35, 36, 37`。

自动任务执行失败后会切换同一设备的其他接近点，再尝试备用设备；同类设备中存在明确标注当前任务类型的实例时，优先使用这些实例。经过门时分别使用进入侧和离开侧接近点，避免直线跨墙；相邻门交互区重叠时优先选择远离其他设备接近点的站位。阶段切换瞬间的 `transitioning` 拒绝会以短间隔重试。物理移动停滞但距目标不超过 64px 时继续由原版交互提示决定是否可交互。

## 自动整局

`auto-round` 会确保目标假人存在，设置自动任务策略并持续跟踪到本局结束。它不需要 Agent 逐步调用移动、开门或交互：

```bash
cd ai-player
AI_PLAYER_URL=http://127.0.0.1:3170 node bin/dttool.js auto-round ai-1 --max-seconds 900
```

脚本把大厅阶段交给假人自动准备，开局后由 `AutoMissionDispatcher` 在无受支持任务时补发任务，由运行时策略自动规划并执行。进度和任务清除写入 `serve` 日志。`--once` 只执行注册检查与策略设置；`--no-register` 禁止自动创建假人。

## 注册与基本操作

以下命令默认把 `AI_PLAYER_URL` 指向中间层 `http://127.0.0.1:3170`。`register` 默认同时通知模组创建游戏内合成玩家，并建立本地会话；`--local` 只建立本地会话。

```bash
node bin/dttool.js register ai-1 --name 小蓝 --character 101
node bin/dttool.js observe ai-1 --prompt --json
node bin/dttool.js plan ai-1 --plan '{"id":"p1","priority":600,"phase":"trial","steps":[{"t":"say","text":"请投 2 号"}]}'
node bin/dttool.js meeting ai-1 --question vote
node bin/dttool.js act ai-1 --intent '{"t":"vote","data":{"targetId":"2"}}'
node bin/dttool.js act ai-1 --photo '{"time":600}'
node bin/dttool.js remove ai-1
```

注册的 `aiId` 只接受字母、数字、下划线、点、冒号和短横线，长度 1–32。`remove` 只在大厅或结算阶段执行；对局中移除会改变存活人数和结算。

## LLM 工作流

1. 用 `observe` 或 `prompt` 取当前 AI 的合法视图（自身、可见玩家、已知线索、公开陈述、尸体、照片、命题、投票与阶段）。
2. 用 `plan` 提交计划 DSL。计划支持 `moveTo`、`stop`、`interact`、`tablet`、`attack`、`useSkill`、`carryCorpse`、`putCorpse`、`report`、`discover`、`destroyEvidence`、`say`、`emote`、`photo`、`proposition`、`vote`、`ready`、`pick`、`wait`，并可用 `goto`、`if`、`repeat` 等控制步骤。
3. 进入会议后，先调用 `meeting` 生成证据/陈述/照片/命题驱动的推理报告，再通过 `act`、`say`、`proposition`、`photo`、`vote` 执行。
4. 需要立即抢占时用 `act`；计划以同一 `id` 重发是幂等的。

`meeting` 默认使用原版 0.2.6 规则。0.2.6 原版仍未使用 `Candidate.ExtendVote` 实现第二轮投票；仅当调用方明确传入 `rules.secondVote=true`（对应其他规则模组）时，才生成第二轮预案。

## 照片与命题

- 旧的 `jpegBase64` 上传与 ASCII 证据卡已移除。侦探阶段 `photo`：无 `time`/`time=0` 渲染当前视野；`time>0` 只接受该 AI 合法且非丢失的过去帧，`forge:true` 仅 Black 在合法过去帧生成伪造剪影。照片存入本地相册（负 `shotId`，记录 `recordTime/forged`）；会议讨论阶段用负数 `photoId/shotId` 提交。尚未实机验证。
- 当前照片实现依赖 0.2.6 已删除的 `PlayerLight`、`Player.Light` 和 `DeviceManager.InitialStates`，对 0.2.6 无法编译；0.2.6 的 `PhotoManager.CanEnterPhotoMode` 还要求侦探阶段 `Timeline.Unlocked`。
- 命题是否被接受由游戏服务端判定（`SubmitProposition` 的本人 / 黑方 / `ClueExists` 规则与 `OnPerjury`）；模组与中间层不再预先做“内容是否为真”的硬拒绝。真实线索列表与伪造命题的独立通道仍在返工中。
- 照片的 `recordTime=0` 表示时间未知；游戏在 `RecordTime` 不存在对应时间线帧时会把它归零。
- 当前 AI 代码要求在存活/调查阶段发送公开文字前先占用 `ChatDevice`（发信机）：先用 `interact` 且 `kind=claimTransmitter`，再用 `say` 的 `public` 频道；黑方无线电用 `channel=team`。0.2.6 原版服务端已经允许存活玩家在生存/调查阶段发送普通场聊，当前 AI 发送路径尚未迁移。

## 视野与平板

- `S_MOVE` 虽然广播给全体存活玩家，但状态里的 `players` 会按该 AI 的合法观察过滤：不可见玩家的 `pos` 为 null、`visible=false`。当前 0.2.5.1 实现中亮区取该 AI 位置的正交相机矩形，暗区取约 234 的玩家光半径；0.2.6 已改为 `RoomLights`/`MapManager.SetRoomPower` 与 `ViewDarkness`，该观察规则尚未迁移。
- 黑/黑幕在 `Lobby`/`Survive`/`Detective` 阶段可用 `tablet` 意图开合平板；存活且打开时 `tablet.seeAll=true`，此时可看全部存活、非旁观者位置（含隐藏者）。`Trial` 强制关闭且不暴露全图位置。
- 平板打开时，如果 AI 手为空且未抱尸，模组发 `C_MODIFY_PLAYER{ChangeHandItem=4001}`，使其他人能看到平板；手持其他物品时不覆盖。关闭时若仍为 4001 则发 -1。
- `sabotage` 列表保存该 AI 实际收到的 `S_SABOTAGE_MISSION` 活跃项（设备/任务类型/位置）；不会从房主真值补发。黑幕的武器位置由此获得。

## 按键与导航

- `press` 的 E/Q 当前目标由 `AiPromptScope` 复用原版 `DeviceManager.SearchInteractDevice` 与各设备提示方法选择：同步调用期间临时切换 `PlayerManager.MyPlayer` 与 `GameManagerEX` 的只读快照字段，结束后恢复；无提示或显式目标不通过原版矩形/交互校验时拒绝。0.2.6 的选择流程新增大厅电梯候选、无平板扫描锁定分支与断电提示拒绝，并移除 `TimelineSilhouette.Active` 候选。
- `GET /api/ai/nav?aiId=` 返回该 AI 的导航图快照（格子、普通门/拉杆定时门/传送拉杆/Warp/柜子边与不可用边）；门接近点读取 `DoorData.Interacts`，其他设备读取客户端 `DeviceBase.Rects`。`ai-player/src/nav.js` 提供最快/避留痕/多留痕/避免目击成本规划，输出 `moveTo`/`press`/`wait` 步骤。
- 模组按客户端物理替身在共享 `Physics2D` 中移动，细网格会绕过家具/设备碰撞体；已打开的普通门和拉杆门会动态加入寻路图，跨门路段不会被细网格结果丢弃。最后一个航点减速到 2 像素内后再允许后续交互。
- 自动任务会为同一任务类型保留可达设备备选，并在首选设备无路时改用可达设备；补发的新 `moveTo` 若覆盖旧移动，旧回执只标记为 `superseded`，不会误判当前任务失败。

## 中间层 HTTP 接口

`dttool serve` 暴露以下接口，均无鉴权，只监听本机回环地址：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 服务与运行状态 |
| GET | `/api/status` | 运行时、AI、计划与回执摘要；`?aiId=` 可带单个 AI |
| GET/POST | `/api/ais` | 列出 AI / 注册 AI（默认通知模组创建） |
| DELETE | `/api/ais/:id` | 通知模组移除并删除本地会话 |
| GET | `/api/ais/:id/observe` | 单个 AI 的观察视图 |
| POST | `/api/ais/:id/plan` | 编译并入队计划 DSL |
| POST | `/api/ais/:id/cancel` | 取消计划 |
| POST | `/api/ais/:id/act` | 立即执行意图、计划、暂停/恢复或控制 |
| POST | `/api/ais/:id/intent`、`/intents` | 提交单条/批量低级意图 |
| POST | `/api/ais/:id/meeting` | 会议推理报告 |
| POST | `/api/control` | 运行时控制 |
| POST | `/api/ais/:id/goal`、`/policy`、`/decision`、`/interrupt` | Agent 高层目标、策略、决策与中断 |
| GET/POST | `/api/middleware/points` | 空间点查询与经模组校验的自定义坐标 |
| GET/POST | `/api/middleware/tasks` | 异步任务查询与添加；`/tick`、`/event`、`/execute` 驱动 |
| GET | `/api/middleware/resources` | 受控 AI 软租约 |
| POST | `/api/middleware/alibi/plan`、`/queue` | 不在场证明候选与入队 |
| GET | `/api/middleware/status` | 计划服务综合快照 |
| GET | `/api/middleware/status` 的 `autoMission` | 受支持任务、等待确认状态与派发统计 |

## MCP 接入

把 MCP 客户端配置成以 stdio 启动：

```json
{
  "mcpServers": {
    "dt-ai-player": {
      "command": "node",
      "args": ["ai-player/bin/dttool.js", "mcp"],
      "env": { "AI_PLAYER_URL": "http://127.0.0.1:3170" }
    }
  }
}
```

工作目录需要指向仓库根，或把 `args[0]` 换成实际脚本路径。MCP 使用换行分隔的 JSON-RPC 2.0 消息。工具：

高层入口：`dttool_observe`、`dttool_set_goal`、`dttool_set_policy`、`dttool_submit_points`、`dttool_answer_decision`、`dttool_interrupt`。原有注册、会议、发言、投票等工具继续兼容。

## 模组接口

模组在 WebConsole 上注册（默认 `19450`）：

- `GET /api/ai/state?since=N&aiId=...`
- `GET /api/ai/events?since=N&aiId=...`
- `GET /api/ai/meta`
- `GET /api/ai/photo?aiId=...&photoId=...`
- `GET /api/ai/nav?aiId=...`
- `GET /api/ai/timeline?aiId=...&time=...`
- `POST /api/ai/validate-point`
- `POST /api/ai/control`：`add`、`remove`、`removeAll`、`pause`、`resume`、`stop`、`heartbeat`、`safehold`
- `POST /api/ai/intent`：单条 `{aiId,t,data}` 或 `{aiId,intents:[...]}`

状态中的 `phase` 使用 `lobby/survive/detective/trial/ended`，`phaseRaw` 保留 `EGameState` 原名。`ais[].team`、`trial`、`corpses`、`statements`、`photos`、`propositions`、`votes` 都属于该 AI 的合法观察面。

## 测试

```bash
# 模组构建
dotnet build src/DT_Tools.csproj -c Release -p:SkipWebUIBuild=true --nologo

# C# 纯逻辑测试（测试项目禁用 apphost，避免 Windows 0xc0000142）
dotnet run --project tests/AiPlayers.Tests/AiPlayers.Tests.csproj -c Release --nologo

# 中间层测试
cd ai-player
node --test
```

若当前 Node.js 环境的测试子进程隔离不可用，可加 `--test-isolation=none`。

## 已知限制

- 合成玩家不是独立客户端进程；抓拍由房主端离屏相机在 AI 公开位置渲染当前/过去帧。URP 离屏渲染、过去视 staging、伪造剪影与镜头裁剪框仍需在真实对局中验证。
- 当前 AI 分支仍为 `0.2.5.1`；Steam 正式副本和 `.tmps/dt-ai-client` 测试副本已为 `0.2.6`，但测试副本部署的 `DT_Tools 0.2.6.2` 不含 AI，兼容代码位于未合并的 `fix/0.2.6-compat` 分支。
- 0.2.6 原版仍没有“二次投票”；`Candidate.ExtendVote` 仍未被投票流程使用。会议模块只提供规则前瞻，模组不会制造原版不存在的第二轮。
- 时间线擦除在 0.2.6 已整体删除；当前 `eraseSilhouette`、`EraseStack` 字段、`EvTimelineErase` 和 `disruptTimeline` 尚未清理。
- 0.2.6 设备产物处理会在断电时暂停，Nintendo 开始与 Warp 交互会被拒绝，`WarpTrick` 也会被拒绝；当前任务等待与策略尚未接入这些条件。
- 异步任务、资源软租约和不在场证明已有纯逻辑测试；升级前的 `0.2.5.1` 测试副本已完成 2 AI 与 5 Dummy 的阶段测试并观察到任务 `#2/#10/#28` 清除，整局尚未完成；升级后的 `0.2.6` 测试副本尚未启动。
- 未实现 `C_DEADLY_TRICK` 陷阱、`C_HAND_WEAPON` 交刀和裁判屏占屏操作；`interact` 的动态设备包覆盖常见交互，特殊设备以游戏服务端校验为准。
- 未实现主机迁移处理；迁移前应在大厅移除 AI。AI 对局中被踢出或离房时，运行时会在下一 Tick 清理会话。
- AI 只在大厅或结算阶段允许移除；对局中不允许 `remove/removeAll`。
- `auto-round` 会设置 `autoReady:true`，由中间层在大厅发送 `ready`；房主仍需在游戏界面点击开始对局。
- `auto-round` 能自动配置假人并持续完成任务；它不代替房主点击开始按钮。
- 照片的相册、胶片、提交次数与令牌仍适用服务端预算规则；本地抓拍状态见 `localPhotos` / `ownPhotos`；`photoFilm`、`canCapturePhoto`、`canSubmitPhoto` 在 `gates` 中下发。
