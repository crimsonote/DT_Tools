# 项目结构

记录当前仓库的目录结构、组件职责、依赖边界与版本库状态。

## 目录树

```text
DT_Tools/
├── .github/workflows/     build.yml、release.yml
├── Managed/               游戏原始托管程序集（167 个 dll）
├── libs/                  第三方依赖库（当前仅有 .gitkeep）
├── skills/                adhd-ste、occam-razor、untrusted-input-security
├── ai-player/             独立 Node.js 20 中间层（零运行时依赖）
├── src/                   插件项目、核心、功能、命令、自动化与控制台
│   ├── Core/              Engine、配置、特性、日志、路径与协程宿主
│   ├── Features/          110 个功能目录、365 个源文件
│   ├── Commands/          44 个命令目录与 7 个基础设施文件、共 56 条命令
│   ├── Automation/        4 个自动化模块与宿主、驱动，共 22 个源文件
│   ├── WebConsole/        HTTP/WebSocket 控制台、MCP 桥接与 AiApi
│   ├── Game/              游戏侧封装、AiPlayers/、Gamepad/ 与 WebTablet/
│   └── WebUI/             WebUI 构建产物（构建生成，已被忽略）
├── tests/tools/           开发辅助工具
├── tests/AiPlayers.Tests/ AI 整图物理净空、守卫与时间线纯逻辑测试
├── docs/                 本地机制文档（观战者机制.md）
├── webui/                 WebUI 源码（Vite + Vue 3，122 个文件）
├── AGENTS.md
├── LICENSE
└── .gitignore
```

当前实现分支为 `feat/ai-player-bridge`，已并入 0.2.6 适配并使用 `0.2.6.2` 的 `Managed/` 程序集；目录结构以上游 `src/` 布局为准。

## 组件职责

