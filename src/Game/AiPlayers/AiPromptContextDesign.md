# AI 原版靠近提示与目标选择复用设计（0.2.4）

> 状态：设计稿，只读研究结论。不修改任何共享 C#，不构建；后续实现应另开任务并遵守 `src/Game/AiPlayers/**` 写权限。所有行号以 `.tmps/decomp-024b` 反编译源码为准。

## 1. 结论

1. **不要逐条件镜像原版提示**。当前 `AiRuntime.PressContextE/PressContextQ` 的条件阶梯只能覆盖已核对的分支，会随设备子类型、角色、阶段、手持物与客户端本地状态继续漂移。
2. **推荐路线：Harmony 作用域参数化（PromptScope）+ 未激活的代理 `MyPlayer`**。
   - 原版提示选择直接调用 `DeviceManager.SearchInteractDevice`，由 `DeviceBase.IsValidDevice` 进入原版 `GetInteractMessageBase` / `GetDetectiveUseMessage` / `GetInteractSabotageMessageBase` 及各设备重写（88 个提示方法，33 个直接读 `Managers.Player.MyPlayer`）。
   - 只在 **同步提示求值期间** 把 6 个 `MyPlayer` 成员、7 个 `GameManagerEX` 成员与设备提示标志重定向到每 AI `PromptContext`；不改原版条件、不写房主真实 `MyPlayer`/设备对象状态。
   - 目标选择仍调用原版 `SearchInteractDevice`，用一个**未激活 GameObject 上的 `MyPlayer` 代理**提供 `transform.position` 与 `InteractDevice/Index` 槽位；拦截该方法里的接触、广播与 operating-door 副作用。
3. **不采用完整 `MyPlayer`/`Inventory` 实例复制作为第一步**。原版只有一个 `PlayerManager.MyPlayer`（`PlayerManager.cs:30`，在 `Spawn(S_ENTER_GAME)` 里由 `Instantiate("Player").GetOrAddComponent<MyPlayer>()` 建立，`PlayerManager.cs:287-293`），绑定相机/输入/UI/Spine/物理；复制多份会引入远大于提示求值的 Unity 生命周期和宿主可见副作用。
4. **不调用原版动作方法**（`InteractBase`/`UseDetectiveBase`/`UseSabotageBase`/`Scan`/`SearchCorpse`）。这些方法会操作本机键盘、UI、接触材质、网络客户端 `GameServer.Send` 或相机；AI 发包仍走 `AiRuntime.Inject` 注入 `HostPeerSession`。本设计只复用「目标选择 + 提示/可用性判定」。

## 2. 原版调用链（0.2.4）

