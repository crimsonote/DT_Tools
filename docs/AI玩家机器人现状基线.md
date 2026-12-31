# AI 玩家机器人代码库现状基线

本文档记录当前工作树中 Deadly Trick AI 玩家相关实现的事实状态，覆盖与需求直接相关的分层、类与接口、DTO、协议、原版机制、任务目录、测试和已知限制。新接手任务的 Agent 可据此确定改动位置、输入输出、约束和验收边界，不需要先查阅未列入本文档的游戏架构材料。文档不包含设计建议或实施路线。

## 1. 仓库、兼容分支与工作区测试副本

### 1.1 AI 开发分支

- 当前工作树分支：`feat/ai-player-bridge`。
- 当前 `HEAD`：`e51d732`。
- 当前工作树中的 AI 实现按游戏 `0.2.5.1` 构建，`src/DT_Tools.csproj` 版本为 `0.2.5.1`。
- 当前工作树存在未提交修改和未跟踪文件。AI 玩家功能主要位于 `src/Game/AiPlayers/`、`src/WebConsole/Api/AiApi.cs`、`ai-player/`、`tests/AiPlayers.Tests/` 和 `docs/AI玩家中间层.md`。
- `src/Plugin.cs`、`src/WebConsole/HttpServer.cs`、`src/WebConsole/WebConsole.cs`、`STRUCTURE.md`、`.gitignore` 包含接入 AI 玩家接口所需的本地修改。
- 当前工作树默认引用的 `Managed/Assembly-CSharp.dll` 是 `0.2.5.1` 版本，长度 `4,033,536` 字节，SHA-256 为 `A44C306BFD6ADFBE8147EE405D64B21D3DA0D5E20698F7C9E0A9BE7BB61301D9`。

### 1.2 0.2.6 兼容分支

- 独立工作树 `.tmps/wt-dt-026` 检出于分支 `fix/0.2.6-compat`，当前 `HEAD` 为 `cd061a0`，在 `e51d732` 之上包含 5 个提交：0.2.6 适配、BanBoard/BanBypass、`SabotageButtonUnlock` 三参签名修复、`givedrink` 别名补充、选角界面就绪后再发自动选角包。
- 该分支换入了游戏 `0.2.6` 的 `Managed` 程序集，并针对 Steam 最新 `0.2.6` 小修构建通过，结果为 `0 警告、0 错误`；该分支不包含 AI 玩家实现。
- `fix/0.2.6-compat` 尚未并入 `feat/ai-player-bridge`。AI 分支直接改用 Steam 最新游戏程序集构建时，`AiPhotoCapture.cs` 与 `AiPastPhotoRenderer.cs` 因 `PlayerLight` 缺失产生 2 个编译错误；签名扫描还发现 `Player.Light`、`DeviceManager.InitialStates` 和 `GameRoom.EraseSlotLimit` 等 0.2.6 失效引用。
- 独立工作树 `.tmps/wt-hs-026-deployed` 检出于 HideAndSeek 分支 `fix/0.2.6-deployed`，当前 `HEAD` 为 `71110ee`。该分支完成 HideAndSeek 的 0.2.6 广播、白胜结算、手术室门自动开启、提灯和绑定命令更新；它不属于 DT_Tools 或 AI 中间层。
- 本文档更新时（`2026-12-31 22:10`），Steam 正式副本运行一个启动于 `21:53:43` 的 `DeadlyTrick` 进程；其 `LogOutput.log` 显示加载 `DT_Tools 0.2.6.2`、`HideAndSeek 1.5.1` 和 `ClueDetail 0.1.0`。正式副本不是隔离测试副本。

### 1.3 工作区隔离测试副本

- 当前隔离测试游戏副本位于 `.tmps/dt-ai-client/game`，不是 `.tmps/game-copy`，也不是 Git 工作树或 Git 分支。
- 该副本使用 Goldberg Steam 模拟、独立 `UserData` 目录和 `ClientIsolation` 插件，不连接正式 Steam 账户，也不读写正式安装的存档与设置。
- 测试副本的 WebConsole、WebSocket 和 MCP 端口分别为 `29450`、`29451`、`29452`，与正式安装的 `19450/19451/19452` 错开。
- 测试副本已升级到游戏 `0.2.6`，`Assembly-CSharp.dll` 长度 `4,157,952` 字节，SHA-256 为 `F97CB763D435937A6A9DA32735513CE8D31EB6E71C854A92998EC7D199D16C01`，与 Steam 正式副本一致。
- 升级复制了 26 个替换文件和 43 个新增资源包，移除了 17 个 0.2.5 旧资源包。升级前 115 个文件保存在 `.tmps/dt-ai-client/backup-pre-026-20261231-220838`。
- 游戏资产核对通过：测试副本与正式副本的 270 个非用户游戏文件哈希一致，差异数为 0。
- Goldberg `steam_api64.dll`、`steam_settings`、`GSE Saves`、`UserData`、BepInEx 配置和 `ClientIsolation.dll` 均保持升级前内容。
- 测试副本部署 `DT_Tools 0.2.6.2`，路径 `game/BepInEx/plugins/00_DT_Tools/DT_Tools.dll`，SHA-256 为 `F6B3FF9C20EB36E4A19C901D56B0F257E362A55218A4A9086FCE8B90FF4079DE`。该兼容构建不包含 `AiPlayers` 类型或 AI HTTP 接口，当前副本只承担 0.2.6 兼容测试。
- 测试副本同步部署 `HideAndSeek 1.5.1`，SHA-256 为 `0FB41C2F01BDE96304D8C0D2A6A240BB771E0DAD0CA9BEC27AD5F535AE3ABF8D`；`ClueDetail 0.1.0`，SHA-256 为 `69C584831E6A55043A4006F563B61B96F96768FF68EF6043E53EA4FD7430DFD1`；WebUI 与旧依赖清单文件同步到当前正式副本版本。
- 本文档更新时，测试副本没有游戏进程，中间层也未运行，端口 `3170`、`29450` 无监听。升级后尚未启动测试副本。
- 隔离副本的启动方式、端口、配置和重置说明位于 `.tmps/dt-ai-client/README.md`。

## 2. 总体结构

| 层 | 位置 | 当前职责 |
| --- | --- | --- |
| 游戏内模组层 | `src/Game/AiPlayers/` | 创建合成正常玩家会话、过滤观察、执行物理移动、原版提示交互、拍照、投票、发言、使用技能和意图队列 |
| 模组 HTTP 层 | `src/WebConsole/Api/AiApi.cs` | 暴露 AI 状态、事件、导航图、点位校验、控制与意图接口 |
| 外部控制核心 | `ai-player/src/core.js`、`state.js`、`scheduler.js`、`policies.js`、`human.js` | 轮询状态、维护每 AI 独立视图、类人节奏、策略提案、调度、回执与重连 |
| 任务与协调 | `task-orchestrator.js`、`resource-broker.js`、`tasks.js`、`mission-adapters.js`、`auto-mission.js`、`auto-round.js` | 异步任务、等待条件、软租约、任务目录、搬运与序列任务、测试局任务补发、自动整局跟踪 |
| 证据与会议 | `evidence.js`、`meeting.js`、`trace-ledger.js`、`alibi-planner.js` | 证据规范化、可信度、矛盾、嫌疑评分、投票建议、不在场证明与公开痕迹账本 |
| Agent 接口 | `cli.js`、`mcp.js`、`prompts.js`、`agent-middleware.js` | HTTP/CLI/MCP 接口、高层目标与策略、分层提示上下文、token 预算和安全停机 |

模组不引用 Node 程序，Node 程序不引用游戏程序集。两边通过本机 HTTP 通信。

## 3. 游戏内模组层

### 3.1 合成玩家

`AiSession.cs` 通过 `HostPeerSession`、`ObjectUtils.CreatePlayer` 和 `GameRoom.Players.Add` 创建非 Dummy 玩家。

- 合成玩家进入服务端常规玩家列表、准备判定、存活人数、投票完成判定和结算。
- 创建条件包括：房主身份、`GameRoom` 存在、房间处于 `Lobby`、未处于阶段迁移、未超 `MaxAiPlayers`、房间容量未满、地图出生点数足够、存在空闲座位、昵称合法且不重名。
- `AiId` 合法字符为字母、数字、下划线、点、冒号和短横线，长度 `1-32`。
- 创建时会分配合成 `CSteamID`，向房间补发公开玩家、准备状态和房主信息，并更新 roster。
- AI 只能在 `Lobby` 或 `TotalResult` 阶段移除。对局中 `remove/removeAll` 被拒绝。
- `AiSession` 的映射保存在静态内存字典中，不写磁盘。
- 游戏进程重启后，已创建的合成玩家会话不会恢复；外部 `dt-agentd` 进程重启时，游戏内会话可以保留。

### 3.2 观察过滤

`AiSink` 接收该合成玩家作为普通客户端收到的服务包，`AiHub` 按玩家维度保存状态和事件。`AiApi` 返回给外部程序的是每个 AI 自己的观察面，不是房主全局真值。

当前已明确的观察规则：

| 数据 | 当前处理 |
| --- | --- |
| 其他玩家位置 | `S_MOVE` 虽为广播包，但 Snapshot 只对该 AI 合法可见的玩家返回位置；不可见玩家为 `visible=false`、`pos=null` |
| 亮区与暗区 | 当前 AI 代码仍使用 0.2.5 规则：亮区以 AI 自身位置为中心使用相机正交矩形，暗区使用约 `234` 的玩家光半径。0.2.6 已删除 `PlayerLight` 和 `Player.Light`，改用 `RoomLights`、`MapManager.SetRoomPower` 与 `GameManagerEX.ViewDarkness`，该观察实现尚未迁移 |
| 黑方与黑幕全图 | 仅存活、平板打开且阶段为 `Lobby/Survive/Detective` 时 `seeAll=true`，可看到全部存活非旁观者位置，包括 `Hide` 状态玩家 |
| 死亡与尸体 | `S_CORPSE_META` 不把 `DeadTime/ReporterId/BlackId/DeadPos` 等真值直接写入观察；公开时间线来自扫描窗口 |
| 时间线 | 当前 `AiTimelineRules` 按 0.2.4/0.2.5 的 `TimelineManager.Rebuild` 计算可见、丢失和由击杀相邻规则产生的移除帧；未报告击杀的隐藏窗口不向观察面暴露凶手与攻击时间。0.2.6 保留隐藏和丢失帧，但删除用户擦除系统，当前擦除帧接口已无服务端语义 |
| 照片 | `Preload=true` 的预载字节不进入可见照片；正式提交后的照片才进入 `photos` 与照片接口 |
| 设备线索 | `S_ADD_CLUE/S_REMOVE_CLUE` 只作为气泡变化信号；线索内容来自 `S_SCAN_DEVICE` 或 `S_ADD_MY_CLUES` |
| 设备扫描结果 | `S_SCAN_DEVICE` 不携带 `DeviceId`，模组按扫描请求上下文配对设备编号 |
| 黑方通知 | `S_NOTIFY_BLACK` 只在对应 AI 自身存活时进入该 AI 的视角 |
| 地图设备 | `S_CURRENT_MAP` 仅在该 AI 的合法客户端角色收到该包时写入观察 |
| 破坏任务 | `sabotage` 列表只保存该 AI 实际收到的 `S_SABOTAGE_MISSION` 项 |

`AiStateEntry` 当前包含 `self`、`team`、`trial`、`players`、`clues`、`devices`、`corpses`、`statements`、`photos`、`localPhotos`、`ownPhotos`、`propositions`、`votes`、`footsteps`、`gates`、`mission`、`tablet`、`sabotage`、`pick`。

### 3.3 配置默认值