| 路径 | 职责 |
| --- | --- |
| `src/DT_Tools.csproj` | 插件项目文件，`TargetFramework` 为 `netstandard2.1`，`AssemblyName` 为 `DT_Tools`，`Version` 为 `0.2.6.2`。引用 `Managed/` 下的 `Assembly-CSharp.dll`、`Google.Protobuf.dll`、`Unity.TextMeshPro.dll`、`UnityEngine.dll`、`UnityEngine.CoreModule.dll`、`DissonanceVoip.dll`、`UnityEngine.ImageConversionModule.dll`、`UnityEngine.Physics2DModule.dll`、`UnityEngine.UI.dll`、`UnityEngine.AudioModule.dll`、`UnityEngine.VideoModule.dll`、`UnityEngine.UIModule.dll`、`UnityEngine.IMGUIModule.dll`、`UnityEngine.InputLegacyModule.dll`、`UnityEngine.TextRenderingModule.dll`、`UnityEngine.UnityWebRequestModule.dll`、`UnityEngine.UnityWebRequestAudioModule.dll`、`com.rlabrecque.steamworks.net.dll`、`Newtonsoft.Json.dll`、`spine-csharp.dll`、`spine-unity.dll`；`System.Drawing.dll` 以 `GameDrawing` 别名引用。内嵌 `Features/SitOnChairs/data/` 的 7 个数据文件并在构建前校验存在性。`BuildWebUI` 目标在构建前用 `npm ci` 与 `npm run build` 把 `webui/` 输出到 `src/WebUI/`，`DT_CopyWebUI` 在构建后复制到输出目录 `WebUI/`。`PackageReference` 为 `BepInEx.Analyzers`、`BepInEx.Core`、`BepInEx.PluginInfoProps`、`HarmonyX`。 |
| `src/Plugin.cs` | BepInEx 入口，初始化配置目录与协程宿主，调用 `Engine.Load` 加载核心链并调用 `CommandRegistry.Load()` 注册命令；随后启动 `AutomationRunner`、`WebConsole` 与 MCP 桥接，三者各自按配置开关决定是否启动；订阅 `Application.quitting` 在退出时调用 `GamepadService.Stop`。 |
| `src/Log.cs` | 标签化日志写入，维护全局与按标签的环形缓冲。 |
| `src/Core/Engine/` | `Engine` 负责声明发现、配置绑定与补丁挂载；`FeatureLoader` 负责反射发现、Harmony 挂载与 Enabled 回调。 |
| `src/Core/Config/` | 配置特性绑定、配置项元数据、配置段读写与可选值来源。 |
| `src/Core/Attributes/` | 功能、模块、配置段与标签的声明特性及标签目录。 |
| `src/Core/Log/` | 日志条目、命令会话标识与环形缓冲实现。 |
| `src/Core/DtPaths.cs`、`src/Core/CoroutineHost.cs` | 配置目录路径与主线程协程宿主。 |
| `src/Core/Reflect.cs`、`src/Core/Json/Json.cs` | 反射成员访问辅助与轻量 JSON 序列化。 |
| `src/Features/` | 110 个功能目录、365 个源文件；每个目录按功能声明、补丁、运行时逻辑、状态与界面拆分。 |
| `src/Features/BootProgress/` | 大厅启动拆帧：只在 `LobbyScene.OnAssetsLoaded` 前接管，按原顺序逐帧执行 Data、字体、Sound、Steam、Save、Inventory、P2P、大厅 UI、Voice；不减少初始化工作，不改变失败路径。 |
| `src/Features/FakeHandItem/` | 伪造手持外观：纯客户端发送 `C_MODIFY_PLAYER`（`ChangeHandItem`）；优先级为真实 `Inventory.Hand` → 真实 `Inventory.Weapon`（发武器对象 ID 让它常驻显示）→ 配置 TargetDataId（用同 DataId 的真实物品对象 ID 伪造，来源依次为地面 `ItemHolder`、房主 `Server.Game.ItemManager.Items`、非房主 `Server.Game.ItemMirror`）；大厅/选角/生存均生效、任意阵营，保留存活/观战/附身/平板/状态门闩，大厅奖杯由原生 `PublicInfo.HandItemId` 直接展示时不覆盖；三态状态机避免重复发包；下拉数据源复用 `ItemPools.Full`（排除平板 4001、问号花 5001）；1015 与 1032/1033/1034 等风险项仅在下拉标签与日志提示，不阻止使用。 |
| `src/Features/DoorLockServer/` | 锁门服务端功能：配置声明、放行身份枚举、门交互拦截与迁移恢复；使用 `Player.EraseStack`、`SpendEraseStack()`、`EraseCooltime`、`SendEraseState()`。 |
| `src/Features/SabotageButtonUnlock/` | 破坏按钮解锁功能：身份判定、按钮与冷却显示、按键输入、门锁客户端文案；通过反射调用 `DeviceBase.IsInteractSabotageState()`。 |
| `src/Features/SteamQuitFix/` | 退出票据修复：本体 `SteamManager.OnApplicationQuit` 先调用 `SteamAPI.Shutdown`，`Managers.OnDestroy` 之后才取消 WebAPI 票据，触发 `Steamworks is not initialized` 并跳过 `_voice.OnDestroy`；补丁在关停前取消票据，并对关停后的 `InvalidOperationException` 兜底。 |
| `src/Features/WebTablet/` | 平板增强功能：聊天、线索、照片、拍照预算与对局状态的页面注入。 |
| `src/Features/ChatHistory/` | 聊天历史导航；0.2.0 移除了密语频道，仅保留全局聊天与对讲机公开频道。 |
| `src/Features/BlackKillNotify/` | 黑方击杀通报；0.2.0 密语改为无线电，客户端与房主均通过无线电通道发送战报。 |
| `src/Features/GhostInteract/` | 幽灵交互；设备对话仅保留公开频道，私聊参数与密语记录已移除。 |
| `src/Features/TypewriterFloat/` | 打字机消息浮文化；0.2.0 移除了密语气泡 UI，改为插件自建画布浮文。 |
| `src/Features/UnlockMadeline/` | 梅德琳解锁；`UI_PickPopup.SetStanding` 已改为私有枚举参数，补丁不再声明 `animate`。 |
| `src/Features/UnlockCostumes/` | 皮肤全解锁：拦截 `SteamInventorySource.HasItem`，对 `PlayerCostume.ShopItemDefs`（31021/31031）恒真，贯通商店皮肤页的拥有判定、锁定遮罩与切换按钮；不写入获得时间戳。 |
| `src/Commands/` | 命令层：`CommandRegistry`、`CommandContext`、`CommandResult`、`CommandTokenizer`、`DeferredCompletion`、`ICommand`、`AudioSourceArgs` 七个基础设施文件，以及 44 个命令目录、共 56 条命令。 |
| `src/Automation/` | 自动化子系统：`AutomationHost` 总开关与 `AutomationRunner` 每帧驱动，`AutoAcquireWeapon`、`AutoPickCharacter`、`AutoReady`、`AutoSpawnPoint` 四个模块，共 22 个源文件。 |
| `src/WebConsole/` | WebConsole 子系统：HTTP/WebSocket 服务器、鉴权、静态文件、更新服务，`Api/` 下 16 个接口实现，`Mcp/` 下 MCP 桥接与 5 个工具，共 40 个源文件。 |
| `src/WebConsole/Api/AiApi.cs` | AI 玩家 HTTP 面：合法观察、导航图、时间线、控制、意图、点位校验；写操作统一经 `WebConsole.RunOnMain`。 |
| `src/WebUI/` | WebUI 构建产物目录，由 `npm run build` 生成，部署到插件目录的 `WebUI/`；不纳入版本库。 |
| `src/Game/` | 游戏侧访问封装：26 个通用辅助类、`Gamepad/` 手柄输入子系统 19 个文件与 `WebTablet/` 平板数据层 5 个文件。 |
| `src/Game/WebTablet/` | 平板数据层：快照模型、缓存存储、对象读取、头像映射与文案格式化。 |
| `src/Game/AiPlayers/` | 游戏内 AI 桥接：合成普通玩家会话、合法观察过滤、物理替身移动、交互执行、自定义点校验与控制器心跳租约。 |
| `src/Game/AiPlayers/AiPhysicsGeometry.cs` | AI 物理几何唯一定义：从真实角色碰撞体生成带安全边的碰撞盒、碰撞层掩码与静态阻挡判定。 |
| `src/Game/AiPlayers/AiInteractionTiming.cs` | 原版客户端交互流程的纯逻辑时长模型，当前用于生成 Morse 从开始到提交约 10±5 秒的总耗时。 |
| `src/Game/AiPlayers/AiPhysicalNavigator.cs` | 按整张地图和真实 `Physics2D` 碰撞体建立角色净空网格，一次规划完整路线，并按完整净空盒连续复核路径段与门状态变化。 |
| `ai-player/` | 独立 Node.js 中间层：世界模型、路由、策略、会议推理、异步任务、软资源租约、空间点、不在场证明、自动任务补发、整局驱动、MCP 与 HTTP 服务；不引用游戏程序集。 |
| `ai-player/src/policies.js` | 个人策略根据连续可见的位置和导航耗时估计单次交互任务的竞争情况。路由可返回预计耗时、普通门边和特殊通行标志。 |
| `ai-player/src/core.js` | 调度器根据任务面板、清除事件和设备交互条件撤销失效路线。单次交互任务反复穿越同一扇门时，调度器暂缓该设备并请求刷新导航图。 |
| `ai-player/src/witness.js` | 每个会话保存本局个人目击。视图的 `witness` 字段向模型和庭审提供亲见片段与同行迹象。庭审将同行迹象用于追问，不计入投票权重。 |
| `ai-player/src/tasks.js` | 任务候选的 `timing` 字段区分预估路程、本人操作、完成前等待与清除后生产。目录中的完成留痕标记不能代替游戏线索。 |
| `ai-player/src/auto-mission.js` | 测试局任务补发器：读取 `taskCoverage().auto`、公开 `progressMissionTypes` 与实时设备状态，仅无当前可执行受支持任务时随机通过 `/api/run` 调用 `givemission`，带请求互斥、观察确认和失败冷却。 |
| `ai-player/src/auto-round.js` | 自动整局驱动：校验或注册假人、设置自动任务策略、跟踪阶段与任务进度至本局结束。 |
| `ai-player/src/mission-adapters.js` | 任务适配层：把搬运、固定顺序、无序配对、蜡烛状态向量和矿机颜色步骤展开为普通意图；长短链按当前来源与目标实例动态判定。 |
| `docs/AI玩家中间层.md` | AI 中间层的分层边界、观察过滤、任务、空间点、资源与接口说明。 |
| `tests/AiPlayers.Tests/` | 无游戏依赖的 C# 纯逻辑测试，共 31 项，覆盖移动限速、Morse 时长、整图物理净空、斜向擦角、门状态变化、点位校验与时间线规则。 |
| `src/NuGet.Config` | NuGet 源指向 YumeHatsuyuki 镜像。 |
| `Managed/` | 存放游戏原始托管程序集，共 167 个 dll，约 48.85 MB。 |
| `libs/` | 预留第三方依赖库目录，当前只有 `.gitkeep`。 |
| `webui/` | WebUI 源码：Vite + Vue 3，包含 109 个 `src/` 文件、8 个 `public/` 文件与构建配置，构建输出到 `src/WebUI/`。 |
| `skills/` | 指令文件目录，包含 `adhd-ste`、`occam-razor`、`untrusted-input-security` 三个 `SKILL.md`。 |
| `tests/tools/mcp-verify.ps1` | 验证游戏内 MCP 桥接的 PowerShell 脚本，覆盖 initialize、tools/list、工具调用、错误路径与鉴权。 |
| `tests/tools/auto_white_win.py` | Python 独立脚本：通过 DT_Tools MCP 按间隔轮询对局状态，本局存在黑方且存活黑方为 0 时调用 `end_game white`，常驻监控下一局；仅连接房主侧 MCP 时生效。 |
| `tests/tools/nextmusic-dl.mjs` | Node.js 脚本，从 nextmusic 接口按音质参数下载音频文件。 |
| `tests/tools/suggest-tags/` | `net7.0` 控制台工具，`PackageReference` 为 `Microsoft.CodeAnalysis.CSharp` 5.9.0，`NuGet.Config` 指向 YumeHatsuyuki 镜像。程序按旧布局读取 `DT_Tools/DT_Tools.csproj` 与 `tools/suggest-tags/game-map.json`，该路径与新布局不一致。 |
| `.github/workflows/build.yml` | 在 `main` 与版本分支上配置 .NET 与 Node，构建 `src/DT_Tools.csproj`（含 `webui/` 前端构建），上传 `DT_Tools.dll` 与 `WebUI/`。 |
| `.github/workflows/release.yml` | 响应 `v*` tag，按 `src/DT_Tools.csproj` 的 `Version` 校验 tag 与 `main` 历史，构建后将 `DT_Tools.dll` 与 `WebUI/` 打包为 `DT_Tools-<tag>.zip` 并创建 Release。 |