| 环节 | 位置 | 说明 |
| --- | --- | --- |
| 默认键 | `KeyBindings.cs:7-22` | E = `Interact`，Q = `Special`，F = `UseItem` 等（`DEFAULTS` 顺序） |
| 每帧输入 | `MyPlayer.cs:2048-2101` `InputInteract` | `SearchInteractDevice(this, Inventory.HasTablet())`；`InteractHold.Tick`；E 按下 → `InteractBase`；Q（Special）→ `GetDetectiveUseMessage`/`UseDetectiveBase` → 黑/暗 `UseSabotageBase` 等 |
| 持握长按 | `InteractHold.cs:5,39-110` | 0.6s 按住进度；读取全局 `KeyBindings`，并调用 `GetInteractMessageBase` |
| 目标选择 | `DeviceManager.cs:760-846` | 遍历 `Cache`（或 `_alwaysInteractDevices`）、叠加 `Managers.Player.Players` 中 `Carry` 玩家、`TimelineSilhouette.Active`，按 `Rects`/`transform.position` 命中、`IsInteractable`（`933-948`）过滤、优先 Corpse/Player，再选矩形中心最近 |
| 提示判定 | `DeviceBase.cs:563-598` `GetInteractMessageBase` | 设 `IsActiveInteractKey`；优先 `IsScanTarget`（`Bubble==-1`，`129-137`）→ 扫描提示；再检查 `IsAlive`、Survive 黑暗、`ShouldExamine`、DetectiveViewer，最后调用具体设备 `GetInteractMessage` |
| Q 的侦探用途 | `DeviceBase.cs:600-613` `GetDetectiveUseMessage` | 在 Detective 且 `IsScanTarget` 时临时 `_skipScan=true`，调用 `GetInteractMessageBase` 取得「非扫描」用途文本，并设 `IsActiveDetectiveUseKey` |
| Q 的破坏用途 | `DeviceBase.cs:642-658` `GetInteractSabotageMessageBase`、`729-744` `GetInteractSabotageMessage` | 仅存活的 Dark/Black；`IsInteractSabotageState()`（默认 Survive，`:747-752`）；`GetInteractSabotageMessage` 检查 `IsDestroyEvidenceTarget`、非自动矩形、状态非 Sit/Hide/Carry/Mining/FishingState、`HasDestroyableClue()` |
| 有效性 | `DeviceBase.cs:660-668` `IsValidDevice` | `GetInteractMessageBase` 为空时退回 `GetInteractSabotageMessageBase` |
| 各设备重写 | 例：`Cabinet.cs:109,134,143,159`、`Corpse.cs:333,372`、`Armory.cs:264,296`、`Fusebox.cs:76,100`、`Vent.cs:46`、`ItemHolder.cs:33`、`Door.cs:314`、`Computer.cs:91` | 直接读 `Managers.Player.MyPlayer` 与 `Managers.Game`；本设计不逐个重写这些条件 |
| 尸体自动发现 | `DeviceManager.cs:982-1024` `SearchCorpse` | 读 `MyPlayer.PublicInfo.Pos`、`PlayerFOVRect`、相机中心与 `Physics2D.Raycast`，并直接向客户端 `GameServer.Send`；**不复用**，继续由中间层显式 `discover` 意图触发 |

## 3. 依赖核对：哪些必须隔离，哪些可参数化

### 3.1 原版提示方法的依赖统计（静态扫描 88 个 `GetInteractMessage*/IsExamineState/IsInteractSabotageState/IsValidDevice` 等方法）

- 直接出现 `Managers.Game.*` 67 次；`Managers.Player.*` 41 次；`Managers.GetText` 30 次；`Managers.Device` 3 次；`Managers.GetRuleTutorialText` 2 次。
- 直接访问 `Managers.Player.MyPlayer` 的方法 33 个；其成员只有：
  `HandItemId` 17 次、`State` 11 次、`Color` 4 次、`Inventory` 3 次、`Controller` 2 次、`PublicInfo` 1 次。
- `Inventory` 仅用于 `HasTablet()` 与 `Weapon.DataId`（`Armory.cs:284,310`、`Cabinet.cs:159`、`Lever.cs:228`、`Mirror.cs:185`）；`Controller` 仅用于 `Nintendo.cs:101,201,205`；`PublicInfo.PlayerId` 用于 `ChatDevice.cs:224` 与 `Summon.cs:328`。
- **结论**：提示求值所需的「玩家上下文」很小，可参数化；不需要 90% 的 `MyPlayer` 行为，也不需要真实 `Inventory` UI。

### 3.2 全局/客户端对象依赖

