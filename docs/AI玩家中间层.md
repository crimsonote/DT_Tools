# AI 玩家中间层

## 目标与边界

AI 玩家由三层组成：

| 层 | 位置 | 职责 |
| --- | --- | --- |
| 模组观察/执行层 | `src/Game/AiPlayers/` | 用非 Dummy 的合成玩家会话接收服务端包，保存正常玩家可见的状态与事件；在主线程按人类节奏执行移动、交互、扫码、发言、投票等低级意图 |
| 中间层 | `ai-player/src/` | 独立 Node.js 进程；维护世界模型、类人节奏、优先级调度、策略、会议推理和 LLM 计划编译 |
| 中间层服务 | `ai-player/src/agent-middleware.js` | 统一装配心率、安全停机、异步任务、资源租约、空间点与不在场证明；不直接访问 Unity |
| LLM 接口层 | `ai-player/src/mcp.js`、`cli.js` | MCP stdio 与本地 HTTP API；新增目标、策略、点位、决策和中断高层入口 |

模组不引用中间层程序集，中间层不引用游戏程序集。模组只使用 `DT_Tools.Core.Json` 序列化；API 写操作经 `WebConsole.RunOnMain` 进入主线程。

## 模组侧

### 合成玩家

- `AiSession` 通过 `HostPeerSession`、`ObjectUtils.CreatePlayer`、`GameRoom.Players.Add` 创建非 Dummy 玩家，并补发 `S_ADD_PLAYER`、`S_READY`、`S_SET_HOST`。合成玩家会像正常玩家一样进入存活人数、准备判定、投票完成判定与结算统计。
- 创建前检查房间处于大厅、未处于 `IsTransitioning`、房间容量、`MaxAiPlayers`、16 座位与 `MapData.StartPosList.Count`。`StartPosList.Count` 为 0 时拒绝创建，避免 `GameStart` 多参与者越界。
- `AiRuntime` 在主线程协程中处理阶段切换、自动回 `C_COMPLETE_PACKET`、选角阶段自动 `C_PICK_CHARACTER`（默认开启，可在配置中关闭）、意图队列、类人移动和所有发包。
- 移动使用原版 `Player` 预制体创建隐藏物理替身，清除 X/Y 冻结约束并使用共享 `Physics2D` 的碰撞体与 `Rigidbody2D` 驱动；`C_MOVE` 只上报实体实际位置的结果，不能绕过碰撞。
- 物理导航由 `AiPhysicalNavigator` 在整张地图上一次完成：`AiFineGrid` 以 16 像素格保存角色净空，格占用由真实 `Physics2D` 碰撞体与“角色碰撞盒加一格覆盖范围”求交得到；`AiGrid` 只提供粗地图边界与可通行索引，不再承担分段寻路。A* 一次求出跨房间完整路线，每段再用完整角色净空盒做连续 `BoxCast` 和端点重叠复核。
- 普通门、操作门与左右自动门都按 `DeviceState` 监测；门状态变化只重算门附近受角色碰撞盒覆盖的格子。运行时到达路径节点后才换向，避免提前转弯切入未经复核的墙角。
- 设备接近点来自客户端实际使用的交互矩形：门读取 `DoorData.Interacts`，其他设备读取 `DeviceData.Interacts` / `DeviceBase.Rects`；候选点与导航共用 `AiPhysicsGeometry` 的角色碰撞盒、安全边和碰撞层过滤，再按最远点分散，供导航边、任务规划器和自定义点校验共同使用。
- 合成玩家只能在大厅或结算阶段移除；对局中移除会改变存活人数与结算。对局中被外部踢出或离房时，下一次 Tick 会清理本地会话，避免僵尸 ACK。

### 观察过滤

观察层的原则是“玩家收得到不等于玩家看得见”。以下字段在进入 `AiHub` 前被丢弃或延后：