`AiPlayersConfig` 当前编译默认值：

| 配置 | 默认值 |
| --- | --- |
| `Enabled` | `true` |
| `SpeedFactor` | `0.94` |
| `SpeedJitter` | `0.04` |
| `InteractGapSeconds` | `0.55` |
| `ReactionJitterSeconds` | `0.35` |
| `AutoCompletePacket` | `true` |
| `AutoPickCharacter` | `false` |
| `AutoPickRandom` | `true` |
| `MaxAiPlayers` | `8` |
| `EventCapacity` | `8000` |
| `UseClientEntity` | `true` |
| `ExecutionMode` | `Faithful` |
| `ControllerLeaseSeconds` | `15` |
| `PointClearanceRadius` | `36` |

`.cfg` 文件位于测试副本的用户配置目录；运行时修改会改变当前进程配置，不改变编译默认值。

### 3.4 意图与动作

模组 `AiRuntime` 当前处理的意图名称包括：

`moveTo`、`wait`、`stop`、`say`、`emote`、`tablet`、`press`、`ready`、`pickCharacter`、`pick`、`interact`、`repairFusebox`、`repair`、`report`、`discover`、`scan`、`dropItem`、`carryCorpse`、`putCorpse`、`destroyEvidence`、`eraseSilhouette`、`attack`、`useSkill`、`vote`、`skip`、`photo`、`screenPhoto`、`screenStatement`、`screenTime`、`proposition`。

`eraseSilhouette` 仍存在于当前模组意图表和 `AiProtocol.EvTimelineErase` 中，但 0.2.6 的 `HostPacketHandler.Handle_C_TIMELINE_ERASE` 已为空实现，该意图在新版游戏中不会产生擦除结果。

Node 层的通用白名单 `INTENT_ACTIONS` 为：

`moveTo`、`stop`、`interact`、`press`、`tablet`、`attack`、`useSkill`、`carryCorpse`、`putCorpse`、`report`、`discover`、`destroyEvidence`、`dropItem`、`say`、`emote`、`photo`、`proposition`、`vote`、`ready`、`pick`、`wait`。

常用语义动作经 `interact.kind` 进入模组：

- `repairFusebox`：白方、电箱处于损坏状态、等待 10 秒后发送修复包。
- `sabotageFusebox`：黑方、电箱处于工作状态时发送破坏包。
- `claimTransmitter`：占用 `ChatDevice`；当前 AI 代码在生存/调查阶段发送 `channel=public` 文字前仍要求先占用该设备。0.2.6 服务端已允许存活玩家在生存/调查阶段直接发送 `NormalChat`，`ChatDevice` 主要承载 `DeviceChat` 留档；当前 AI 发送路径尚未迁移。
- `collectEvidence` / `scan`：发送扫描请求；设备扫描使用 `SchedulePendingPress` 延迟 2 秒。
- `acquireWeapon`：白方从军械库取武器。
- `selectBlack`：黑幕从军械库取黑方武器。
- `observe` / `identify`：在目标层记录为观察动作，不额外发送服务端包。

阶段白名单：

- `Trial` 允许：`say`、`vote`、`proposition`、`photo`、`wait`。
- `Lobby` 允许：`pick`、`ready`、`say`、`emote`、`wait`、`moveTo`、`stop`、`press`、`photo`、`tablet`。
- `Survive/Detective` 不允许 `vote`、`ready`、`pick`、`proposition`。

行为约束：

- `press` 的 `key` 只接受 `E/Q`。
- 显式 `targetId` 必须等于原版靠近提示当前选中的设备。
- `AiPromptScope` 调用原版 `DeviceManager.SearchInteractDevice` 与设备提示方法校验交互，不满足提示、矩形、交互锁或角色条件时拒绝。
- 设备 `index` 当前传送到 Storage、Cancer 和 Mushroom 包；`color` 传送到 Miner。
- 当前 `say` 文本上限 240 字；当前 AI 实现仍要求生存/调查阶段的公开文字先占用 `ChatDevice`。0.2.6 原版规则以 `NormalChat` 允许存活玩家场聊，死亡玩家只能发送给非 Dummy 死亡玩家（含发送者）。
- 黑方无线电通道为 `team`；白方调用 `team` 通道被拒绝。
- `dropItem` 发送 `C_DROP_ITEM`，通常生成带原 `MissionType` 的 `ItemHolder`；0.2.6 对数据 ID `4003` 会在落点生成 `ItemHolder` 前转换为 `4002`。
- `carryCorpse` 发送 `C_CARRY_CORPSE`；当前仅 `Black` 允许，`Dark/White` 被拒绝。
- `putCorpse` 在携带尸体状态下发送放置请求。
- `destroyEvidence` 校验该 AI 观察到了可破坏线索，并校验 `CanDestroyEvidence`、冷却、当前玩家状态和目标类型。
- `attack` 发送 `C_KILL_PLAYER`；`useSkill` 发送技能请求。
- `vote` / `skip` 通过 `C_HANDLE_TRIAL` 映射。
- `pick` 在大厅走 `C_MODIFY_PLAYER`，在选角阶段走 `C_PICK_CHARACTER`。
- `ready` 发送 `C_READY`；`self.ready` 已加入模块状态和 Node 状态解析，当前策略在 `self.ready=true` 后不重复发送准备。

当前明确的交互缺口：

- `Fusebox` 的 `E` 修复读条由 `repairFusebox` 实现，`press E` 直接拒绝。
- `Vent` 的 `Q` 交互未实现。
- `Mirror` 是自动交互设备，`press E` 明确拒绝。
- `Armory` 的 `Q` 黑幕取刀由 `interact.kind=selectBlack` 表达，通用 `press Q` 未实现。
- 未实现 `C_DEADLY_TRICK`、`C_HAND_WEAPON` 和裁判屏占屏操作。

### 3.5 类人节奏和延时

模组侧：

- 移动速度上限为角色当前 `Speed` 乘以 `SpeedFactor`，再加每 AI 固定的 `SpeedJitter`。
- 非自动交互最短间隔为 `InteractGapSeconds=0.55`，不低于原版 `InteractLock=0.5`。
- 每个 AI 创建时分配固定的反应抖动。
- `AiInteractionTiming.MorseCompletionDelay` 返回 `5.0-15.0` 秒均匀随机，平均 `10` 秒。任务 37 从开始交互到提交的延迟由该值决定。
- 手术任务 1 在 `Faithful` 模式拒绝直接发送清除或提交包；只有 `FastLocal` 允许绕过客户端小游戏表达。

Node 侧 `HumanPacer` 默认配置：

| 行为 | 延迟范围（毫秒） |
| --- | --- |
| `move` | `120-320` |
| `interact` | `220-650` |
| `say` | `500-1600` |
| `vote` | `1800-5200` |
| `photo` | `450-1300` |
| `decision` | `180-750` |
| `emote` | `200-700` |
| `proposition` | `900-2600` |

`HumanPacer` 同时维护行为冷却、每 60 秒最多 4 条聊天、聊天最小间隔 1200 毫秒、新事件反应延迟 `250-1400` 毫秒，以及不超过角色速度的移动容差。

### 3.6 移动与导航

当前实现由两层组成：

1. `AiPhysicalNavigator` + `AiFineGrid`：使用真实 `Player` 碰撞体与 `Physics2D` 构建整图 `16px` 净空网格，一次规划跨房间完整路线。
2. `AiClientEntity` + `Rigidbody2D`：移动时给物理替身设置速度，由 Unity 物理求解碰撞，再根据实际位置发送 `C_MOVE`。

当前几何约束：

- 角色碰撞盒由真实 `Collider.bounds` 加总 `4px` 安全边得到。
- 每个净空格要求角色碰撞盒覆盖整格后无阻挡物。
- 门附近按 `Door.DeviceState` 变化局部重算净空图。
- 每个航点使用完整角色净空盒做连续 `BoxCast`；终点额外做站立重叠检查。
- 起点搜索半径 4 格，目标候选半径 4 格，目标候选上限 16 个。
- 运动以 2 像素半径切换到下一路径节点；最终位置按 `ArriveTolerance=150` 与服务端确认位置校验。
- 移动停滞 2 秒后允许物理重规划一次；仍失败则返回 `blocked` 并发送停止。

`AiNavGraph` 输出给 Node 的全局导航图包含：

- `walk`：同房间值、可通行粗格之间的四邻边。
- `door`：普通门双向边，包含门状态、两侧接近点和 `action=move|press:E`。
- `operatingDoor`：操作拉杆到目标门的边，带 5 秒开启窗口和直线下界耗时。
- `leverTeleport`：同 `LeverType` 的另一根拉杆。
- `warp`：传送设备边。
- `cabinet`：角色符合条件时的柜子配对传送边。
- `portal`：kind 保留，当前未生成边。

导航图限制已写入 `/api/ai/nav` 的 `limitations`：

- 不同房间值之间不存在直接 `walk` 边。
- 没有 Door、Warp、Cabinet 等设备的开放跨房间通道不会生成 walk 边。
- 门两侧房间优先使用原版 `DoorData.Positions`，无法确认时不猜测。
- OperatingDoor 的 `costSeconds` 是直线下界，不保证 5 秒窗口内实际到达。
- 未确认的交互点只进入 `interactions`，不进入可执行边。

`AiApproachGeometry` 从设备实际交互矩形生成可站立接近点：

- 对每个矩形在 `2×2` 到 `15×15` 的采样网格内取点；列数/行数由矩形跨度按 `16px` 目标间距计算后夹紧。
- 每个采样点经过角色碰撞盒和碰撞层校验。
- 使用最远点采样保留最多 8 个覆盖矩形不同区域的点。
- 全部采样失败时返回空列表，不回退到设备中心或矩形中心。

`AiPhysicalNavigator.TryFindPath` 当前会尝试最多 16 个起点候选格和最多 16 个目标候选格，并逐个检查物理路径。

### 3.7 控制器心跳与安全停机

- 外部程序调用 `/api/ai/control` 的 `heartbeat` 后，模组记录最近心跳。
- `ControllerLeaseSeconds=15`。
- 心跳超时后，`AiRuntime` 中止当前动作、发送停止、设置 `Paused=true`，保留房间内合成玩家会话。
- 心跳恢复后，被控制器暂停的会话解除暂停。
- `safehold` 立即对所有 AI 执行同样的安全停机。
- 对局中外部程序退出不会移除 AI 玩家，角色保持为服务端玩家对象。

### 3.8 照片与过去视

当前实现包含两个独立渲染器：

- `AiPhotoCapture`：在 `Detective` 阶段按 AI 公开位置，用独立 800×600 正交相机渲染当前场景；临时切换房间显示、光照、气泡和幽灵可见性，`finally` 中恢复。
- `AiPastPhotoRenderer`：按该 AI 的时间线帧构建独立 staging，复刻设备、临时物、剪影和丢失帧；`forge=true` 时创建伪造剪影。

0.2.6 兼容状态：

- `AiPhotoCapture` 和 `AiPastPhotoRenderer` 仍直接引用 0.2.6 已删除的 `PlayerLight`、`Player.Light` 和 `DeviceManager.InitialStates`，当前无法对 0.2.6 程序集编译。
- 0.2.6 的 `TimelinePastView` 已重构 `ShowPast`、剪影创建、伪造剪影、设备复刻、隐藏尸体和转场接口；当前过去视渲染实现不能直接迁移。
- 0.2.6 的 `PhotoManager.CanEnterPhotoMode` 在侦探阶段增加了 `Managers.Timeline.Unlocked` 前置条件；时间线尚未解锁时不能进入拍照模式。

当前权限与预算：