| 依赖 | 位置 | 是否可随 PromptScope 参数化 | 备注 |
| --- | --- | --- | --- |
| `PlayerManager.MyPlayer` 单例 | `PlayerManager.cs:30`（生成 `:287-293`，清理 `:152-156`） | 是：Patch getter 在 scope 内返回代理 `MyPlayer` | 返回类型必须仍是 `MyPlayer`，见 §4.1 代理对象 |
| `MyPlayer.Color` / `Player.State` / `Player.HandItemId` / `Player.PublicInfo` | `MyPlayer.cs:164`、`Player.cs:491`、`Player.cs:430`、`Player.cs:345` | 是：只对代理实例生效的 getter Prefix | 不要改真实宿主 `MyPlayer` |
| `MyPlayer.Inventory`、`MyPlayer.Controller` | `MyPlayer.cs:92,132` | 是：代理返回上下文 `Inventory` 与 `Controller` 占位 | `new Inventory(proxy)` 很轻（`Inventory.cs:17-22`），但 `HasTablet` 读 UI（`:36-43`），需在 scope 内覆盖为 `ctx.HasTablet`；`Weapon.DataId` 由上下文注入 |
| `GameManagerEX` 的 State / IsAlive / IsSpectator / Darkness / RemainDeviceScan / IsUnlimitedScan / WeaponPickupLocked | `GameManagerEX.cs:66,87,130,242,246,346,348` | 是：scope 内 getter 返回 `PromptContext` 值 | 提示方法只读，不调用写方法；这些值来自 AI 自己的合法观察（`AiHub` / 服务端公开状态），不是宿主本地状态 |
| `Managers.GetText` / `Managers.Data.TextDic`（`ShouldExamine` `DeviceBase.cs:554-560`） | 语言文本、任务提示数据 | 否（只读、全局一致） | 返回文本使用本机语言；对 AI 展示/行动判定可接受 |
| `Managers.Device` 的 `IsCorpseTrickLocked` | `DeviceBase`/`Corpse.cs:333-360` | 否（只读，宿主客户端镜像） | 若后续发现客户端镜像与 AI 观察不一致，改为 `PromptScope` 查询 `AiHub` |
| `DeviceManager.Cache` / `Devices` / `Temporary` / `_alwaysInteractDevices` | `DeviceManager.cs:14-28` | 部分：对象与 `Rects` 来自宿主客户端 | `Rects`（`DeviceBase.cs:27`）与 `DeviceData` 是静态世界数据；可共享读取 |
| `gameObject.activeSelf` | `SearchInteractDevice` `:784`，自动交互 `:870`，尸体发现 `:994` | **必须隔离** | 根对象由宿主 `Managers.SetActive`/`Managers.Device.SetActive`（`:1022-1026`）与 UI/回放状态控制；不是每 AI 视图。第一阶段：仅当宿主设备根 active 且处于正常玩法帧时求值；最终方案需把 AI 可见性（`AiHub` 已知设备）通过 `filter` 传入，禁止把 inactive 作为 AI 视角 |
| `Managers.Player.Players` | `DeviceManager.cs:766-773`、`GhostFollow.cs:221-239` | **部分/必须隔离** | 宿主客户端的 `Players` 是「除本机 MyPlayer 外的远端玩家」；不同 AI 的「自己」不同，且宿主自己是否在字典中与 AI 视角不同。用于 `Carry` 玩家补入与 GhostFollow；第一阶段用 `filter` 并把 GhostFollow 关闭，长期需要按 AI 视角构建候选 |
| `TimelineSilhouette.Active` / `Managers.Timeline.IsLost` | `DeviceManager.cs:776-782` | **必须隔离** | 这是宿主本地时间线回放状态；AI 不应因宿主打开回放而看不到设备。scope 内必须屏蔽该分支（或由云 `PromptContext` 提供每 AI 时间线状态） |
| `GhostFollow.FindCandidate` | `GhostFollow.cs:221-239`（在 `SearchInteractDevice:827-833` 调用） | 必须隔离 | 依赖宿主 `GhostFollow.IsBusy/CanUse` 与 `MyPlayer.transform.position`；第一阶段 scope 内返回 null |
| `KeyBindings` / `InteractHold` | `InteractHold.cs:62-66`、`MyPlayer.cs:2050-2101` | **不复用** | 全局键盘与持握计时不可按 AI 隔离；AI 的按键/2 秒扫描延迟由 `AiRuntime.PendingPress` 调度，长按 0.6s 如需支持由中间层/运行时实现 |
| `DeviceBase` 提示标志（`IsActiveInteractKey`、`IsActiveInteractSabotageKey`、`IsActiveDetectiveUseKey`） | `DeviceBase.cs:51,77,167`、赋值 `:565-586,610-611,657` | **必须隔离** | 共享设备对象会被各 AI 求值互相覆盖，也会污染宿主 UI；scope 内改为每设备影子字典（按 `DeviceBase` 引用）并在离开 scope 恢复/不写原字段 |
| `DeviceBase._skipScan` | `DeviceBase.cs:15,133,607-610,622-623` | **必须隔离/临时保存** | `GetDetectiveUseMessage` 会临时置 true；异常时不会恢复（原版无 try/finally）。scope 内调用后必须反射恢复或快照全部设备字段；仅主线程同步执行 |
| `MyPlayer.InteractDevice` setter 副作用 | `MyPlayer.cs:134-159` | **必须隔离** | setter 会 `EndContact()`/`StartContact()`（设备材质/UI 弹窗，`DeviceBase.cs:432-441`）并 `BroadcastSceneEvent`；scope 内代理 setter 只写 `PromptScope` 选中槽位，不触碰设备与广播 |
| `DeviceManager.SetContactOperatingDoor` / `_contactOperatingDoor` | `DeviceManager.cs:838,966-977` | **必须隔离** | scope 内 Prefix 跳过；否则会修改宿主 operating-door 接触材质并保留 `_contactOperatingDoor` |
| `GameManagerEX.BroadcastSceneEvent(ShowInteractText)` | `DeviceManager.cs:839-842`、`MyPlayer.cs:142-157` | **必须隔离** | scope 内 Prefix 跳过，避免 AI 求值触发宿主 UI 事件/刷新 |
| 具体设备提示重写里的客户端本地状态 | 例：`Armory._isAnim`（`Armory.cs:264-280`）、`Corpse` 的 `Managers.Device.IsCorpseTrickLocked`、`Computer` 的 `StateList` | 只读共享 | 正常玩法帧与服务器广播同步；需列入验收清单（开弹窗/回放/拍照模式时 AI 求值行为） |