## 依赖边界

- `src/DT_Tools.csproj` 引用 `Managed/` 中的游戏与第三方程序集，清单见组件职责表；`System.Drawing.dll` 仅以 `GameDrawing` 别名提供 `PhotoSend` 使用。
- `src/` 的 NuGet 依赖为 `BepInEx.Core`、`BepInEx.PluginInfoProps`、`HarmonyX`，并启用 `BepInEx.Analyzers`。
- `webui/` 由 `src/DT_Tools.csproj` 的 `BuildWebUI` 目标调用 `npm ci` 与 `npm run build`，输出到 `src/WebUI/`；`files` 路径与 `vite.config.js` 的 `outDir` 必须保持一致。
- `src/WebUI/` 是构建产物，`.gitignore` 已忽略；插件运行时从程序集所在目录的 `WebUI/` 读取静态文件。
- `libs/` 当前为空，`src/` 未引用该目录。
- `Managed/` 与 `libs/` 不被任何工作流直接使用。
- `.github/workflows/` 依赖 `src/DT_Tools.csproj`、`webui/package-lock.json` 及其构建产物路径。
- `tests/tools/` 独立于插件构建，工作流不构建该目录。
- `ai-player/` 只通过本地回环 HTTP 连接 `WebConsole` 的 `/api/ai/*` 接口；模组不引用 Node 程序，Node 中间层不引用游戏程序集。
- `ai-player/` 不保存或读取房主真值；多 AI 的世界模型隔离，`ResourceBroker` 只共享身体冲突与短期资源租约。
- `skills/` 与 `AGENTS.md` 是指令文件，不参与构建。