- `AiHub.TryAddLocalPhoto` 遇到 `forged=true` 时要求 `Color == Black`，并要求 `recordTime > 0`、非丢失帧。
- 本地照片使用负 `shotId`，保存在内存相册中。
- `photo` 受侦探阶段、照片数量、胶片、提交次数、服务端照片预算和 `gates` 字段约束。
- 提交后的正式照片由 `S_CHAT_PHOTO` 返回并从本地相册绑定到正式 `photoId`。

当前未验证项：

- `AiPhotoCapture` 文件自身注明 URP 下同步 `Camera.Render()` 未经实机验证。
- `AiPastPhotoRenderer` 的过去视 staging、设备复刻、伪造剪影和恢复流程未完成实机验证。
- `brain.js` 的 `decisionsToPlan` 对 `photo.forged=true` 返回 `photo_forge_unimplemented`。
- `mcp.js` 的 `dttool_photo` 描述写明“伪造照片尚未实现，不接受 forged”。
- 因此模组和 Node 之间对伪造照片的当前支持程度不一致：模组存在渲染与相册校验代码，主要计划/MCP 入口仍显式拒绝伪造照片。

## 4. Node.js 中间层

### 4.1 运行时

`core.js` 的 `AiRuntime`：

- 轮询 `/api/ai/state` 和 `/api/ai/events`。
- 按 `seq` 增量拉取事件，按 AI 隔离视图。
- 每个 AI 维护独立 `HumanPacer`、RNG、调度器、账本、任务状态和策略实例。
- 角色从 `self.color/team` 同步为 `white`、`black` 或 `mastermind`；角色变化时清空旧调度器并重建策略。
- 意图发送后以模组事件回执更新账本；accepted 不等于完成。
- 断线后保持待发意图，并按同一 `intentId` 重发。
- 阶段切换时清理不适用于新阶段的任务、等待与延迟动作。

### 4.2 策略

`PolicyEngine` 当前默认策略参数：

- `autoTasks: true`
- `autoSabotage: true`
- `autoAttack: true`
- `autoHideCorpse: false`
- `seekKill: true`
- `speakInTrial: false`
- `taskNavMode: 'fastest'`

当前白方策略：

- 大厅：按配置选角、发送一次准备。
- 生存期：显式目标；搜尸、报告尸体、修复电箱、声称发信机、识别带 `suspicious/suspect` 标记的玩家。
- 调查期：不再自动派生搜尸、报告和剪电箱；保留显式或通用目标。
- 会议期：投票建议、命题/照片建议、发言需由显式目标或会议报告提供。
- 空闲时可选执行自动任务。

当前黑方策略：

- 生存期自动派生剪电箱、设置陷阱、破坏已发现的可破坏线索。
- `autoHideCorpse` 默认关闭，显式 `hideCorpse/carryCorpse` 目标仍可执行。
- `autoAttack` 在获得队伍名单并且 `canAttack=true` 或目标满足孤立条件时生成接近与攻击计划。
- 会议期生成伪造命题模板、引导投票和顺投计划。

当前黑幕策略：

- 与黑方共享队伍面板和顺投顺序。
- 黑幕不能伪造命题或照片。
- 策略目录中包含破坏、干扰和投票引导能力。
- 实机测试中观察到黑幕会持续生成靠近/攻击类目标，但没有完成击杀或会议流程验证。

`blackTeamTalkPlan` 支持黑方/黑幕话术与顺投，`TeamBoard` 只在同队视图共享数据。

### 4.3 任务系统

`taskCatalog.json` 当前包含 31 条任务记录。分类统计：

| 分类 | 数量 |
| --- | --- |
| `singleE` | 16 |
| `multiInteract` | 7 |
| `waitThenInteract` | 1 |
| `movement` | 1 |
| `minigame` | 4 |
| `clientTimedE` | 1 |
| `unimplemented` | 1 |

当前 `taskCoverage().auto` 共 20 项：

`2, 3, 4, 10, 11, 12, 13, 15, 17, 18, 20, 23, 25, 26, 27, 28, 30, 35, 36, 37`

未进入当前自动集合的 11 项：

`1, 6, 7, 8, 14, 16, 21, 22, 31, 34, 40`

任务目录当前记录：

- 小游戏类：`1` 手术实习、`8` 能源加工、`34` 配对测试、`40` 水生生物捕获。
- 移动积累：`16` 制造以太饮料。
- 等待后交互：`14` 调节室内温度，服务端等待 20 秒。
- 客户端定时 E：`37` 秘密信号传输，当前由模组延迟 5-15 秒提交。
- 未实现：`31`，当前明确视为不可达，不自动派发。
- `6`、`7`、`21`、`22` 当前也不在自动集合中。

已实现的结构化适配：

- 搬运规格：`11`、`17`、`18`、`20`、`23`、`25`、`26`、`27`、`30`、`36`。
- 20 和 2 的堤后等待、23 的充电、28 的蘑菇处理、30 的炼金处理在任务目录中记录固定产物等待。
- 长链和短链搬运按来源设备与目标设备的 `roomId` 动态判断；缺少房间信息时按长链处理。
- 持有长链物品时，存在同房间且可判定的短任务时，会先 `dropItem`，完成短任务，再从 `ItemHolder` 拾回。
- 任务 2/15 使用无序花朵配对；28 按槽位顺序；35 按药水颜色顺序；4 读取书本状态向量并控制 6 支蜡烛；3 使用 Miner `color`。
- 任务 2 的第二瓶及相关链条使用公开 `S_MISSION_CLEAR` 和后续设备状态，不把“任务清除”和“产物生成”合并为一步。

### 4.4 异步任务、软租约和不在场证明

- `AsyncTaskOrchestrator` 支持 `pending/ready/active/waiting/done/failed` 状态、多个任务并存、一个 AI 同时只有一个身体动作、后台等待释放身体。
- 等待条件支持设备状态、任务清除、服务端 Tick、手部/存储/资源变化和超时。
- `ResourceBroker` 支持 `StandPointLease`、`DeviceLease`、`ProductWatch`、`RouteLease` 四类软租约。
- 软租约只约束统一中间层控制的 AI，不约束外部玩家。
- `TraceLedger` 按设备与时间槽记录自己的公开痕迹。
- `AlibiPlanner` 只对白方启用，候选行为来自镜子、传送、发信机、成熟花朵和矿物。

### 4.5 证据、会议和提示上下文

`evidence.js` 当前实现：

- 角色能力表：只有 `black` 可以伪造命题和照片；`mastermind` 不参与投票完成判定。
- 证据类型：`clue`、`statement`、`photo`、`proposition`、`fact`、`observation`、`vote`。
- 场外信息识别：拒绝 `meta/god/serverTruth/outOfGame` 来源。
- 可信度评分、来源标注、新鲜度、矛盾标注和角色能力校验。

`meeting.js` 当前输入：

`self`、`players`、`names`、`currentTime`、`round`、`rules`、`clues`、`observations`、`statements`、`photos`、`propositions`、`ownPhotos`、`deaths`、`votes`、`knownRoles`。

`analyzeMeeting` 当前输出：

- 每名玩家的黑方与黑幕两个假设评分。
- 时间线事件、矛盾、印证、追问和不确定性。
- 白方投票建议、跟随公开票型建议、黑方/黑幕双黑顺投建议。
- 发言建议、命题建议和照片建议。
- 黑方可生成伪造命题模板；黑幕只能提交本人或自己持有线索的命题。
- 0.2.6 原版默认 `secondVote=false`；`TrialManager.Candidate.ExtendVote` 仍未被投票流程使用，只有显式传入 `rules.secondVote=true` 才生成二次投票预案。
- 测试覆盖拒绝 `meta/god/serverTruth` 证据。

`prompts.js` 当前实现：

- 将上下文分为 `self`、`team`、`public`、`recent`、`pending`。
- 只读取白名单字段，过滤 `meta/god/serverTruth/hidden/truth` 等场外事件。
- 每条摘要带 `source` 与 `certainty`。
- 支持 token 估算、预算裁剪、去重和截断报告。
- 为 `white/black/mastermind` 提供分角色阶段目标文本。
- 没有模型调用客户端；当前仅构造消息，不嵌入任何模型 SDK。

### 4.6 Agent 与 MCP 接口

当前仓库没有自动调用远程或本地 LLM 的客户端。`prompts.js` 只产生 OpenAI 风格消息结构，`mcp.js` 提供工具协议。

MCP 当前工具：

`dttool_register_ai`、`dttool_remove_ai`、`dttool_observe`、`dttool_plan`、`dttool_act`、`dttool_meeting`、`dttool_say`、`dttool_photo`、`dttool_proposition`、`dttool_vote`、`dttool_status`、`dttool_set_goal`、`dttool_set_policy`、`dttool_submit_points`、`dttool_answer_decision`、`dttool_interrupt`。

高层接口当前行为：

- `set_goal` 支持 `wait/move/task/alibi/interact/ready/stop`，由 `goal-planner.js` 展开。
- `set_policy` 修改外部运行时策略字段。
- `submit_points` 调用模组校验并维护语义点/自定义坐标。
- `answer_decision` 记录对结构化决策的回答。
- `interrupt` 支持停止动作、取消任务、暂停会话和安全停机。
- `observe` 从运行时返回单 AI 紧凑视图。
- `plan` 接收编译后的 DSL 计划；计划支持 `if`、`repeat`、`goto` 与条件执行。
- `act` 支持立即提交临时高优先级计划、单个意图、控制、取消和暂停/恢复。

### 4.7 自动测试与整局工具

`auto-round.js`：

- 确保目标 AI 已注册。
- 设置策略：`autoReady=true`、`autoTasks=true`、`autoSabotage=false`、`autoAttack=false`、`taskNavMode=fastest`。
- 轮询状态，记录阶段、进行中任务、等待任务、当前动作、完成数、失败数。
- 在 `phase=ended`，或已见过生存/调查后重新回到 `lobby` 时返回完成。
- 不代替房主点击开始按钮。

`auto-mission.js`：

- 仅当逻辑阶段为 `survive`、存在公开任务面板、且当前没有“进行中且可执行的受支持任务”时派发。
- 从 `supportedAutoMissionCatalog` 随机选一个当前可执行类型，经 `/api/run` 调用 `givemission <type>`。
- 支持等待公开状态确认、阶段迁移拒绝后短重试、失败冷却和避免连续选择同一任务。
- 当前默认补发列表与 `taskCoverage().auto` 一致，共 20 项。
- `AI_PLAYER_AUTO_TEST_MISSIONS=1` 或 `--auto-test-missions` 启用。

`AI_PLAYER_FAST_TEST=1` 或 `--fast-test`：

- Node 轮询周期设为 80ms。
- 外部移动重规划等待设为一个较大值，减少移动中重复发送同一目标。
- 外部移动/交互冷却降低。
- 不改角色速度、不改模组 `InteractGapSeconds`、不绕过服务端状态。

## 5. 接口清单

### 5.1 模组 WebConsole

当前注册的 AI 接口：

| 方法 | 路径 |
| --- | --- |
| `GET` | `/api/ai/state` |
| `GET` | `/api/ai/events` |
| `GET` | `/api/ai/meta` |
| `GET` | `/api/ai/photo` |
| `GET` | `/api/ai/nav` |
| `GET` | `/api/ai/timeline` |
| `POST` | `/api/ai/validate-point` |
| `POST` | `/api/ai/control` |
| `POST` | `/api/ai/intent` |

`/api/ai/control` 动作：`add`、`remove`、`removeAll`、`stop`、`pause`、`resume`、`heartbeat`、`safehold`。

当前注册的假人接口：

`GET /api/dummy/state`、`GET /api/dummy/characters`、`POST /api/dummy/create`、`POST /api/dummy/remove`、`POST /api/dummy/ready`、`POST /api/dummy/pick`。