### 3.3 不能参数化、必须保持「AI 自己」的值

| `PromptContext` 字段 | 来源（AI 合法观察或服务端公开状态） | 0.2.4 消费点 |
| --- | --- | --- |
| `PlayerId` | `AiSelfInfo.PlayerId` | ChatDevice `GetInteractMessage`（`:224`）、Summon（`:328`） |
| `Position` | 服务端 `Player.PublicInfo.Pos`（仅用于当前帧目标距离） | `SearchInteractDevice` 的 `player.transform.position`、`HasValidManualRect` |
| `Color` | 服务端 `Player.Color` / `AiSelfInfo.Color` | 黑方破坏/搬运提示、`Armory`、`Vent`、`GetInteractSabotageMessageBase` |
| `State` | `AiSelfInfo.State`（由 `S_MODIFY_PLAYER` 观察） | 各设备 `GetInteractMessage` 与 `GetInteractSabotageMessage` |
| `HandItemId` | `AiSelfInfo.HandItemId` | 17 处提示（武器、道具、Barrier 等） |
| `HasTablet`、`WeaponDataId`、`HasController` | 中间层设备/本地 UI 状态；AI 无真实 UI，`HasTablet` 取 `Client.TabletOpen`，`WeaponDataId` 取己方武器观察 | `Inventory.HasTablet()`、`Inventory.Weapon.DataId`、`Nintendo.Controller` |
| `IsAlive` / `IsSpectator` / `IsGhost` | 服务端 `Player.IsAlive` / `PublicInfo.IsGhost` / `IsSpectator`；`IsGhost` 与客户端 `Managers.Game.IsAlive` 语义必须对齐验证 | `GetInteractMessageBase`、`GetInteractSabotageMessageBase`、`IsScanTarget` 提示 |
| `GameState`、`Darkness`、`RemainDeviceScan`、`IsUnlimitedScan`、`WeaponPickupLocked` | 服务端 `GameRoom.State`、阶段/光照广播、`GameManagerEX` 同源字段；`Darkness` 需从 AI 观察的区域光照推导或服务端公开状态 | `Managers.Game.*` 读取 |

## 4. 可行路线（按风险/成本排序）

### 4.1 路线 A（推荐起步）：Harmony 作用域参数化 + 未激活代理 `MyPlayer`

**核心**：不复制真实 `MyPlayer`，只创建 `new GameObject("AiPromptProxy")`，先 `SetActive(false)` 再 `AddComponent<MyPlayer>()`，把 `transform.position` 设为 AI 坐标；返回类型仍满足原版签名。全部 `MyPlayer`/`GameManagerEX` getter 与 `InteractDevice/Index` 只在 `PromptScope.Current != null` 时重定向，且实例 getter 只在 `__instance == Proxy` 时生效。Scope 由 `using` 保证 `finally` 恢复；仅主线程调用。

**API 草图（设计，不落盘）**：