| 包 | 处理 |
| --- | --- |
| `S_CORPSE_META` | 状态 JSON 只保留 `CorpseId`、`IsReport`、`DiscoverdDone`；`DeadTime/IsReport` 另存为逐 AI 时间线隐藏规则内部输入；`BlackId`、`DeadPos`、`ReporterId`、`DiscoveredIds`、`DiscoverTime`、`RecordTime` 不进入状态和事件 |
| `S_DEADLY_TRICK` | 不消费 `AttackerId` |
| `S_TIMELINE_FRAME` | 每 AI 存 Offset/帧；当前 `AiTimelineRules` 按 0.2.4/0.2.5 的 `TimelineManager.Rebuild` 计算 slots/lost/removed；未报告击杀在 `ObscureUnfoundClue` 下按隐藏窗规则隐藏，不暴露 `Killer/AttackTime`。0.2.6 保留隐藏和丢失帧，但删除用户擦除系统 |
| `S_CHAT_PHOTO` | `Preload=true` 的字节不进入可见照片；正式提交后才进入 `photos` 与照片接口 |
| `S_NOTIFY_BLACK` | 只在自身存活时接收；死者会话里的身份列表不会进入观察 |
| `S_CURRENT_MAP` | 只有 Black 在侦探开场会收到；白方会话不会收到 |
| `S_SCAN_CORPSE` | 保留 `Time/TimeEnd` 显示窗口、位置、报告者等公开字段；死亡时刻只通过该窗口披露，不取 `S_CORPSE_META` 真值 |
| `S_ADD_CLUE` / `S_REMOVE_CLUE` | 只作为证据气泡变化信号；线索内容只来自 `S_SCAN_DEVICE` 或 `S_ADD_MY_CLUES` |
| `S_SCAN_DEVICE` | `S_SCAN_DEVICE` 不带 `DeviceId`，由扫描请求上下文配对，避免伪造设备归属 |
| `S_MOVE` / `S_MODIFY_PLAYER` | 服务端广播全员，但 Snapshot 只给该 AI 合法可见的 `pos`；不可见玩家 `visible=false`、`pos=null`。当前 0.2.5.1 代码中亮区按该 AI 位置的正交矩形，暗区按约 234 的玩家光半径；0.2.6 已改为 `RoomLights`/`MapManager.SetRoomPower` 与 `GameManagerEX.ViewDarkness`，该观察规则尚未迁移。黑/黑幕仅在平板打开且阶段允许时 `seeAll` |
| `S_SABOTAGE_MISSION` | 保存该 AI 实际收到的活跃破坏任务（设备、任务类型、位置）；黑幕的武器位置只来自该 AI 收到的包 |

当前 AI 代码继承 0.2.5 的死亡时间窗口。`Corpse.GetDisplayTime` 是秒级窗口：Tricky/Extreme 未报告时约为 20 秒窗口，Relaxed 未报告也精确；报告后精确。只有第一具非炸弹尸体会启动 50–70 秒的自动侦探计时，后续死亡不单独计时。0.2.6 的对应发送点和实机行为尚未复测。

### 意图

`POST /api/ai/intent` 接受单条或 `intents` 数组。支持：

`moveTo`、`stop`、`wait`、`say`、`emote`、`ready`、`pick`/`pickCharacter`、`interact`、`press`、`tablet`、`repair`、`repairFusebox`、`report`、`discover`、`scan`、`carryCorpse`、`putCorpse`、`destroyEvidence`、`dropItem`、`attack`、`useSkill`、`eraseSilhouette`、`vote`/`skip`、`photo`、`proposition`、`screenPhoto`、`screenStatement`、`screenTime`。

`eraseSilhouette` 在 0.2.6 服务端已经是空处理，保留在当前接口中仅反映旧代码状态。

`tablet` 在 `Lobby`/`Survive`/`Detective` 存活时开合平板；手为空且未抱尸时用 4001 表示可见平板，手持其他物品不覆盖；`Trial` 强制关闭。

`press` 为 `{key:'E'|'Q', targetId?, index?, color?}`；`index` 映射 Storage、Cancer(Compounder) 与 Mushroom 槽位，`color` 映射 Miner 目标灯色。无 targetId 必须由原版靠近提示选出，有 targetId 也必须等于原版当前提示目标。`AiPromptScope` 在同步调用期间用未激活代理 `MyPlayer` 调用原版 `SearchInteractDevice` 与各设备提示方法，并临时切换 `PlayerManager.MyPlayer` 与 `GameManagerEX` 的只读快照字段，调用结束后恢复；指定目标在矩形内且通过原版交互校验时才会发送包。0.2.6 在该选择流程中新增大厅电梯候选和无平板扫描锁定分支，并移除了 `TimelineSilhouette.Active` 候选。

`dropItem` 对应普通手持物的 `C_DROP_ITEM`，服务端在脚下生成带原 `MissionType` 的 `ItemHolder`；物品再用普通 `press E` 对 ItemHolder 发 `C_ACQUIRE_ITEM` 捡回。0.2.6 对数据 ID `4003` 会在生成 `ItemHolder` 前转换为 `4002`。抱尸和搬尸仍使用 `carryCorpse` / `putCorpse`，不与普通物品混用。