测试副本 WebConsole 配置端口为 `29450`，WS 为 `29451`，MCP 为 `29452`。代码默认正式端口为 `19450/19451/19452`。

### 5.2 Node 中间层 HTTP

默认监听 `127.0.0.1:3170`，`dttool serve` 提供：

- `GET /api/health`
- `GET /api/status`
- `GET /api/ais`、`POST /api/ais`
- `DELETE /api/ais/:id`
- `GET /api/ais/:id/observe`
- `POST /api/ais/:id/plan|cancel|act|intent|intents|meeting|goal|policy|decision|interrupt`
- `POST /api/control`
- `GET/POST /api/middleware/points`
- `GET/POST /api/middleware/tasks`
- `POST /api/middleware/tasks/tick|event|execute`
- `GET /api/middleware/resources`
- `POST /api/middleware/alibi/plan|queue`
- `GET /api/middleware/status`

高层目标接口拒绝直接提交 `steps` 的计划；逐步计划仍可通过既有 `/plan` 接口进入。

### 5.3 CLI 与环境变量

CLI 入口：`ai-player/bin/dttool.js`，Node.js 要求 `>=20`，无 npm 运行时依赖。

常用启动参数与环境变量：

- `AI_PLAYER_URL`：CLI/MCP 连接中间层的 URL，默认 `http://127.0.0.1:3170`。
- `AI_PLAYER_HOST`、`AI_PLAYER_PORT`：`serve` 监听地址与端口。
- `AI_PLAYER_MOD_URL`：中间层连接模组的地址，正式默认 `http://127.0.0.1:19450`。
- `AI_PLAYER_FAST_TEST=1`：快速测试节奏。
- `AI_PLAYER_AUTO_TEST_MISSIONS=1`：启用随机任务补发。
- `AI_PLAYER_AUTODRIVE=1`：自动驱动已排队中间层任务。
- `AI_PLAYER_AUTO_ALIBI=1`：允许空闲白方自动排入不在场证明任务。
- `AI_PLAYER_MISSION_SEED`：任务补发 RNG 种子。

CLI 子命令包含：`serve`、`mcp`、`register`、`list`、`remove`、`status`、`observe`、`prompt`、`plan`、`act`、`say`、`vote`、`photo`、`proposition`、`meeting`、`auto-round`。

## 6. 测试与构建现状

当前分支按 `0.2.5.1` 构建的结果：

- `dotnet build src/DT_Tools.csproj -c Release -p:SkipWebUIBuild=true --nologo`：0 警告、0 错误。
- `dotnet run --project tests/AiPlayers.Tests/AiPlayers.Tests.csproj -c Release --no-restore --nologo`：`PASS 31，FAIL 0`。
- `npm test`（工作目录 `ai-player`，`node --test "tests/*.test.js"`）：180 项测试，`pass 180, fail 0`。

目标游戏为 Steam 最新 `0.2.6` 程序集时的结果：

- `fix/0.2.6-compat@cd061a0` 以 `-p:GameManaged="<Steam Managed>"` 重建：0 警告、0 错误；该分支不含 AI 玩家代码。
- `feat/ai-player-bridge` 以相同游戏程序集重建失败，直接错误为 `AiPastPhotoRenderer.cs` 和 `AiPhotoCapture.cs` 找不到 `PlayerLight`，共 2 个编译错误。
- 对当前 0.2.5.1 构建产物执行签名扫描，得到 14 项与 0.2.6 不兼容的引用。其中 8 项属于 `DarkInteract`、`DoorLockServer`、`IgnoreDarkness` 和 `SabotageButtonUnlock`，已由 `fix/0.2.6-compat` 处理；其余 6 项属于 AI 实现：`PlayerLight`、`Player.Light`、`DeviceManager.InitialStates`、`GameRoom.EraseSlotLimit`。
- 正式副本和测试副本当前部署的 `DT_Tools 0.2.6.2` 与 `HideAndSeek 1.5.1` 对 Steam 最新程序集执行签名扫描，均为 `bad=0`。当前 `DT_Tools 0.2.6.2` 不包含 `AiPlayers` 类型或 AI HTTP 接口。
- `npm test` 不依赖游戏程序集，对当前分支仍为 180 项通过；该结果不验证 0.2.6 下的运行时兼容性。

C# 纯逻辑测试覆盖：

- 移动速度钳制、聊天预算、交互冷却、投票纪元去重、Morse 10±5 秒随机。
- 粗网格直线、绕墙、封死、目标吸附、越界、自定义点校验、可达性。
- 细网格家具绕行、房间边界、门洞、整图路径、保守格斜向擦碰、显式起终点格。
- 0.2.4 参照实现下的时间线未报告击杀隐藏、报告后可见、丢帧映射、攻击时间隐藏窗口、偏移对齐与差分参照；尚未按 0.2.6 的时间线接口更新差分测试。

Node 测试覆盖：

- 协议状态解析、意图白名单、计划 DSL、条件与幂等。
- 角色视图隔离、队伍面板、聊天脱敏、阶段切换清理。
- 白方/黑方/黑幕策略、黑方顺投、会议证据与投票分析、反场外信息。
- 移动到达门禁、重规划、失败回执、断线重连、热启动认领。
- 异步任务、资源租约、事件唤醒和超时。
- 自定义坐标、导航模式、门状态、任务路由、长链搬运、配对/顺序/状态向量。
- 自动任务补发、自动整局跟踪、MCP 与 HTTP 接口。
- 任务目录 20 项自动覆盖。

## 7. 实机测试记录

以下记录来自升级前的 `0.2.5.1` 测试副本，不构成 0.2.6 实机验证：

- 1 个房主观战者。
- 5 个掉线 Dummy。
- 2 个受控 AI：`自动测试甲 (#7)`、`自动测试乙 (#8)`。
- 测试副本 `.tmps/dt-ai-client/game`。
- 测试副本游戏程序集 `0.2.5.1`，`Assembly-CSharp.dll` SHA-256 为 `A44C306BFD6ADFBE8147EE405D64B21D3DA0D5E20698F7C9E0A9BE7BB61301D9`。
- 模组实机日志：`.tmps/dt-ai-client/game/BepInEx/LogOutput.log`。
- 日志最后写入时间为 `2026-12-30 18:45:35`。
- 任务面板、`任务清除`、移动失败与其他中间层事件由 `dttool serve` 的标准输出记录；本次测试通过运行会话的终端输出读取，没有写入固定的持久日志文件。

实际通过的项目：

- 5 个 Dummy 和 2 个 AI 进入同一房间。
- `HostSpectate` 在 7 名参与者全部准备后触发开局。
- 两名 AI 从 `Lobby` 进入 `PickCharacter`，再进入 `Survive`。
- 修复 `self.ready` 透传后，两名 AI 在大厅各发送 1 次准备意图，没有持续重复发送。
- 物理移动执行了跨房间多段路线，并实际开关过普通门、操作门。
- `AiApproachGeometry` 路径不再把设备中心当作接近点，设备坐标来自实际可站立矩形采样。
- 任务日志出现 `任务清除 #10`、`任务清除 #2`、`任务清除 #28`。
- `ai-1` 在本次实测中为白方；`ai-2` 被随机抽为黑幕，未形成双白样本。

本次实测暴露但尚未修复的事实：

- 门状态变化后仍出现过 `目标点附近没有与起点连通的物理净空路线`，涉及已确认可站立的设备接近点。
- 同一交互矩形被多个设备覆盖时，原版提示可能选中另一个设备。日志中出现目标 `#10096`、`#10103`、`#10143`、`#10097` 未通过提示校验的记录。
- 花朵从播种到成熟需要 10 个服务端 Tick；一次 11 秒后的第二次按 E 未命中，后续重试成功。
- 任务 4 等任务在移动阶段出现过暂时不连通失败。
- `ai-2` 作为黑幕在测试中多次提交移动并被拒绝，未完成击杀、藏尸或调查阶段流程。
- 测试在 `Survive` 阶段暂停并关闭，未到达 `Detective`、`Trial`、`TotalResult`。
- 5 个掉线 Dummy 在选角阶段不主动选择角色时，服务端仍通过倒计时完成选角。
- 若在两名受控 AI 注册前先让 5 个 Dummy 全部准备，`HostSpectate` 会在 AI 上车前触发开局；本次重测采用“关闭自动开局、人员到齐后再准备 Dummy”的顺序。

Steam 正式副本在 `2026-12-31 19:40` 完成游戏更新后运行 `0.2.6`，当前进程启动于 `21:53:43`，日志显示加载 `DT_Tools 0.2.6.2`、`HideAndSeek 1.5.1` 和 `ClueDetail 0.1.0`。隔离测试副本在 `22:08` 完成 0.2.6 文件升级，升级后未启动，0.2.6 下尚未执行实机测试。

## 8. 当前明确未完成或未验证的能力

- 0.2.6 兼容迁移未完成：AI 分支尚未合并 `fix/0.2.6-compat`，且无法对 0.2.6 程序集编译。
- 隔离测试副本当前部署无 AI 功能的 `DT_Tools 0.2.6.2`；原 `0.2.5.1` AI 测试模组备份在 `.tmps/dt-ai-client/backup-pre-026-20261231-220838`。在 AI 代码完成合并与迁移前，测试副本只能验证 0.2.6 兼容模组，不能注册 AI。
- 照片与光照实现仍依赖已删除的 `PlayerLight`、`Player.Light` 和 `DeviceManager.InitialStates`；当前视野和过去视渲染未迁移到 0.2.6 的 `RoomLights`、`ViewDarkness` 与重构后的 `TimelinePastView`。
- 时间线擦除实现未移除：`eraseSilhouette`、`EraseStack`、`EraseSlotLimit`、`eraseCooltime`、`EvTimelineErase` 和 `disruptTimeline` 均保留在 AI 代码、DTO 或策略中，但 0.2.6 服务端已删除擦除系统。
- 0.2.6 的普通场聊规则尚未接入 AI 发送路径；当前 `say` 在生存和调查阶段仍强制占用 `ChatDevice`。
- 0.2.6 的断电暂停规则尚未进入任务等待和策略模型：冰机、配药台、充电器和蘑菇的处理 Tick 会在断电时暂停；Nintendo 开始和 Warp 交互在断电时被拒绝；`WarpTrick` 在断电时被拒绝。
- 0.2.6 的 `S_ENDING_CAMERA.BlackIds/MastermindId` 及延迟进入 `TotalResult` 流程尚未接入自动整局跟踪。
- 任务 1、8、34、40 的小游戏输入控制器未实现。
- 任务 14 的等待型只作为 advisory，不进入自动执行。
- 任务 16 的移动积累驱动未进入自动集合。
- 任务 31 标记为不可实现，不应派发。
- `Vent` 的 `Q`、黑幕军械库通用 `press Q`、`C_DEADLY_TRICK`、`C_HAND_WEAPON` 未实现。
- 模组 `AiRuntime` 存在 `screenPhoto`、`screenStatement`、`screenTime` 的 `C_TRIAL_SCREEN_*` 映射，但 Node `INTENT_ACTIONS` 白名单不包含这三个名称，标准中间层意图入口不能提交这些名称。
- `join`、主机迁移未处理；主机迁移前需要在 Lobby 移除 AI。
- 模组内无磁盘持久化快照；游戏重启后合成玩家不存在。
- Node 会话、任务、证据账本、策略状态均保存在内存。
- 外部进程重启时依赖模组保留的游戏内会话、事件流和快照重建本地状态。
- 照片当前视野和过去视离屏渲染未实机验证。
- 伪造照片在模组渲染层有实现，在 `brain.js` 与 MCP 入口被明确拒绝。
- 实机未验证 `Detective` 的照片抓拍、时间线帧、伪剪影、命题提交与投票。
- 实机未验证多人抢占设备、共享任务被抢先完成、弱网、其他玩家改变门状态。
- 实机未验证队伍面板与黑方/黑幕会议协作。
- 没有自动 LLM 调用循环；模型必须经 MCP 或 HTTP/CLI 外部驱动。
- 没有记忆遗忘模型；当前只有事件日志、账本、任务状态和提示上下文裁剪。
- 没有独立的后台“盯梢/跟踪”策略模块。
- 没有完整的黑方机会评估器；现有攻击提案基于可见玩家、孤立距离和 `canAttack`。
- 没有独立的全局胜率评估器或胜率调节参数。