```csharp
internal sealed class PromptContext
{
    public string AiId;
    public int PlayerId;
    public Vector2 Position;
    public EPlayerColor Color;
    public EPlayerState State;
    public int HandItemId;
    public bool HasTablet;
    public int WeaponDataId;
    public bool HasController;
    public bool IsAlive, IsSpectator, IsGhost;
    public EGameState GameState;
    public bool Darkness, IsUnlimitedScan, WeaponPickupLocked;
    public int RemainDeviceScan;
    public Func<DeviceBase, bool> DeviceFilter; // 可选：只允许 AiHub 已知设备
}

internal struct PromptProbe
{
    public int DeviceId, Index;
    public string InteractText;       // E 提示（扫描/普通/Examine/Viewer）
    public bool CanInteract;          // GetInteractMessageBase 非空 && IsActiveInteractKey
    public bool IsScanTarget;
    public string DetectiveUseText;   // Detective 且 ScanTarget 时原版 Q 用途文本
    public bool CanDetectiveUse;
    public string SabotageText;       // Q 破坏/搬运等提示
    public bool CanSabotage;
}

internal static class NativePrompt
{
    public static bool TrySelect(PromptContext ctx, out DeviceBase device, out int index);
    public static PromptProbe Probe(PromptContext ctx, DeviceBase device, int index);
    public static string GetText(PromptContext ctx, DeviceBase device, int index, bool detectiveUse = false);
}
```

**最小实现步骤**：
1. 新文件 `AiPromptContext`（仅新增文件；先不改行为）：`PromptContext`、`PromptScope`（`[ThreadStatic]` 当前实例 + 重入计数）、影子 `DevicePromptFlags` 字典、`Attach`/`Dispose`。
2. 建代理：`EnsureProxy()` 创建未激活 `MyPlayer` GameObject 与 `new Inventory(proxy)`（`Inventory.cs:17-22`）；`SearchInteractDevice` 前仅改 `proxy.transform.position = ctx.Position`；不激活、不销毁（或销毁时防 `OnDestroy` 副作用，需实机验证）。
3. 加 Harmony Prefix（全部先判 `PromptScope.Active`，再判 `__instance == Proxy` 或 `__instance == Managers.Game`）：
   - `PlayerManager.get_MyPlayer` → `Proxy`；
   - `MyPlayer.get_Color`、`Player.get_State`、`MyPlayer.get_HandItemId`、`Player.get_PublicInfo` → 上下文值；
   - `MyPlayer.get_Inventory` → `scope.Inventory`；`Inventory.HasTablet()`、`Inventory.get_Weapon` → 上下文值；
   - `MyPlayer.get_Controller` → 上下文控制器占位/空；
   - `MyPlayer.get_InteractDevice`/`set_InteractDevice`、`get_InteractDeviceIndex`/`set_InteractDeviceIndex` → scope 槽位（不执行接触/广播）；
   - `GameManagerEX` 七个 getter（`State/IsAlive/IsSpectator/Darkness/RemainDeviceScan/IsUnlimitedScan/WeaponPickupLocked`）→ 上下文值；
   - `DeviceBase` 三个 `IsActive*` getter/setter → scope 影子字典（按设备引用）；`GetInteractSabotageMessageBase` 写标志也在影子中。
4. 加隔离 Prefix：`DeviceManager.SetContactOperatingDoor` 跳过；`GameManagerEX.BroadcastSceneEvent` 在 scope 内跳过；`GhostFollow.FindCandidate` 在 scope 内返回 null；`DeviceBase.StartContact`/`EndContact` 若经其它路径被调用也跳过（或依赖 InteractDevice setter 已被拦截）。
5. `Probe`：`Enter(ctx)` → 设 `proxy.transform.position` →（可选）把设备 `DevicePromptFlags` 清零 → 调 `device.GetInteractMessageBase(i)`、`device.GetDetectiveUseMessage(i)`、`device.GetInteractSabotageMessageBase(i)` → 读影子 flags → 返回 `PromptProbe`；**不调用** `InteractBase`/`Use*Base`/`Scan`。
6. `TrySelect`：`Enter(ctx)` → `Managers.Device.SearchInteractDevice(proxy, isInteractLock: ctx.HasTablet, filter: ctx.DeviceFilter)`（若 `ctx.State == Carry` 按原版 `UpdateCarry` 调 `SearchInteractDeviceDuringCarry(proxy)` 或相同的 Door/Auto filter，`DeviceManager.cs:848-851`、`MyPlayer.cs:1607-1628`）→ 读取 scope 槽位得到 `device/index` → `Probe` 选定目标 → 恢复 scope。返回的设备必须是 `ctx.DeviceFilter` 允许且 `AiHub.TryGetDevice` 已知的设备；如果不一致，说明宿主客户端对象与 AI 观察不一致，直接失败并记录原因。
7. 接入 `AiRuntime`（后续任务）：用 `NativePrompt.TrySelect` 替换 `PressContextE` / `PressContextQ` 的手写条件；E/Q 对应「E 提示非空 / Q detective use / Q sabotage 提示」的选择；仍由既有网络注入表把动作映射为 `C_*` 包，仍保留 `PendingPress` 2 秒扫描、阶段/中止清理与旧意图兼容。