## 版本库状态

| 路径 | 状态 |
| --- | --- |
| `.github/workflows/build.yml`、`.github/workflows/release.yml` | 已跟踪 |
| `.gitignore`、`LICENSE` | 已跟踪 |
| `src/DT_Tools.csproj`、`src/Plugin.cs`、`src/Log.cs`、`src/Core/` 下 20 个源文件、`src/NuGet.Config` | 已跟踪 |
| `src/Features/` 下 110 个目录、365 个源文件 | 已跟踪 |
| `src/Commands/` 下 44 个目录与 7 个基础设施文件、共 154 个源文件 | 已跟踪 |
| `src/Automation/` 下 22 个源文件 | 已跟踪 |
| `src/WebConsole/` 下 40 个源文件 | 已跟踪 |
| `src/Game/` 下 52 个源文件（含 `Gamepad/` 与 `WebTablet/`） | 已跟踪 |
| `src/Features/SitOnChairs/data/` 下 7 个数据文件 | 已跟踪 |
| `webui/` 下 122 个文件（含 `node_modules/` 被忽略） | 已跟踪 |
| `src/WebUI/` | 构建产物，已忽略 |
| `libs/.gitkeep` | 已跟踪 |
| `tests/tools/` 下 7 个文件 | 已跟踪 |
| `Managed/` 下 167 个 dll | 已跟踪 |
| `AGENTS.md` | 已跟踪 |
| `skills/` 下 3 个 `SKILL.md` | 已跟踪 |
| `ai-player/` | 独立 Node.js 中间层源码与测试 |
| `src/Game/AiPlayers/`、`src/WebConsole/Api/AiApi.cs` | 游戏内 AI 桥接与 HTTP 接口 |
| `tests/AiPlayers.Tests/` | C# 纯逻辑测试 |

`.gitignore` 规则包含 `src/bin/`、`src/obj/`、`src/WebUI/`、`tests/**/bin/`、`tests/**/obj/`、`webui/node_modules/` 与 `ai-player/node_modules/`。这些目录是本地构建产物或依赖缓存，不进入版本库。

当前分支为 `feat/ai-player-bridge`。