## 9. 文档同步边界

以下文档与当前代码使用同一版本边界：

- `docs/AI玩家中间层.md`、`ai-player/README.md` 和 `.tmps/dt-ai-client/README.md` 均记录当前 AI 代码仍以 `0.2.5.1` 构建，0.2.6 兼容代码位于 `fix/0.2.6-compat`，尚未合并。
- 三份文档中的测试数量统一为 C# 31 项、Node 180 项。
- `ai-player/README.md` 的自动支持任务集合已更新为当前 20 项：`2, 3, 4, 10, 11, 12, 13, 15, 17, 18, 20, 23, 25, 26, 27, 28, 30, 35, 36, 37`。
- `.tmps/dt-ai-client` 已升级到 `0.2.6` 并部署无 AI 的 `DT_Tools 0.2.6.2`；当前 AI 代码仍未迁移到该版本，0.2.6 下没有 AI 实机通过记录。

## 10. 编码接口与数据结构

### 10.1 模组公开入口

`AiRuntime` 是模组侧的写操作入口和主线程协程宿主，主要公开成员：

```csharp
public static void Init()
public static bool TryAdd(string aiId, string name, int characterId, int capacity,
    out string createdAiId, out string error, out string text)
public static bool TryRemove(string aiId, out string error, out string text)
public static int RemoveAll(out int hubEntries)
public static bool TryStop(string aiId, out string error)
public static bool TryPause(string aiId, bool paused, out string error)
public static bool TryEnqueue(string aiId, AiIntent intent, out string error)
public static AiStateResponse Snapshot(long since, bool includeEvents, string aiId)
public static AiEventsResponse EventsSince(long since, string aiId)
public static bool TryCheckPhysicalReachable(string aiId, AiPoint target, out string error)
public static void ControllerHeartbeat()
public static int SafeHold()
```

`AiRuntime` 的主要内部对象：

- `Client`：`Handle`、`Paused`、`Queue`、`Current`、`Move`、`PendingPress`、`AutoPickAt`、`Rng`、`SpeedScale`、`EntityDrivesMove`、`ControllerHeld`、`OccupiedChatDeviceId`。
- `Client.Queue`：`AiIntent` 队列，最多 128 项；新的 `moveTo` 会移除排队中的旧 `moveTo`，当前移动目标不同时会中止旧移动。
- `Client.Current`：当前意图。
- `Client.Move`：`Points`、`Index`、`Pos`、`Destination`、`Speed`、`Replans`、`ProgressAt`、`NextSend`。
- `Client.PendingPress`：延迟提交的按键；当前用于设备扫描 2 秒延迟与 Morse 5-15 秒延迟。

`AiHub` 当前公开方法与属性：

```csharp
Register(string aiId, string name)
Unregister(string aiId)
Has(string aiId)
TryGetSelf(string aiId, out AiSelfInfo self)
SetSelfReady(string aiId, bool ready)
TryGetPick(string aiId, out AiPickInfo pick)
TryGetIsLight(string aiId, out bool isLight)
TryGetDevice(string aiId, int deviceId, out AiDeviceInfo device)
HasKnownDestroyableClue(string aiId, int deviceId)
AiIds()
SeedSelf(string aiId, AiSelfInfo self, IEnumerable<AiPlayerInfo> players)
SeedPhase(string phase)
MarkAck(string aiId, double dueAt)
TakeDueAck(string aiId, double now)
AppendEvent(string aiId, string type, object data)
Apply(string aiId, IMessage packet, float now)
Snapshot(long since = -1, string aiId = null, bool includeEvents = false)
EventsSince(long since, string aiId = null)
TryGetPhoto(string aiId, int photoId, out byte[] bytes, out AiPhotoInfo info)
TryAddLocalPhoto(...)
ResetLocalPhotos(string aiId, int photoLimit)
GetLocalPhotoFilm(string aiId)
TryBeginLocalPhotoSubmit(...)
CancelLocalPhotoSubmit(...)
ExpirePendingLocalPhoto(...)
TryGetTimeline(string aiId, int time, out AiTimelineFrame frame)
TryResolvePastFrame(...)
PhaseTime()
TotalEvents()
NoteScanRequest(string aiId, int deviceId)
SetOccupiedChatDevice(string aiId, int deviceId)
SetClientVisibility(...)
SetClientGates(...)
```

`AiHub` 内部每个 `AiEntry` 保存：

- 身份：`AiId`、`Name`、`Self`、`RoomId`、`IsLight`。
- 观察：`Players`、`Clues`、`Devices`、`Statements`、`Photos`、`LocalPhotos`、`PhotoData`、`LocalPhotoData`、`Propositions`、`Votes`、`Footsteps`。
- 阶段/任务：`Mission`、`Pick`、`Trial`、`Sabotage`、`Gates`、`Timeline`、`ObscureUnfoundClue`。
- 服务状态：`OccupiedChatDeviceId`、`PendingScanDeviceId`、`AckDueAt`、`TabletOpen`、`SeeAll`、`VisiblePlayerIds`。

### 10.2 DTO 字段

`AiStateResponse`：

```text
ok, version, seq, phase, phaseRaw, currentTime, phaseTime, trialState,
time, remain, survivalTime, timeline[], ais[], events[], gap
```

`AiStateEntry`：

```text
aiId, name, paused, self, team, trial, roomId, isLight,
players, clues, devices, corpses, statements, photos, localPhotos, ownPhotos,
propositions, votes, footsteps, gates, mission, tablet, seeAll, sabotage, pick,
currentTime
```

`AiSelfInfo`：

```text
playerId, name, color, characterId, alive, ready, ghost, isSpectator,
canUseItem, canAttack, canUseSkill, skillState, speed, pos, handItemId, state,
remainKill, eraseStack, eraseSlotLimit, eraseCooltime,
canDestroyEvidence, destroyEvidenceCooltime, weaponCooltime, skillCooltime, team
```

`eraseStack`、`eraseSlotLimit` 和 `eraseCooltime` 仍保留在 `AiSelfInfo` DTO 中，但 0.2.6 已删除对应的服务端玩家和房间字段。当前 `AiRuntime.Seed` 仍引用 `GameRoom.Instance.EraseSlotLimit`，该处对 0.2.6 不再成立；`EvEraseState` 和 `EvTimelineErase` 也不再由 0.2.6 服务端产生有效状态变化。

`AiPlayerInfo`：

```text
playerId, name, characterId, alive, ghost, isSpectator, isDummy, visible,
pos, state, handItemId, lookLeft
```

`AiDeviceInfo`：

```text
deviceId, deviceType, subType, type, kind, pos, approachPoints, roomId,
missionType, bubble, stateList, isInfected, broken, working, claimed, owner, state
```

`AiClueInfo`：

```text
deviceId, deviceType, playerId, time, roomId, destroyed, isMine,
clueId, kind, pos, victimId, discovered, reported, destroyable
```

`AiCorpseInfo`：

```text
corpseId, playerId, victimId, name, pos, roomId, discovered, reported,
deadTime, deadTimeKnown, deadTimeRange
```

`AiGatesInfo`：

```text
canScan, scanLimit, scanUsed, scanRemaining, scannedDeviceIds,
photoLimit, photoFilm, canCapturePhoto, photosSubmitted, canSubmitPhoto, isAlive
```

`AiMissionInfo`：

```text
goalPoint, currentPoint, progressMissionTypes, waitMissionTypes,
progressPercent, lastStartedType, lastClearedType, nextType, addTime, completerId
```

`AiPickInfo`：

```text
choiceId, picked, randomReserved
```

`AiPointValidationResult`：

```text
ok, error, original, candidate, snapped, snapDistance,
mapChecked, reachabilityChecked, clearanceChecked, clearanceRadius
```

`AiNavGraphDto`：

```text
ok, error, phase, moveSpeed, nodes[], edges[], unavailableEdges[],
interactions[], issues[], limitations[]
```

`AiNavEdge` 主要字段：

```text
from, to, kind, targetId, costSeconds, cooldownSeconds, trace, openSeconds,
requires[], state, reasons[], source, action, key, skill, exitTargetId,
fromX, fromY, doorId
```

### 10.3 HTTP 请求格式

`POST /api/ai/control`：

- `{"action":"add","aiId":"ai-1","name":"名称","characterId":108}`
- `{"action":"remove","aiId":"ai-1"}`
- `{"action":"removeAll"}`
- `{"action":"stop"|"pause"|"resume","aiId":"ai-1"}`，`aiId` 可为 `all`
- `{"action":"heartbeat"}`
- `{"action":"safehold"}`

`POST /api/ai/validate-point`：

```json
{
  "aiId": "ai-1",
  "x": 0,
  "y": 0,
  "radius": 36,
  "tolerance": 0,
  "checkReachability": false
}
```

`POST /api/ai/intent`：

```json
{"aiId":"ai-1","id":"intent-id","t":"press","data":{"key":"E","targetId":"10001"}}
```

也接受：

```json
{"aiId":"ai-1","intents":[{...},{...}]}
```

### 10.4 模组校验顺序

`AiPointValidator.Validate` 当前顺序：

1. 校验 AI 存在且 `self.pos` 存在。
2. 校验粗地图并调用 `AiGrid.TryValidatePoint(x, y, tolerance)`。
3. 用默认 `PointClearanceRadius=36` 做 `Physics2D.OverlapCircleAll` 净空检查。
4. 如 `checkReachability=true`，调用 `AiRuntime.TryCheckPhysicalReachable`，从该 AI 当前物理位置调用 `AiPhysicalNavigator.TryFindPath`。
5. 静态通过但连通性失败时，`ok=false`，错误前缀为 `坐标已通过静态校验，但整图物理净空不可达`。

`AiGuard` 当前规则：

- 移动限速容差常量 `1.05`。
- 交互基准冷却常量 `0.5` 秒，实际取配置与 0.5 的较大值。
- 聊天令牌初始 5，每秒恢复 3，单次发言消耗 1。
- 每个投票纪元只允许一次有效投票/跳过。

### 10.5 Node 运行时默认参数

`AiRuntime` 默认值：

| 参数 | 默认值 |
| --- | --- |
| `tickIntervalMs` | `250` |
| `maxPendingAttempts` | `2` |
| `retryDelayMs` | `250` |
| `maxPlanSteps` | `128` |
| `maxSegment` | `6` |
| `maxChatText` | `240` |
| `interactRange` | `4` |
| `blockedArriveTolerance` | `interactRange` |
| `moveReplanMs` | `60000` |
| `moveTimeoutMs` | `15000` |
| `navRefreshMs` | `2000` |
| `maxReceipts` | `500` |

`AgentSession` 当前保存：

```text
aiId, name, role, team, characterId, characterSpeed, seed,
pacer, scheduler, machine, ledger, policy, policyOptions,
paused, autoReady, taskStates, currentTaskId, nextActionAt,
moveTarget, moveDeadline, nextReplanAt, moveReplanCount,
activeMoveIntentId, activeMoveTaskId, completedKeys, failedKeys,
flags, vars, view, nav, navAt, navError, navUnsupported,
intentCounter, ctx, stats
```