**优点**：提示文本与可用性完全由原版重写决定；新增设备/版本升级自动跟随；AI 侧不再按 `DeviceType` 手写条件。

**风险/限制**：依赖未激活代理 `MyPlayer` 行为、Harmony 覆盖完整性、宿主客户端设备镜像（`activeSelf`、`Players` 列表、`Timeline` 状态）；详见 §6/§7。

### 4.2 路线 B：独立完整 `MyPlayer`/`Inventory` 客户端上下文（高成本）

- 每个 AI 创建真实 `MyPlayer` + `Inventory` + 相机/输入隔离（或每 AI 一个无头 Unity 客户端实例），直接在其上运行原版 `InputInteract`/`SearchInteractDevice`/提示方法与 `InteractBase`/`UseSabotageBase`。
- 0.2.4 只有一个 `PlayerManager.MyPlayer`，`PlayerManager.Spawn` 直接 `Instantiate("Player")`（`PlayerManager.cs:287-293`），并绑定 `FollowCamera.Target`、`PlayerManager` 事件、`MyPlayer` UI/输入；多份实例需重写/绕过整套单例和相机/UI/网络发送，且 `Inventory.HasTablet()` 读 `Managers.Tablet.Tablet` UI（`Inventory.cs:36-43`）。
- **评价**：保真度最高，但工作量和崩溃面远大于收益；建议只作为长期「完整虚拟客户端」方向，不作为本次提示复用起步；若要做也只做**数据层隔离**（`PromptContext`），不要实例化真实 `MyPlayer` 预制体。

### 4.3 路线 C：真实客户端多实例 / 独立客户端进程（最保真，超出插件内范围）

- 每个 AI 一个真实游戏客户端/进程，或宿主侧启动多个 headless Unity 客户端；原版脚本、提示、目标选择、动作发送全部原生运行，模组只需集中控制每个客户端（自动 ready/输入）。
- 优点：无 Harmony/代理/镜像风险；缺点：需 Steam/会话/多进程管理、显存 CPU、输入注入、客户端登录/反作弊与端口协调，无法在单插件内轻量运行；仅适合专用实验机。

### 4.4 备选 B2：若未激活代理不可用，改为 Harmony Transpiler 参数化 `SearchInteractDevice`

- 保留 `PromptScope` 与提示方法参数化；仅把 `SearchInteractDevice` 里对 `player.transform.position`、`player.InteractDevice/Index`、`GhostFollow.FindCandidate` 的 IL 调用替换为 `PromptScope` 存取器，继续执行原方法体（不复制选择循环）。
- 比代理方案更依赖 IL 形态（0.2.4 反编译项与 Unity 版本），但不需要构造 `MyPlayer`；若代理在 Unity 中因组件限制失败，这是第二选择。
- **不接受** 把 `SearchInteractDevice` 的选择循环复制为 mod 自己的逐行版本（那是「镜像目标选择」，不满足复用要求）。

## 5. 与 `AiRuntime` 现有实现的关系