`interact.kind` 用于贴合中间层的目标语义：

- `repairFusebox`：仅白方，目标电箱必须为断电状态（`StateList[0] == 9999`），保持默认 10 秒后发 `C_INTERACT_FUSEBOX`。
- `sabotageFusebox`：仅黑/暗，目标电箱必须为通电状态。
- `claimTransmitter`：交互 `ChatDevice`，成功后当前 AI 的 `say` 在生存/调查阶段改发 `DeviceChat`；必须先占住发信机。0.2.6 原版已允许存活玩家在生存/调查阶段发送普通场聊，当前 AI 发送路径尚未迁移。
- `collectEvidence`：发 `C_SCAN_DEVICE`，并用请求上下文给随后的 `S_SCAN_DEVICE` 配对 `DeviceId`。
- `acquireWeapon` / `selectBlack`：交互军械库；后者只允许黑幕，发送 `EArmoryInteractType.SelectBlack`。
- `observe` 等纯观察类目标直接完成，不额外发包。

### 阵营与命题

- 只有 `Color == Black` 可以伪造命题和伪造照片；`Dark`（黑幕）不能。命题是否被接受由服务端 `SubmitProposition` 与 `OnPerjury` 判定，模组不再重复做内容真假检查。
- `S_ATTACK` 等不存在；攻击使用 `C_KILL_PLAYER`，投票使用 `C_HANDLE_TRIAL` 的 `VotePlayer`/`SkipVote`。

## 中间层

### 运行时

`AiRuntime` 以可注入时钟与传输启动轮询循环：拉状态/事件、更新世界模型、根据 `self.color` 同步角色（白/黑/黑幕），再逐 AI 生成策略提案、调度并通过模组意图接口执行。角色不是注册时写死的；选角时被抽为黑幕、生存期拿到刀变黑时都会重建策略并清掉旧任务。

人类节奏在 `human.js`：移动抖动、聊天预算、反应延迟、交互冷却与投票去重。调度器按阶段、优先级与冷却选择任务；计划脚本由 `protocol.compilePlan` 校验后入队，使用相同计划 id 重发是幂等的。

### 自动测试任务与整局驱动

- `AutoMissionDispatcher` 只在 `survive` 阶段读取公开的 `progressMissionTypes` 与设备状态。当前存在可执行的 `taskCoverage().auto` 支持任务时不补发；没有可执行支持任务时，从支持集合按实时设备要求筛选后随机选择一个，经 `/api/run` 发送 `givemission <type>`。静态支持但设备条件未满足的任务不会进入候选，阶段切换时的 `transitioning` 拒绝以 500ms 间隔重试。
- 派发请求进行中不会重复发送；派发成功后等待公开状态出现该任务，确认后持续观察。任务清除后进入下一轮检查，并避免连续选择相同任务。派发失败和未观察到状态时进入冷却，避免请求风暴。
- 任务执行器在同一设备的接近点失败后轮换到其他接近点，再使用备用设备；设备匹配优先使用明确标注当前任务类型的实例，避免未激活的同类型设备干扰。经过门时分别使用进入侧和离开侧接近点；已打开的普通门直接穿过，关闭的门仍走到交互点后按 `E`；相邻门交互区重叠时优先选择远离其他设备接近点的站位。物理移动报告停滞但距目标不超过 64px 时，继续交给原版提示与 `press` 校验；该容差覆盖服务端快照相对物理替身的延迟。
- `dttool auto-round` 确保假人存在，设置 `autoReady`、`autoTasks`、`taskNavMode=fastest`，关闭自动破坏和自动攻击，并跟踪到 `ended` 或返回大厅。脚本不提交逐步移动、开门或交互意图。
- `AI_PLAYER_FAST_TEST=1` 或 `serve --fast-test` 将中间层轮询设为 80ms、外部移动重规划阈值设为 60000ms，并把外部移动/交互等待降至 0。移动进行中不再重发相同目标，避免因模组幂等返回而丢失原意图的 `blocked` 回执；超时后由下一轮任务重新选址。角色移动速度、模组 `InteractGapSeconds`、原版交互提示和服务端状态约束保持不变。
- `AI_PLAYER_AUTO_TEST_MISSIONS=1` 或 `serve --auto-test-missions` 启用自动任务补发。服务日志记录任务清除、任务面板变化、派发成功或被拒绝、动作失败、阶段切换和运行时错误，Agent 只读日志即可跟踪进度。

### 异步任务、空间点与不在场证明