`AiRuntime` 主要方法：

```text
start(), stop(), register(def), remove(aiId), getAgent(aiId)
control(action, payload), addPlan(aiId, plan), cancelPlan(aiId, planId)
getPlanStatus(aiId, planId), submitIntent(aiId, intent), submitIntents(aiId, intents)
setFlags(aiId, flags), setVars(aiId, vars), loadMap(payload), fetchMap()
resetRound(now), tick(now), getSnapshot()
```

### 10.6 调度、编排、资源与空间 API

`PriorityScheduler` 当前公式与字段：

```text
有效优先级 = (priority + urgency × urgencyScale) × phaseWeight
urgencyScale = 100
hysteresis = 5
maxTasks = 256
```

任务对象字段：

```text
id, kind, priority, urgency, tags[], phases[], phaseWeights,
interruptible, notBefore, expiresAt, steps[], meta, source, createdAt
```

`EVENT_RULES` 当前事件和受影响标签：

| 事件 | 标签 | 紧急度 |
| --- | --- | --- |
| `corpseFound/bodyFound` | `corpse/report/investigate/discover` | `1` |
| `killWindow` | `attack/skill` | `0.95` |
| `dangerNear/danger` | `flee/evade` | `1` |
| `evidenceSeen/clueFound` | `evidence/photo/sabotage/investigate` | `0.8` |
| `evidenceDestroyed` | `evidence` | `0.5` |
| `voteRound/trialStart` | `vote/proposition/chat` | `0.9` |
| `teammateDown` | `flee/team/report` | `0.9` |
| `chatMention` | `chat` | `0.5` |
| `trapTriggered` | `flee/investigate` | `0.9` |

`AsyncTaskOrchestrator`：

```text
模板: singleInteract, itemHandoff, multiDeliver, triggerWaitCollect,
      movementAccumulate, minigame, chainSync
状态: pending, blocked, active, waiting, ready, completed, failed, cancelled
步骤: {id, action, data, wait?, resource?, optional?}
等待条件: tick, missionClear, deviceState, item, phase, clue
```

主要方法：

```text
addTask(definition, now), getTask(id), listTasks({aiId, states})
beginNext(aiId, now), completeStep(aiId, {ok, reason, now, result})
registerWait({taskId, condition, dueAt, deadlineAt, now})
notify(event, now), tick(now), invalidateMission(missionType, completerId, now, ownPlayerIds)
cancelTask(id, reason, now), snapshot()
```

`ResourceBroker`：

```text
类型: standpoint, device, productWatch, route
默认 TTL: 15000ms
方法: canAcquire, acquire, renew, release, releaseByAi, list, snapshot
```

`SpatialRegistry`：

```text
kind: entity, anchor, zone, portal, tactical, custom
scope: persistent, ephemeral, match
方法: get, list, remove, normalize, add, addMany, revalidate
字段: id, kind, scope, mapId, pos, radius, tags, requirements,
      metadata, ttlMs, valid, validation, createdAt, validatedAt, expiresAt
```

### 10.7 模块改动影响面

| 改动对象 | 当前所在层 | 修改后需要的生效方式 |
| --- | --- | --- |
| 任务目录、任务筛选、等待条件 | `ai-player/src/taskCatalog.json`、`tasks.js`、`task-orchestrator.js` | 重启 `dt-agentd`；不重启游戏 |
| 任务步骤展开、长链/配对/序列规则 | `mission-adapters.js`、`policies.js` | 重启 `dt-agentd`；不重启游戏 |
| 角色策略、黑方协作、投票 | `policies.js`、`brain.js`、`meeting.js` | 重启 `dt-agentd`；不重启游戏 |
| 证据可信度、矛盾、提示上下文 | `evidence.js`、`meeting.js`、`prompts.js` | 重启 `dt-agentd`；不重启游戏 |
| 高层目标、Agent 接口、MCP 工具 | `goal-planner.js`、`cli.js`、`mcp.js`、`agent-middleware.js` | 重启 `dt-agentd`；不重启游戏 |
| 自定义点、资源租约、不在场证明 | `spatial-registry.js`、`resource-broker.js`、`alibi-planner.js` | 重启 `dt-agentd`；不重启游戏 |
| 观察 DTO、意图协议 | `AiProtocol.cs`、`AiHub.cs`、`AiRuntime.cs`、`ai-player/src/protocol.js` | 重新构建 DLL、重启游戏，并重启 `dt-agentd` |
| 物理替身、碰撞体、移动执行 | `AiClientEntity.cs`、`AiPhysicalNavigator.cs`、`AiPhysicsGeometry.cs`、`AiRuntime.cs` | 重新构建 DLL、重启游戏 |
| 原版提示交互、设备包映射 | `AiPromptScope.cs`、`AiRuntime.cs` | 重新构建 DLL、重启游戏 |
| 设备接近点、物理校验 | `AiApproachGeometry.cs`、`AiPointValidator.cs`、`AiFineGrid.cs` | 重新构建 DLL、重启游戏 |
| 导航图边和条件 | `AiNavGraph.cs`，可能联动 `ai-player/src/nav.js` | 重新构建 DLL、重启游戏；Node 改动还需重启 `dt-agentd` |
| 当前/过去照片渲染 | `AiPhotoCapture.cs`、`AiPastPhotoRenderer.cs`、`AiHub.cs` | 重新构建 DLL、重启游戏 |
| 小游戏输入驱动 | 当前不存在完整驱动代码；需新增模组侧动作与协议字段 | 重新构建 DLL、重启游戏，并扩展 Node 协议 |

### 10.8 策略、任务和证据 API

`PolicyEngine` 当前公开方法：

```text
constructor({ role, team, options })
describe()
teamMemberIds(ctx)
syncBoard(ctx)
computeVote(ctx)
plan(ctx)
taskAdvisory(ctx)
```

`plan(ctx)` 返回提案数组；每个提案至少包含 `id/key/kind/title/priority/urgency/tags/phases/steps`，可带 `cooldownMs`、`failureCooldownMs`、`objectiveId`。运行时在 `_tickAgent` 中把策略提案送入调度器，再调度 `steps`。

`TaskPlanner`：

```text
constructor({ catalog, phases, maxCandidates })
mission(type)
analysisOf(type)
coverage()
analyze(view)
plan(view, { autoOnly, includeWait })
select(view, opts)
advisory(view)
```

`analyze(view)` 返回：

```text
ok, phase, activeMissionTypes[], waitingMissionTypes[],
candidates[], auto[], excluded[]
```

`AsyncTaskOrchestrator`、`ResourceBroker` 和 `SpatialRegistry` 由 `AgentMiddleware` 装配。`AgentMiddleware` 当前公开方法：

```text
constructor({ runtime, resources, tasks, spatial, ledger, alibi, ... })
start(), stop(), attach(), rehydrate({ attempts, delayMs })
onEvent(event, now)
addTask(definition, now)
submitPoints(points, opts)
tick(now)
proposeAlibi(aiId, opts)
queueBestAlibi(aiId, opts)
setPolicy(aiId, policy)
getPolicy(aiId)
answerDecision(aiId, { decisionId, choice, data })
interrupt(aiId, { action, reason })
executeNext(aiId, now)
driveAll(now)
snapshot()
```

`AgentMiddleware.setPolicy` 的当前可切换字段包括：

```text
autoReady, autoTasks, autoSabotage, autoAttack, autoHideCorpse,
seekKill, taskNavMode, attackIsolationRadius, speakInTrial,
trialLine, claimLine, pickCharacterId, alibi
```

`TraceLedger` 当前公开方法：

```text
keyOf(aiId, deviceId, slot)
record(input)
remove(aiId, deviceId, time)
list({ aiId, kind, roomId, includeDestroyed })
hasRecent(aiId, deviceId, time, slots)
coverage(aiId, fromTime, toTime)
snapshot()
```

`AlibiPlanner`：

```text
constructor({ ledger, broker, now, slotSeconds })
plan({ aiId, role, self, devices, mission, idle, gameTime, limit, now })
```

当前可证明行为 kind：`mirror`、`warp`、`chat`、`flower`、`mineral`。

## 11. 原版机制与协议事实

### 11.1 时间与交互

- 生存时间由 `Server.Game.TimeManager` 在 `GameRoom` 的 1000ms 调度中推进；`SurviveTime` 每 Tick 加 1，`RemainTime` 每 Tick 减 1。
- `PushSurvivalJob(n, action)` 计划在 `SurviveTime + n` 执行。
- 0.2.6 的 `Server.Game.Device.HoldTickWhilePowerCut` 在区域断电时重新安排 1 Tick 后回调并返回真，用于暂停需要供电的设备处理。
- 原版客户端设备扫描在 `StartScanning(2f)` 后发送 `C_SCAN_DEVICE`，模组对应延迟 2 秒。
- 原版普通门交互有每名玩家 1000ms 服务端冷却；模组另有统一 `InteractGapSeconds`。
- 原版修复电箱需要 10 秒读条；模组在 `TryRepair` 中等待并校验状态。
- 原版 `Device.InteractLock` 基准为 500ms。

### 11.2 交互提示选择算法

0.2.6 原版 `DeviceManager.SearchInteractDevice` 规则：

1. 遍历活跃且位于缓存中的设备；交互锁模式使用 `_alwaysInteractDevices`。
2. 若玩家处于 `Carry`，把携带实体插入候选列表首位。
3. 大厅阶段把 `LobbyElevator.Current` 加入候选列表。
4. 时间线当前选中丢失帧时清空候选列表。
5. 跳过未激活设备和不满足过滤函数的设备。
6. 当前玩家同时命中有效手动矩形时，跳过同一设备的自动交互矩形。
7. 对命中矩形调用 `IsInteractable`：设备扫描被锁定且玩家没有平板时，只要 `GetInteractMessageBase(index)` 非空即可交互；否则 `IsValidDevice(index)` 为真，或 `IsDestroyEvidenceTarget` 为真且 `GetInteractSabotageMessageBase(index)` 非空。
8. 尸体和玩家候选立即优先；其他设备按玩家位置到矩形中心的欧氏距离取最小者。
9. 若没有设备候选或选中的不是尸体/玩家，再检查 `GhostFollow.FindCandidate` 返回的玩家候选。

0.2.5 的 `TimelineSilhouette.Active` 候选分支已在 0.2.6 删除。

0.2.6 的 `DeviceBase.GetInteractMessageBase` 在 `Survive` 阶段增加了断电拒绝：当设备 `NeedsPower && !IsPowerFreeState && Managers.Game.Darkness` 时，不提供普通交互提示并返回 `PowerCutError`。`DeviceBase.IsPowerFreeState` 为受保护虚属性，客户端设备基类默认返回假，锅炉、充电器和 Warp 等子类可覆盖。

`AiPromptScope.TrySelect` 当前行为：

- 构造代理 `MyPlayer`，临时切换 `Managers.Player.MyPlayer` 与 `Managers.Game` 的多个字段。
- 使用 AI 的已知设备过滤函数调用原版 `SearchInteractDevice`。
- 原版没有选中设备时，若提供 `DesiredDeviceId`，会尝试直接匹配该设备矩形；匹配矩形成功后仍通过原版 `IsValidDevice` 与提示方法。
- 原版选中了其他设备时，不用 `DesiredDeviceId` 覆盖；最终返回 `显式目标未通过原版靠近提示校验：当前选中 #...`。
- 调用结束后恢复所有临时静态字段。
- 上述代理逻辑依赖的 `SearchInteractDevice` 和提示方法在 0.2.6 仍存在；当前 AI 构建尚未迁移到 0.2.6 程序集，实机行为尚未在 0.2.6 下验证。