- 现有 `AiRuntime.cs` 的 `TryExecutePress`/`PressContextE`/`PressContextQ` 是任务-13 的最小可用映射；它们是**逐条件镜像**，应在本设计落地后被替换为原版提示判定。
- 保留现有：
  - `PendingPress`（`Message/DueAt/Reason`、Tick 到期 Inject、阶段/Abort/死亡清理）；
  - `AiHub` 合法观察（`TryFindNearestDevice`、`HasKnownDestroyableClue`、`GetDevice`）；
  - 服务端注入（`Inject` 走 `HostPeerSession`）与旧意图兼容；
  - 角色/阶段门禁（存活、非旁观）作为 AI 安全策略，**优先级高于**原版提示文本，不得因为原版方法返回提示就绕过 `IsSpectator` 等检查。
- 目标选择若使用 `TrySelect`，应把原版选中的 `DeviceId` 与 `AiHub.TryGetDevice` 做一次交集校验；原版 `SearchInteractDevice` 在宿主客户端 `Cache` 上运行，可能包含 AI 未观察到的隐藏对象，必须用 `ctx.DeviceFilter`（来自 `AiHub` 已知/合法可见设备）过滤。

## 6. 必须实机验证项

1. **代理对象可行性**：`SetActive(false)` 的裸 GameObject 加 `MyPlayer` 后，Unity 是否不调用 `Awake/Start/OnEnable/Update`；`AddComponent<MyPlayer>` 是否因 `Player` 要求的组件/序列化字段而报错；不销毁代理时是否残留；若销毁是否触发 `Player.OnDestroy`（`Player.cs:2438`）副作用。
2. **Harmony 覆盖验证**：`PlayerManager.get_MyPlayer`、`MyPlayer.get_Color`（`MyPlayer.cs:164`）、`Player.get_State`（`:491`）、`MyPlayer.get_HandItemId`（覆盖 `Player.cs:430`）、`Player.get_PublicInfo`（`:345`）、`MyPlayer.get_Inventory/Controller`、`Inventory.HasTablet`/`get_Weapon`、`GameManagerEX` 七个 getter 是否全部被命中；用临时诊断计数验证求值中没有任何真实宿主状态被读取。
3. **零房主副作用**：打开宿主自己的交互/弹窗/平板/时间线/拍照模式时调用 `TrySelect/Probe`；确认宿主 `MyPlayer.InteractDevice`、`InteractDeviceIndex`、`_contactOperatingDoor`、设备材质/弹窗、`IsActive*` 标志、`_skipScan`、UI `ShowInteractText` 事件、`DeviceBase.DevicePopup` 均无变化；连续调用两次结果一致。
4. **目标选择一致性**：同一帧把某个真实玩家与 AI 放在同位置；对比原版 `MyPlayer` 的 `InteractDevice/Index` 与 `TrySelect` 结果（覆盖 Corpse/Cabinet/Door/ItemHolder/scan-target/Armory/ChatDevice/携带尸体/自动设备）；验证 80 单位思路由原版 Rects 取代后实际命中集合。
5. **`activeSelf`/Timeline/Players 差异**：宿主在 `TimelinePastView`（`TimelineSilhouette.Active`）、回放/拍照/UI 关闭设备根时，AI 仍应能按 AI 观察求值或明确拒绝；确认 `ctx.DeviceFilter` 能阻断宿主可见但 AI 不可见的设备；修正 `Carry` 的 `Players` 差异。
6. **原版提示分支回归**：对 `Mission/Lever/Warp/Computer/Charger/Boiler` 等普通设备逐个对照 `DeviceBase.GetInteractMessageBase` 与各设备 `GetInteractMessage` 输出，确认文本/可用性一致（不要求逐条件复制）。
7. **Q 分支**：验证 `GetDetectiveUseMessage`（Detective + `Bubble==-1`）与 `GetInteractSabotageMessageBase`（黑方 Corpse 搬运、Black/Dark 破坏证据）在原版提示层与 `AiRuntime` 发包层之间的一致性，且不误触发 `UseDetectiveBase`/`UseSabotageBase` 动作。
8. **性能**：对 N 个 AI 每帧/每次按键运行 `SearchInteractDevice` 的成本（遍历 `Cache` × `Rects` + 提示文本）；若过高，缓存到 `AiRuntime` 求值帧或只在 `press` 意图时求值。

## 7. 主要风险（按优先级）