- `AsyncTaskOrchestrator` 允许一个 AI 同时持有多个任务；同一时刻最多一个身体动作。冰机、充电、花朵、蘑菇、坩埚等等待转入 `BackgroundWait` 后释放 AI，等待期间可执行其他任务。
- 任务由 `S_MISSION_CLEAR`、设备状态、手部和存储变化、服务端 Tick 推进。其他玩家完成共享任务或取走资源时，本地对应计划立即失效。
- `ResourceBroker` 提供站位、设备、产物观察和路线四类软租约。它只协调同一个中间层控制的 AI，不约束其他玩家；每次动作前仍须重新观察游戏状态。
- `SpatialRegistry` 同时支持语义点和自定义坐标。模组主线程校验地图范围、房间连通、物理净空和可选可达性；非法坐标不进入任务或导航。
- `AlibiPlanner` 只对白色角色启用，在无紧急任务时从镜子、传送、发信机、成熟花朵和矿物中选择公开可验证行为。`TraceLedger` 按时间槽去重，避免在同一设备同一槽重复刷记录。

### 搬运、配对与客户端完成约束

- 模组公开设备 `subType`，并与 `missionType`、`bubble`、`stateList`、`roomId` 一起供外部规划。`mission-adapters.js` 覆盖长链与普通搬运：电池链 23→25/26/27、喷雾 2→20、蘑菇 28→30，以及 11、17、18、36 等取物交付。
- 搬运长度不按任务编号写死。当前实例的来源设备和目标设备都有房间信息且房间不同则判为长链；同房间为短链；来源未知时保守按长链处理。因此修电脑、送书等任务会随本局实际设备和路线改变分类。
- 持有长链物品时，只有存在当前实例可判定为同房间短链的其他任务，控制器才先执行 `dropItem`、记录物品 ID、完成短任务，再从对应 `ItemHolder` 取回并继续交付。已取回的长链物品不会再次为同一轮短任务反复丢下。
- 2 和 15 按当前未填槽位选择仍需要的花，允许乱序交付；28 固定按 `StateList[1]`、`StateList[2]` 的槽位顺序；35 固定按 `StateList[1]`、`StateList[2]` 的颜色顺序。4 读取书本公开的目标向量，按蜡烛设备号顺序补足 0→1→2 的按键次数。3 第一次拉杆无颜色，第二次发送公开目标色。
- Morse 37 的 `C_INTERACT_MISSION` 由模组延迟发送；从开始交互到提交完成包的总耗时直接在 5–15 秒内随机，平均约 10 秒，不额外叠加固定下限。手术 1 需要 `UI_SurgeryPopup` 缝合小游戏，当前不进入自动子集，Faithful 模式也拒绝直接发送清除包；`FastLocal` 才允许绕过客户端表现直接测试服务端状态转换。

### 会议

`meetingInputFromView` 从模组状态拼装输入，`analyzeMeeting` 输出：

- 对每个玩家分别计算“黑方（杀手）”与“黑幕”的假设评分；
- 由线索、公开陈述、照片、命题、尸体与投票记录列矛盾、追问与行动建议；
- 按 0.2.6 原版规则给出白方/黑方投票建议与黑方顺投顺序。

0.2.6 原版仍没有第二轮投票：`Candidate.ExtendVote` 是未使用字段。会议模块的 `rules.secondVote` 默认 `false`，只在其他规则模组（ClueDetail 的二次投票扩展）明确启用时生成第二轮预案。模组不会伪造第二轮状态。

### 接口

中间层（`dttool serve`，默认 `127.0.0.1:3170`）：

`GET /api/health`、`GET /api/status`、`GET/POST /api/ais`、`DELETE /api/ais/:id`、`GET /api/ais/:id/observe`、`POST /api/ais/:id/plan|cancel|act|intent|intents|meeting`、`POST /api/control`。

新增高层接口：`POST /api/ais/:id/goal|policy|decision|interrupt`、`GET/POST /api/middleware/points`、`GET/POST /api/middleware/tasks`、`POST /api/middleware/tasks/tick|event|execute`、`GET /api/middleware/resources`、`POST /api/middleware/alibi/plan|queue`、`GET /api/middleware/status`。`/api/middleware/status` 的 `autoMission` 字段返回支持任务、当前等待确认项和派发统计。

模组（WebConsole，默认 `127.0.0.1:19450`）：

`GET /api/ai/state`、`GET /api/ai/events`、`GET /api/ai/meta`、`GET /api/ai/photo`、`GET /api/ai/timeline`、`GET /api/ai/nav`、`POST /api/ai/validate-point`、`POST /api/ai/control`、`POST /api/ai/intent`。