### 11.3 门

`Server.Game.Door` 状态：

- `0`：开。
- `1`：关。
- `2`：锁。
- 普通门 `Interact`：状态 0 切换到 1，状态 1 切换到 0；同玩家 1 秒内不重复响应。
- 操作门由 `OperatingLever` 打开全部 `OperatingDoorList`，5 个服务端 Tick 后全部锁定，并将所有 operating lever 状态恢复为 0。
- 自动左右门由对应拉杆打开，3 个服务端 Tick 后锁定。
- `StartDetective` 时门解锁并设状态 0。

当前模组门逻辑：

- `AiNavGraph` 根据门的 `StateList[0]` 设置 `action=move`（状态 0）或 `press:E`。
- `AiPhysicalNavigator.RefreshDoors` 比较 `Door.DeviceState`，状态变化时对门包围盒区域重算净空。
- 门包围盒由当前 `Collider2D.bounds`、`DoorData.Collider` 和 `DoorData.Positions` 合并得到。

### 11.4 花朵

`Server.Game.Flower` 状态机：

- 初始：`StateList[0]=0`、`StateList[1]=SubType`、`StateList[2]=0`、`StateList[3]=0`。
- 状态 0 收 E：`StateList[0]=1`、`StateList[2]=10`、`StateList[3]=0`，安排每 Tick 一次的 `Tick`。
- 10 个 Tick 后：`StateList[0]=2`。
- 状态 2 收 E：生成 1021-1024 中对应颜色，`StateList[0]=3`、`StateList[2]=3`、`StateList[3]=0`。
- 3 个 Tick 后：`StateList[0]=0`。
- 服务端 `State` 属性等于 `StateList[0]`。

当前 `mission-adapters.planFlowerPair`：

- 状态 0：生成 `press -> wait 11000ms -> press`。
- 状态 1：根据 `StateList[3]` 计算剩余等待 `max(1000, (10-StateList[3])*1100)ms`，再 `press`。
- 状态 2：直接 `press`。
- 其他状态：排除为 `source_item_not_available`。

### 11.5 杀菌喷雾台

`Server.Game.Cancer`：

- `StateList` 长度 8。
- 任务 2 的 `StartMission`：`StateList[0]=1`，从 `FLOWER_ITEM_LIST` 洗牌取前两种写入 `StateList[4]`、`StateList[5]`，`MissionType=2`。
- `InteractCompounder(index)` 要求：
  - `SubType==1`
  - `StateList[0]!=0`
  - `StateList[1]==0`
  - `index` 为 0 或 1
  - 对应槽位 `StateList[index+2]==0`
  - 手持物品等于 `StateList[4]` 或 `StateList[5]`
- 放入后清空对应需求槽并把手持物 ID 写入槽位 2/3。
- 两个需求槽都变为 0 时：
  - `MissionType=0`、`IsInfected=false`
  - `StateList[0]=0`、`StateList[1]=1`
  - `StateList[6]=5`、`StateList[7]=0`
  - 调用 `ClearMission(ScMakeSpray)`，启动 5 Tick `TickCompounder`
- 5 Tick 后 `StateList[1]=3`，并在 `StorageSpray` 插入物品 1025。
- 0.2.6 的 `TickCompounder` 在每次推进前调用 `HoldTickWhilePowerCut`；区域断电期间 5 Tick 处理进度暂停，供电后继续。
- 任务 20 在 1025 可用后进入可取物/交付状态。

### 11.6 充电器、冰机和拉杆

`Server.Game.Charger`：

- `StateList[0]` 区分空/占用。
- `StateList[2]=10` 是电池可放入条件，手持物必须为 1011。
- 放入后 `StateList[0]=1`、`StateList[1]=0`、`Bubble=0`，并立即 `ClearMission(ScChargeBattery)`。
- `Tick` 每 Tick 完成后 `StateList[1]++`、`StateList[2]--`，供电状态下总计 10 Tick；到 0 后 `MissionType=24`。0.2.6 在每次推进前调用 `HoldTickWhilePowerCut`，断电期间计时暂停。
- 取出时电池改为物品 1015 并进入玩家背包。

`Server.Game.Boiler`：

- `SubType=0` 是调温锅炉，要求 `StateList[0]==1` 且手持 1028，用于完成任务 14。
- `SubType=1` 是制冰机：
  - 状态 1 收 E 后变为状态 2，`StateList[1]=20`、`StateList[2]=0`。
  - 供电状态下 20 Tick 后状态 3；0.2.6 的 `TickIceMaker` 在断电期间调用 `HoldTickWhilePowerCut` 暂停进度。
  - 状态 3 收 E 生成物品 1028，并回到状态 1。

`Server.Game.Mushroom`：

- 任务 28 的两次槽位输入完成后，`StateList[0]=2`、`StateList[5]=7`、`StateList[6]=0`，每 Tick 增加 `StateList[6]`。
- 7 个供电 Tick 后生成物品 1026；0.2.6 的 `TickMushroom` 在断电期间暂停计时。

`Server.Game.Lever`：

- `LeverOperating`：首次交互打开全部 operating door，`State=1`，登记 5 Tick 后锁定门并恢复 `State=0`。
- `LeverAutomaticLeft/Right`：打开对应自动门，`State=1`，3 Tick 后锁定门并恢复 `State=0`。
- `LeverTeleport/TeleportPark`：传送到输入列表中第一根相同 `LeverType` 的拉杆位置。
- `InteractLock` 等运行期条件仍需客户端提示与导航边共同校验。

### 11.7 小游戏与长任务机制

当前任务目录记录的直接事实：

- 任务 1 手术：正常客户端完成 `UI_SurgeryPopup` 缝合轨迹后延迟 1 秒发送 `C_INTERACT_MISSION`。
- 任务 7：`Craft` 交互后立即进入 `NextType=8` 的 `UI_CraftPopup` 小游戏。
- 任务 8：`C_HANDLE_CRAFT` 需要 `IsSuccess=true`。
- 任务 16：手持 1039；`Player.Tick` 在移动速度 `>= Speed*0.15` 时每 Tick 累加 `Hand.Value+2`，否则 `+1`；达到 24 后变为 1040 并触发任务 22。奔跑约 12 Tick，步行约 24 Tick。
- 任务 21：需要手持 1030，且 `MissionType`/`Bubble` 对应条件；1030 来自任务 30 完成后的 Cauldron 两段各 15 Tick 产物。
- 任务 22：DrinkStatue，手持 1040，`StateList[1]!=1`。
- 任务 34：Nintendo 进入后变为 `PackmanController`，客户端按 0.25 秒或位移 0.5 发送 `C_HANDLE_NINTENDO`，按洗牌后的 2-5 顺序吃 4 枚币；错误吃币会重置。0.2.6 的 `Nintendo.Interact` 在区域断电时拒绝开始小游戏，并新增 `OnPowerCut` 结束逻辑。
- 任务 37：服务端 `InteractMorse` 不校验输入内容；正常客户端打开 `UI_MorseCodePopup`，至少播放 6 个短/长信号，输入完成后经 `2+2+2` 秒判定提交。当前 `AiInteractionTiming.MorseCompletionDelay` 用 `5-15` 秒总随机替代输入交互时长。
- 任务 40：交互 Fishing 进入 `C_HANDLE_FISHING`；Waiting 随机 3-10 秒，Bite 窗口 2 秒，CatchIntro 1 秒，Reeling 每次 E 增加 0.08、每秒衰减 0.12；成功后 `IsPlaying=false, IsSuccess=true`。

### 11.8 角色能力

当前 `evidence.roleCapabilities` 和模组执行逻辑对应关系：

| 角色 | 命题 | 伪造照片 | 投票完成判定 | 尸体 Q 搬运 | 电箱 Q 破坏 | 发信机 |
| --- | --- | --- | --- | --- | --- | --- |
| `white` | 本人或自己持有线索 | 否 | 计入 | 否 | 否 | 可占用并发送 DeviceChat |
| `black` | 任意内容 | 是 | 计入 | 是 | 是 | 可占用 |
| `mastermind` | 本人或自己持有线索 | 否 | 不计入 | 否 | 是 | 可占用 |

`S_NOTIFY_BLACK` 只在该 AI 存活时进入其队伍信息。`team` 段不会对白方视图输出。

0.2.6 补充规则：

- `Server.Game.Player.IsTrickPowerCut` 对 `WarpTrick` 返回当前断电状态；普通目标作案和尸体作案中的 `WarpTrick` 在断电时被拒绝。
- `Server.Game.Warp.Interact` 在断电时直接返回；`Warp.CorpseRevealMs` 在供电时为 3100ms，断电时为 0。
- `HostPacketHandler.RelayNormalChat` 在 0.2.6 允许存活玩家于 `Survive`/`Detective` 阶段发送 `NormalChat`；存活/调查阶段死亡玩家的普通聊天只发给非 Dummy 死亡玩家（含发送者）。

### 11.9 交互包构造与派发

`AiRuntime` 的普通设备交互统一走 `BuildInteract`：

1. 通过 `Server.Game.DeviceManager.Instance.GetDeviceById(deviceId)` 获取目标。
2. 将 `EDeviceType` 转为名称；`ChatDevice` 保持 `ChatDevice`，`DeadlyTrickStage` 保持 `DeadlyTrickStage`。
3. 反射查找 `Protocol.C_INTERACT_<TYPE>`；二阶段处理查找 `Protocol.C_HANDLE_<TYPE>`。
4. 优先写入 `<Type>Id` 属性，其次 `DeviceId`，再次任意以 `Id` 结尾且可写的 `int` 属性。
5. 若包存在 `IsSecret`，设为 `false`。
6. 创建失败、包不存在或找不到 ID 字段时返回结构化中文错误。

当前特殊覆盖：

- `Door`：`C_INTERACT_DOOR { DoorId }`，检查阶段与 `StateList[0]==2` 锁定。
- `Mission`：Morse 任务 37 使用 `C_INTERACT_MISSION` 延迟包；手术任务 1 在 Faithful 且状态 2 时拒绝。
- `Corpse`：生存期 `C_INTERACT_CORPSE { CorpseId }`；调查期进入 `C_SCAN_DEVICE` 延迟 2 秒。
- `Cabinet`：`C_INTERACT_CABINET { CabinetId, Type=HideCabinet|ExitCabinet }`。
- `ItemHolder`：`C_ACQUIRE_ITEM { ItemId=ItemHolder.DeviceId }`。
- `ChatDevice`：复用 `C_INTERACT_CHATDEVICE` 并通过 `SetOccupiedChatDevice` 记录当前 AI 占用。
- `Storage`：写入 `Index`。
- `Cancer`：写入 `Index`。
- `Mushroom`：写入 `Index`。
- `Miner`：写入 `Color`。
- `Fusebox`：修复走 `C_INTERACT_FUSEBOX` 且等待状态条件；破坏走 `C_DESTROY_EVIDENCE` 而非设备交互。
- 技能：`C_USE_SKILL { TargetId, TargetPos }`。
- 破坏证据：`C_DESTROY_EVIDENCE { DeviceId }`。
- 擦除时间线剪影：`C_TIMELINE_ERASE { Time, Figure }`。
- 攻击：`C_KILL_PLAYER { TargetId }`。
- 投票：`C_HANDLE_TRIAL { Type=VotePlayer|SkipVote, Value=targetId|0 }`。
- 命题：`C_SUBMIT_PROPOSITION { Info=PropositionInfo }`。
- 裁判屏：`C_TRIAL_SCREEN_PHOTO`、`C_TRIAL_SCREEN_STATEMENT`、`C_TRIAL_SCREEN_TIME`。
- 拍照：当前视野走 `AiPhotoCapture`；过去视走 `AiPastPhotoRenderer`；提交时使用 `C_CHAT_PHOTO` 的 `PhotoId/Forged/RecordTime/RoomId/Pos/Data` 字段。