| 风险 | 级别 | 说明/缓解 |
| --- | --- | --- |
| 代理 `MyPlayer` 的 Unity 生命周期/销毁副作用 | 高 | 先做 §6.1 原型验证；必要时用 4.4 transpiler 备选；绝不实例化 `Player` 预制体 |
| 宿主客户端设备对象/`activeSelf` 与 AI 合法观察不一致 | 高 | `ctx.DeviceFilter` 只放 `AiHub` 已知设备；`activeSelf` 根关闭时拒绝求值并记录原因；后续需要按 AI 视图构建设备快照 |
| 漏打 getter patch 导致读宿主真实 `MyPlayer`/`Game` 值 | 高 | 用反射/Harmony 补丁清单 + 运行时诊断（每 getter 命中次数）验收；`PromptScope` 外全部原行为 |
| 共享设备标志/`_skipScan`/接触/广播副作用 | 高 | 影子 flags、跳过 `SetContactOperatingDoor`/`BroadcastSceneEvent`/`GhostFollow`；异常用 `try/finally` 恢复；仅主线程同步 |
| `Players` 集合按宿主视角而非 AI 视角（GhostFollow/携带玩家） | 中 | 第一阶段关闭 GhostFollow 与仅用 `filter`；长期按 AI 视角扩展 scope 虚拟玩家输入 |
| 原版提示依赖的客户端本地状态（`_isAnim`、弹窗、回放、动画） | 中 | 正常玩法帧验证；非正常 UI 模式下退化为显式失败，不猜 |
| Harmony 补丁与后续游戏版本/其他 mod 冲突 | 中 | 所有 Prefix 加 `PromptScope.Active` 早退；用唯一 owner/标签；版本升级复核行号；避免 patch 宽泛方法（`BroadcastSceneEvent` 只跳过 scope 内） |
| 性能/分配（伪 `PromptProbe`、每帧 `SearchInteractDevice`） | 中 | 仅按 `press` 意图触发；复用 `PromptProbe`；不逐帧探测全部设备 |
| `Managers.SetText`/文本 key 依赖游戏语言 | 低 | 返回 `Managers.GetText` 文本；需要 key 级语义时优先取 `GetInteractMessage` 文本做展示、用 flags 做动作判定 |

## 8. 推荐决策

- 先以 **路线 A（§4.1）** 做原型：只加用于验证的独立 `PromptScope`/补丁（新文件、可控开关），不碰现有 `AiRuntime` 行为，跑通 §6.1-6.4 后再替换 `PressContextE/Q` 的条件镜像。
- 路线 B（完整 `MyPlayer` 实例）与路线 C（真实客户端多实例）仅作为长期/专用机器方案；当前插件内不实例化 `Player` 预制体。
- 若代理方案在实机失败，转 4.4 的 transpiler 参数化或先只复用提示方法（`GetInteractMessageBase/Detective/Sabotage`）并将目标选择留在 `AiHub` 侧（需明确标注这不是完整的原版 `SearchInteractDevice` 复用）。

### 附：本设计核对的关键 0.2.4 行号索引

`KeyBindings.cs:7-22`、`MyPlayer.cs:134-160`（InteractDevice）、`:164`（Color）、`:2048-2101`（InputInteract）、`:1607-1628`（Carry）、`:2426-2440`（Ghost E）；`Player.cs:345,430,491,519`；`PlayerManager.cs:30,46,152-156,287-293`；`Managers.cs:13-19,84-90`；`GameManagerEX.cs:66,87,130,242,246,346,348,1087,1124`；`DeviceManager.cs:14-28,154-215,760-846,848-851,933-948,966-977,982-1024,1022-1026`；`DeviceBase.cs:15,27,51,77,129-137,167,432-441,526-540,549-561,563-598,600-613,615-632,634-640,642-658,660-668,687-712,729-752`；`Inventory.cs:17-22,36-43`；`InteractHold.cs:5,39-110`；`GhostFollow.cs:221-239`；`TimelineSilhouette.cs:132-152`；设备重写示例：`Cabinet.cs:109,134,143,159`、`Corpse.cs:333,372`、`Armory.cs:264,284,296,310`、`Fusebox.cs:76,100`、`ItemHolder.cs:33`、`Door.cs:314`、`Vent.cs:46`、`ChatDevice.cs:224`、`Nintendo.cs:101,201,205`、`Summon.cs:328`。