`/api/ai/control` 支持 `heartbeat`。心跳租约超时或外部程序调用 `safehold` 时，模组停止移动并暂停合成玩家，但保留游戏内会话；重新收到心跳后恢复被控制器暂停的会话。

`state` 顶层 `phase` 归一为 `lobby/survive/detective/trial/ended`，`phaseRaw` 保留原游戏阶段名；`ais[]` 携带 `self`、`team`、`trial`、`players`、`clues`、`devices`、`corpses`、`statements`、`photos`、`propositions`、`votes`。

## 照片

旧的 `jpegBase64` 上传与 ASCII 证据卡已经移除。侦探阶段 `photo`：无 `time`/`time=0` 渲染当前视野；`time>0` 只接受该 AI 合法且非 lost 的过去帧，`forge:true` 仅 Black 可在合法过去帧生成伪造剪影；照片存入本地相册（负 `shotId`/`recordTime`/`forged`），会议讨论阶段用负数 `photoId/shotId` 提交，`C_CHAT_PHOTO.Forged/RecordTime` 取相册值。过去视 staging、伪造剪影与 URP 离屏渲染尚未实机验证。

当前渲染代码依赖 0.2.6 已删除的 `PlayerLight`、`Player.Light` 和 `DeviceManager.InitialStates`，无法对 0.2.6 程序集编译；0.2.6 的 `PhotoManager.CanEnterPhotoMode` 还增加了 `Timeline.Unlocked` 条件，`TimelinePastView` 的过去视接口也已重构。

## 验证

- 当前 AI 分支对 `0.2.5.1`：模组构建 0 警告 0 错误，C# 纯逻辑 31 项全部通过，Node 测试 180 项全部通过。
- `fix/0.2.6-compat@cd061a0` 对 Steam 最新 `0.2.6` 程序集：构建 0 警告 0 错误；该分支不包含 AI 玩家代码。
- 当前 AI 分支对 Steam 最新 `0.2.6` 程序集：编译失败，`AiPhotoCapture.cs` 与 `AiPastPhotoRenderer.cs` 找不到 `PlayerLight`；签名扫描另外列出 `Player.Light`、`DeviceManager.InitialStates` 和 `GameRoom.EraseSlotLimit`。
- 工作区隔离测试副本 `.tmps/dt-ai-client/game` 已升级到 `0.2.6`，与正式副本游戏文件哈希一致；部署的 `DT_Tools 0.2.6.2` 不包含 AI 类型或 AI 接口，当前不能注册 AI。升级前的 0.2.5.1 文件备份在 `.tmps/dt-ai-client/backup-pre-026-20261231-220838`。
- 升级前 0.2.5.1 测试副本曾完成任务 `#2/#10/#28`，停在 `Survive`；升级后尚未启动测试副本，没有 `0.2.6` 实机记录。
- 仍需验证：`0.2.6` 下的编译与实机运行、其他玩家抢占设备/任务、弱网、会议投票/照片提交与结算后移除。

## 已知限制

- 模组未实现 `C_DEADLY_TRICK`、`C_HAND_WEAPON` 和裁判屏占屏操作；`interact` 的通用设备映射以服务端处理器为准。
- 未实现主机迁移：迁移会把合成 SteamId 带入握手；当前建议迁移前在大厅移除 AI。
- 合成玩家不自动开局；中间层在大厅发送 `ready`，选角阶段由模组自动提交分配角色。
- `S_TRIAL_INFO` 在 0.2.5 无发送点；庭审证据按 `S_SCAN_CORPSE`/`S_SCAN_ARMORY` 与 `S_TRIAL_SCREEN_EVIDENCE` 的公开面处理。0.2.6 的庭审发送点尚未逐项复核。
- 当前 AI 实现仍以 `0.2.5.1` 为基线；Steam 最新游戏和隔离测试副本为 `0.2.6`，兼容修复位于独立分支 `fix/0.2.6-compat`，尚未并入 AI 分支。
- 0.2.6 的时间线擦除、光照、照片、断电设备计时、普通场聊和 `S_ENDING_CAMERA` 新字段尚未并入当前 AI 实现。
- `.tmps/dt-ai-client` 不是 Git 分支或工作树，而是使用 Goldberg 与 `ClientIsolation` 隔离的本地测试副本；当前游戏和兼容插件已升级到 `0.2.6`，AI 测试功能尚未迁移。