0.2.6 协议与执行差异：

- `HostPacketHandler.Handle_C_TIMELINE_ERASE` 已变为空实现；当前 `C_TIMELINE_ERASE` 映射仍可发送，但服务端不执行擦除。
- `ItemManager.DropItem` 在生成 `ItemHolder` 前会把物品 `4003` 转换为 `4002`；其他非药水物品仍按原 `DataId/MissionType` 生成落点。
- `MissionManager.ClearAllMission` 在 0.2.6 发送的 `S_ENDING_CAMERA` 新增 `BlackIds` 和 `MastermindId`，并按 `SchoolElevator.GraduationSeconds` 延迟进入 `TotalResult`。

## 12. 任务逐项现状表

下表字段来自 `ai-player/src/taskCatalog.json` 和当前 `taskCoverage().auto`。

表内等待值对应当前 0.2.5.1 任务模型。0.2.6 中需要供电的产物处理按供电 Tick 推进：任务 2/20 的配药台 5 Tick、任务 14 的锅炉 20 Tick、任务 23 的充电器 10 Tick、任务 28 的蘑菇 7 Tick 都会在断电期间暂停；任务 26 的 Warp 交付与任务 34 的 Nintendo 开始会在断电时被拒绝。

| 类型 | 名称 | 分值 | 分类 | 服务端等待 | 清除后等待 | 当前自动集合 | 当前实现状态 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `1` | 手术实习 | 5 | minigame | 0 | 0 | 否 | 需要 `UI_SurgeryPopup`；Faithful 明确拒绝直接提交 |
| `2` | 制造杀菌喷雾 | 4 | multiInteract | 0 | 5 | 是 | 无序花朵配对；两朵交付后任务清除，1025 由 Cancer 在供电状态下 5 Tick 后生成 |
| `3` | 启动采矿机 | 4 | multiInteract | 0 | 0 | 是 | Miner 两次拉杆，第二次携带目标 `color` |
| `4` | 超自然现象控制 | 7 | multiInteract | 0 | 0 | 是 | 6 支蜡烛按书状态向量调整到 0/1/2 |
| `6` | 能源收集 | 3 | multiInteract | 0 | 0 | 否 | 需要手持 1032-1034 且匹配服务端随机 `_requiredList` |
| `7` | 能源加工 | 3 | clientTimedE | 0 | 0 | 否 | 需要手持随机 1032-1034，进入后立即启动任务 8 小游戏 |
| `8` | 能源加工 | 5 | minigame | 无 | 0 | 否 | 需要 `UI_CraftPopup` 的 `C_HANDLE_CRAFT` 成功 |
| `10` | 采集变异数据 | 3 | singleE | 0 | 0 | 是 | Sample 单次 E，实机已清除 |
| `11` | 基础术式研究 | 2 | singleE | 0 | 0 | 是 | Storage/Rune 搬运与状态向量 |
| `12` | 基础术式研究 | 7 | singleE | 0 | 0 | 是 | 同为单次 E 安全子集 |
| `13` | 激活黑洞 | 7 | singleE | 0 | 0 | 是 | 单次 E 安全子集 |
| `14` | 调节室内温度 | 3 | waitThenInteract | 20 | 0 | 否 | 目前生成 advisory 等待候选，`auto=false`；0.2.6 的 20 Tick 在断电期间暂停 |
| `15` | 制造以太饮料 | 3 | multiInteract | 0 | 0 | 是 | DrinkTable 无序花朵配对 |
| `16` | 制造以太饮料 | 4 | movement | 无 | 0 | 否 | 需要先有 1039 并通过移动累加 24 |
| `17` | 网络系统维护 | 3 | singleE | 0 | 0 | 是 | Storage 取 1008，Computer 交付 |
| `18` | 手术实习 | 4 | singleE | 0 | 0 | 是 | Harvest 取 1009，Mission 交付 |
| `20` | 制造杀菌喷雾 | 3 | singleE | 0 | 0 | 是 | 从 Storage/ItemHolder 取 1025 并交付 Mission |
| `21` | 炼金术实习 | 3 | singleE | 0 | 0 | 否 | 需要 1030 与对应 Bubble/StateList；依赖任务 30 产物 |
| `22` | 制造以太饮料 | 2 | singleE | 0 | 0 | 否 | 需要 1040 并在 DrinkStatue 交互；依赖任务 16 产物 |
| `23` | 电池充电 | -3 | singleE | 0 | 10 | 是 | 将 1011 放入 Charger；供电状态下 10 Tick 后可取 1015，断电期间暂停 |
| `25` | 电池搬运 | 3 | singleE | 0 | 0 | 是 | 1015 到 Miner |
| `26` | 电池搬运 | 3 | singleE | 0 | 0 | 是 | 1015 到 Warp；0.2.6 断电时 Warp 交互被拒绝 |
| `27` | 电池搬运 | 3 | singleE | 0 | 0 | 是 | 1015 到 Bio |
| `28` | 炼金术实习 | 3 | multiInteract | 0 | 7 | 是 | Mushroom 槽位顺序放入，已完成实机清除；0.2.6 的 7 Tick 在断电期间暂停 |
| `30` | 炼金术实习 | 3 | singleE | 0 | 30 | 是 | 1026 到 Alchemist；产物 1030 供任务 21 |
| `31` | 炼金术实习（未实现） | 3 | unimplemented | 无 | 0 | 否 | 原版任务表无启动和清除点，明确不可达 |
| `34` | 配对测试 | 3 | minigame | 无 | 0 | 否 | 需要 NintendoController 与 `C_HANDLE_NINTENDO` 顺序吃币；0.2.6 断电时不能开始 |
| `35` | 制造混合物 | 3 | multiInteract | 0 | 0 | 是 | Potion 固定颜色顺序；实机经过多次尝试但完整清除未在最近日志捕获 |
| `36` | 魔力供应 | 3 | singleE | 0 | 0 | 是 | Storage 取 1051/1052，Occult 交付 |
| `37` | 秘密信号传输 | 3 | clientTimedE | 0 | 0 | 是 | Morse，模组用 5-15 秒随机总延迟 |
| `40` | 水生生物捕获 | 4 | minigame | 无 | 0 | 否 | 需要 Fishing 状态机、随机咬钩与 Reeling 输入 |

当前实现已经存在的任务模板分类：

```text
carry            11, 17, 18, 20, 23, 25, 26, 27, 30, 36
unordered_pair   2, 15
ordered_sequence 28, 35, 3
state_vector     4
Morse timing     37
```

## 13. 需求能力与现有代码对应表

| 需求能力 | 当前已有实现 | 当前缺口 |
| --- | --- | --- |
| 正常准备 | `ready` 意图、`C_READY`、`self.ready` 透传、Node 只发送一次准备 | 无已观测重复准备问题 |
| 随机选人 | `AutoPickRandom=true`、`C_PICK_CHARACTER(-2)`、`AiPickInfo` | `AutoPickCharacter` 固定选人代码仍存在但编译默认关闭 |
| 正常移动 | 物理替身、整图净空、`C_MOVE`、速度守卫 | 门动画后仍有暂时不连通失败 |
| 正常交互 | 原版 `SearchInteractDevice` 与提示方法校验 | 重叠矩形时原版会选中其他设备；业务层尚未完成所有候选切换 |
| 白方任务 | 20 项自动支持、结构化搬运/配对/序列、异步等待 | 11 项未自动支持，其中 4 项小游戏、1 项移动、1 项等待、1 项不可达、4 项依赖链/特殊物品 |
| 搜尸与报告 | 白方生存期派生 `discover/report`；`C_DISCOVER_CORPSE/C_INTERACT_CORPSE` | 多人抢占和完整生存流程未实机验证 |
| 黑方作案 | 攻击提案、孤立度筛选、持刀检查、软目标接近 | 没有独立的可见性/声音/逃生路线/藏尸点机会规划器 |
| 黑方善后 | 破坏证据、破坏电箱、可选拖尸、尸体藏匿点接口 | `autoHideCorpse=false`；无完整清理-撤离-建立不在场证明闭环 |
| 黑幕辅助 | 队伍面板、顺投、黑幕策略、电箱破坏与技能接口 | 未实机验证黑幕完整路线与团队协作 |
| 调查取证 | 扫描、设备线索、时间线、照片、过去视渲染、伪剪影接口 | 主要 MCP/Brain 仍拒绝伪造照片；调查阶段自动规划不完整；渲染未实机验证 |
| 审判发言 | 模型系统提示、会议分析、发言/命题/照片/投票工具 | 仓库内无自动 LLM 调用循环，需外部 Agent 驱动 |
| 跟踪/盯梢 | 可用地图、视野、导航与任意目标点 | 无独立跟踪/观察策略和风险退出规则 |
| 人类速度与延迟 | `HumanPacer`、模组速度系数、交互冷却、Morse 延时 | 部分任务使用固定等待，未完全由服务端状态驱动 |
| 防作弊/合法视图 | 逐 AI 观察过滤、原版提示校验、服务端包处理、FastLocal 独立模式 | 模组与游戏同进程，当前没有编译期隔离；主要依赖代码约束和测试 |
| 外部控制器重启 | 心跳超时安全停机、会话保留、重新轮询 state/events | Node 任务/证据/策略在内存；没有磁盘恢复文件 |
| 游戏进程重启 | 下一局重新创建 | 模组会话与观察不持久化 |
| 热调整 | Node 策略/任务/证据模块可通过重启外部进程更新 | C# 执行层、协议、导航、渲染均需重新构建 DLL 并重启游戏 |
| 0.2.6 兼容构建 | `fix/0.2.6-compat@cd061a0` 已适配游戏 0.2.6 并针对 Steam 最新程序集构建通过；正式副本和测试副本已部署 `DT_Tools 0.2.6.2` | 兼容提交尚未合并到 AI 分支；AI 照片、光照、擦除、聊天和断电定时尚未迁移 |
| 工作区测试副本 | `.tmps/dt-ai-client/game` 已升级到 0.2.6，并同步正式副本的 0.2.6.2/1.5.1/0.1.0 兼容模组 | 部署的 `DT_Tools 0.2.6.2` 不含 AI 类型或 AI 接口；副本升级后尚未启动 |

## 14. 主要入口文件

- 模组入口：`src/Plugin.cs`
- AI 运行时：`src/Game/AiPlayers/AiRuntime.cs`
- 观察模型：`src/Game/AiPlayers/AiHub.cs`
- 合成会话：`src/Game/AiPlayers/AiSession.cs`
- 提示校验：`src/Game/AiPlayers/AiPromptScope.cs`
- 物理寻路：`src/Game/AiPlayers/AiPhysicalNavigator.cs`、`AiFineGrid.cs`
- 导航图：`src/Game/AiPlayers/AiNavGraph.cs`
- 模组 HTTP：`src/WebConsole/Api/AiApi.cs`
- Node 运行时：`ai-player/src/core.js`
- 策略：`ai-player/src/policies.js`
- 任务：`ai-player/src/tasks.js`、`mission-adapters.js`、`taskCatalog.json`
- 会议：`ai-player/src/meeting.js`、`evidence.js`
- Agent 接口：`ai-player/src/mcp.js`、`cli.js`、`prompts.js`、`agent-middleware.js`
- 自动整局：`ai-player/src/auto-round.js`、`auto-mission.js`
- 测试：`ai-player/tests/`、`tests/AiPlayers.Tests/Program.cs`
- 隔离测试副本说明：`.tmps/dt-ai-client/README.md`

