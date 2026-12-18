// 作用：维护伪造手持外观的三态状态机、物品对象源查找、选项枚举、诊断日志与发包；不负责配置声明与补丁挂载。
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using Data;
using DT_Tools.Core;
using DT_Tools.Game;
using HarmonyLib;
using Protocol;
using UnityEngine;

namespace DT_Tools.Features.FakeHandItem
{
    internal static class FakeHandItemLogic
    {
        private const float TickInterval = 0.2f;
        private const float ResendInterval = 1f;
        private const float EmptyLogInterval = 30f;
        private const float GateLogInterval = 10f;

        private enum VisualState
        {
            Unknown,
            Real,
            Fake,
            Empty,
        }

        // 直接复用项目里已有的手持物品池（0.2.0 的 Define 物品 ID 全集）；平板与问号花不是可手持外观。
        private static readonly int[] HandItemIds = ItemPools.Full
            .Where(id => id != Define.ITEM_SMAHO && id != Define.ITEM_ID_QUESTION_FLOWER)
            .ToArray();

        private static readonly HashSet<int> HandItemIdSet = new HashSet<int>(HandItemIds);

        private static readonly Dictionary<int, string> RiskyReasons = new Dictionary<int, string>
        {
            [Define.ITEM_ID_BATTERY_FULL] = "服务端 Bio/Warp 在 Hand 为空时直接读取 player.Hand，会让房主空引用",
            [Define.ITEM_ID_REDMINERAL] = "Collector/Craft 直接按 HandItemId 结算，可无实物推进任务",
            [Define.ITEM_ID_GREENMINERAL] = "Collector/Craft 直接按 HandItemId 结算，可无实物推进任务",
            [Define.ITEM_ID_BLUEMINERAL] = "Collector/Craft 直接按 HandItemId 结算，可无实物推进任务",
        };

        private static VisualState _state = VisualState.Unknown;
        private static bool _hasLast;
        private static int _lastValue;
        private static int _lastDataId;
        private static bool _lastWasFake;
        private static float _lastSendTime;
        private static float _nextTickTime;
        private static float _nextEmptyLogTime;
        private static int _checkedTarget = int.MinValue;
        private static int _riskyHintTarget = int.MinValue;
        private static bool _firstTickLogged;
        private static bool _localOnly;
        private static readonly Dictionary<string, float> _gateLogTimes = new Dictionary<string, float>();

        public static void BindOptions()
            => OptionProviders.Bind(
                Engine.SectionOf<FakeHandItemFeature>(),
                nameof(FakeHandItemFeature.TargetDataId),
                BuildOptions);

        public static void Reset()
        {
            _state = VisualState.Unknown;
            _hasLast = false;
            _lastValue = 0;
            _lastDataId = 0;
            _lastWasFake = false;
            _lastSendTime = 0f;
            _nextTickTime = 0f;
            _nextEmptyLogTime = 0f;
            _checkedTarget = int.MinValue;
            _riskyHintTarget = int.MinValue;
            _firstTickLogged = false;
            _localOnly = false;
            _gateLogTimes.Clear();
        }

        public static void DisableAndClear()
        {
            try
            {
                TryGetContext(out MyPlayer my);
                ClearApplied(my);
            }
            catch (Exception ex)
            {
                Log.Warn<FakeHandItemFeature>(ex, "关闭时清理伪造手持值失败");
            }

            Reset();
        }

        public static void Tick()
        {
            if (!Engine.Enabled<FakeHandItemFeature>())
                return;

            float now = Time.time;
            if (now < _nextTickTime)
                return;
            _nextTickTime = now + TickInterval;

            try
            {
                Evaluate(now);
            }
            catch (Exception ex)
            {
                Log.Warn<FakeHandItemFeature>(ex, "状态刷新失败");
            }
        }

        public static void OnPhaseChanged(EGameState state)
        {
            _state = VisualState.Unknown;
            _hasLast = false;
            _localOnly = false;
            _nextTickTime = 0f;

            if (FakeHandItemFeature.DiagnosticLog)
                Log.Info<FakeHandItemFeature>($"[诊断] 触发点命中：GameManagerEX.State → {state}，状态机已重置，下一 tick 重新评估。");
        }

        public static void OnWeaponInserted(ItemInfo info)
        {
            if (!Engine.Enabled<FakeHandItemFeature>())
                return;

            if (FakeHandItemFeature.DiagnosticLog)
            {
                Log.Info<FakeHandItemFeature>(info == null || info.ObjectId <= 0
                    ? "[诊断] 触发点命中：Inventory.InsertWeapon(null)，武器槽清空，下一帧重新评估。"
                    : $"[诊断] 触发点命中：Inventory.InsertWeapon(DataId={info.DataId}，对象 #{info.ObjectId})，下一帧按优先级重新评估。");
            }

            _state = VisualState.Unknown;
            _nextTickTime = 0f;
        }

        public static void LogEnabledDiagnostics()
        {
            try
            {
                int target = FakeHandItemFeature.TargetDataId;
                if (!TryValidateTarget(target, out ItemData data, out string error))
                {
                    Log.Warn<FakeHandItemFeature>($"[诊断] 配置无效：{error}。请在配置页的可手持物品列表中选择一项，否则只会显示真实的 Hand/Weapon，空手时没有任何伪造外观。{DescribePatch()}");
                    return;
                }

                Log.Info<FakeHandItemFeature>($"[诊断] 已启用：Target={target}（{FormatLabel(target, data)}），可手持=True；{DescribePatch()}。大厅/选角/生存均生效、任意阵营，按 Hand → Weapon → Target 的顺序每 {TickInterval:0.0} 秒评估一次。");
            }
            catch (Exception ex)
            {
                Log.Warn<FakeHandItemFeature>(ex, "[诊断] 启用自检失败");
            }
        }

        public static IReadOnlyList<ConfigOption> BuildOptions()
        {
            var options = new List<ConfigOption>();
            try
            {
                foreach (int id in HandItemIds.OrderBy(i => i))
                {
                    TryGetItemData(id, out ItemData data);
                    string label = data != null ? FormatLabel(id, data) : id.ToString(CultureInfo.InvariantCulture);
                    if (RiskyReasons.TryGetValue(id, out string reason))
                        label += $"（风险：{reason}）";

                    options.Add(new ConfigOption(id.ToString(CultureInfo.InvariantCulture), label));
                }
            }
            catch
            {
            }

            int current = FakeHandItemFeature.TargetDataId;
            if (!HandItemIdSet.Contains(current))
            {
                options.Add(new ConfigOption(
                    current.ToString(CultureInfo.InvariantCulture),
                    $"{current}（不在可手持列表，暂无法确认）"));
            }

            return options;
        }

        private static void Evaluate(float now)
        {
            if (!_firstTickLogged)
            {
                _firstTickLogged = true;
                LogSnapshot(now);
            }

            int target = FakeHandItemFeature.TargetDataId;
            if (!TryValidateTarget(target, out ItemData targetData, out string targetError))
            {
                if (_checkedTarget != target)
                {
                    _checkedTarget = target;
                    Log.Warn<FakeHandItemFeature>($"[诊断] 配置无效：{targetError}；功能不会生效。");
                }

                _state = VisualState.Empty;
                if (TryGetContext(out MyPlayer invalidCtx))
                    ClearApplied(invalidCtx);
                return;
            }

            if (!TryGetContext(out MyPlayer my))
            {
                _state = VisualState.Unknown;
                _hasLast = false;
                LogGate("no-context", "未取到本机玩家/PublicInfo/Inventory", null, now);
                return;
            }

            if (!TryCheckGate(my, out string gateKey, out string gateDetail))
            {
                _state = VisualState.Unknown;
                // 死亡/观战/附身是硬退出，回发 -1；平板、拖尸、采集、钓鱼等由原生接管手持显示，只暂停不插 -1。
                if (gateKey == "dead" || gateKey == "spectator" || gateKey == "possess")
                    ClearApplied(my);
                LogGate(gateKey, gateDetail, my, now);
                return;
            }

            if (RiskyReasons.TryGetValue(target, out string risky) && _riskyHintTarget != target)
            {
                _riskyHintTarget = target;
                Log.Warn<FakeHandItemFeature>($"[诊断] 目标 DataId={target} 存在已知风险：{risky}。功能仍会生效，请自行确认。");
            }

            _checkedTarget = int.MinValue;

            int handData = my.Inventory.Hand.DataId;
            int weaponData = my.Inventory.Weapon.DataId;

            // 原生拔刀：黑方攻击时客户端会发一次武器对象 ID，服务端 1 秒后回落。这一小段先让原生显示武器。
            if (handData != 0 && weaponData != 0
                && my.State == EPlayerState.Attack
                && my.PublicInfo.HandItemId == weaponData)
            {
                if (_state != VisualState.Real)
                {
                    _state = VisualState.Real;
                    _hasLast = false;
                    _lastWasFake = false;
                    _localOnly = false;
                    if (FakeHandItemFeature.DiagnosticLog)
                        Log.Info<FakeHandItemFeature>($"[状态] → Real：原生拔刀显示中（Weapon={weaponData}），暂不覆盖，回落后再按 Hand → Weapon 顺序处理。");
                }
                return;
            }

            if (handData != 0 && my.Inventory.Hand.Info != null && my.Inventory.Hand.Info.ObjectId > 0)
            {
                Apply(my, VisualState.Real, my.Inventory.Hand.Info.ObjectId, handData, "真实手持（Hand）", now);
                return;
            }

            if (weaponData != 0 && my.Inventory.Weapon.Info != null && my.Inventory.Weapon.Info.ObjectId > 0)
            {
                Apply(my, VisualState.Real, my.Inventory.Weapon.Info.ObjectId, weaponData, "真实手持（Weapon，常驻显示）", now);
                return;
            }

            // 大厅名次奖杯：服务端只写 PublicInfo.HandItemId，没有物品对象，只能保持原生显示，不能重发。
            if (IsLobbyTrophy(my))
            {
                if (_state != VisualState.Real || _localOnly)
                {
                    _state = VisualState.Real;
                    _hasLast = false;
                    _lastWasFake = false;
                    _localOnly = false;
                    if (FakeHandItemFeature.DiagnosticLog)
                        Log.Info<FakeHandItemFeature>($"[状态] → Real：大厅奖杯 HandItemId={my.PublicInfo.HandItemId}（原生展示），不覆盖、不发包。");
                }
                return;
            }

            if (!TryFindSource(target, out int fakeObjectId, out string sourceKind))
            {
                // 大厅/选角没有物品对象，服务端会拒绝 C_MODIFY_PLAYER；只能本地显示，别人看不到。
                if (CanLocalOnly())
                {
                    ApplyLocal(my, target, targetData, now);
                    return;
                }

                if (_state != VisualState.Empty || now >= _nextEmptyLogTime)
                {
                    _nextEmptyLogTime = now + EmptyLogInterval;
                    Log.Info<FakeHandItemFeature>(
                        $"[状态] → Empty：未找到 DataId={target}（{FormatLabel(target, targetData)}）的可用物品对象；" +
                        $"{DescribeSources(8)}；Hand={handData}，Weapon={weaponData}，服务端 HandItemId={my.PublicInfo.HandItemId}。" +
                        "请把目标改成场上实际存在的物品 DataId。");
                }

                _state = VisualState.Empty;
                return;
            }

            Apply(my, VisualState.Fake, fakeObjectId, target, $"伪造外观 {FormatLabel(target, targetData)}（源：{sourceKind}）", now);
        }

        private static void ApplyLocal(MyPlayer my, int dataId, ItemData data, float now)
        {
            bool stateChanged = _state != VisualState.Fake || !_localOnly || _lastDataId != dataId;
            _state = VisualState.Fake;

            if (my.PublicInfo.HandItemId != dataId)
                my.HandItemId = dataId;

            if (stateChanged && now >= _nextEmptyLogTime)
            {
                _nextEmptyLogTime = now + EmptyLogInterval;
                Log.Info<FakeHandItemFeature>(
                    $"[状态] → Fake（仅本机）：{FormatLabel(dataId, data)}；大厅/选角没有同 DataId 的物品对象，服务端会拒绝发包，只有自己能看到。");
            }

            _localOnly = true;
            _hasLast = false;
            _lastWasFake = false;
            _lastDataId = dataId;
        }

        private static bool CanLocalOnly()
            => Managers.Game != null
               && (Managers.Game.State == EGameState.Lobby || Managers.Game.State == EGameState.PickCharacter);

        private static void Apply(MyPlayer my, VisualState state, int objectId, int dataId, string reason, float now)
        {
            bool stateChanged = _state != state;
            _state = state;
            int serverBefore = my.PublicInfo.HandItemId;
            bool force = _localOnly;

            if (!force && serverBefore == dataId)
            {
                Remember(objectId, dataId, state == VisualState.Fake);
                if (stateChanged)
                    Log.Info<FakeHandItemFeature>($"[状态] → {state}：{reason}；DataId={dataId}，对象 #{objectId}，服务端 HandItemId 已一致，未发包。");
                return;
            }

            if (_hasLast && _lastValue == objectId && _lastDataId == dataId && now - _lastSendTime < ResendInterval)
                return;

            bool valueChanged = !_hasLast || _lastValue != objectId || _lastDataId != dataId;
            if (!Send(objectId, out string error))
            {
                Log.Warn<FakeHandItemFeature>($"发送 C_MODIFY_PLAYER(ChangeHandItem) 失败（DataId={dataId}，对象 #{objectId}）：{error}");
                return;
            }

            _localOnly = false;
            Remember(objectId, dataId, state == VisualState.Fake);
            _lastSendTime = now;
            if (stateChanged || valueChanged)
                Log.Info<FakeHandItemFeature>($"[状态] → {state}：{reason}；DataId={dataId}，对象 #{objectId}，服务端 HandItemId {serverBefore}→{dataId}，已发 C_MODIFY_PLAYER(ChangeHandItem)。");
        }

        private static void ClearApplied(MyPlayer my)
        {
            if (my == null || my.PublicInfo == null)
                return;

            if (_localOnly)
            {
                int restore = my.Inventory != null && my.Inventory.Hand.DataId != 0
                    ? my.Inventory.Hand.DataId
                    : -1;
                if (my.PublicInfo.HandItemId != restore)
                    my.HandItemId = restore;

                _localOnly = false;
                _hasLast = false;
                _lastWasFake = false;
                return;
            }

            if (!_hasLast || !_lastWasFake)
                return;
            if (my.Inventory != null && my.Inventory.Hand.DataId != 0)
                return;
            if (my.PublicInfo.HandItemId != _lastDataId)
                return;

            if (!Send(-1, out string error))
                Log.Warn<FakeHandItemFeature>($"清理伪造手持值失败：{error}");
            else
                _hasLast = false;
        }

        private static void Remember(int value, int dataId, bool isFake)
        {
            _hasLast = true;
            _lastValue = value;
            _lastDataId = dataId;
            _lastWasFake = isFake;
        }

        private static bool TryFindSource(int dataId, out int objectId, out string kind)
        {
            objectId = 0;
            kind = null;

            var kinds = new Dictionary<int, string>();

            void Consider(int id, string from)
            {
                if (id > 0 && !kinds.ContainsKey(id))
                    kinds[id] = from;
            }

            Dictionary<int, DeviceBase> cache = Managers.Device?.Cache;
            if (cache != null)
            {
                foreach (KeyValuePair<int, DeviceBase> kv in cache)
                {
                    if (!(kv.Value is ItemHolder holder))
                        continue;

                    DeviceInfo info = holder.Info;
                    if (info == null || info.StateList == null || info.StateList.Count == 0)
                        continue;
                    if (info.StateList[0] != dataId)
                        continue;

                    Consider(info.DeviceId, "地面物品");
                }
            }

            if (IsHost())
            {
                List<Server.Game.Item> items = Server.Game.ItemManager.Instance?.Items;
                if (items != null)
                {
                    foreach (Server.Game.Item item in items)
                    {
                        ItemInfo info = item?.Info;
                        if (info == null || info.DataId != dataId)
                            continue;

                        Consider(info.ObjectId, "房主物品表");
                    }
                }
            }

            foreach (Server.Game.ItemMirror.Record record in Server.Game.ItemMirror.GetAll())
            {
                if (record.DataId == dataId)
                    Consider(record.ObjectId, "客户端物品镜像");
            }

            if (kinds.Count == 0)
                return false;

            // 上一次用过的对象仍存在时保持不变，避免手持外观在多个同类物品之间抖动
            int chosen = _hasLast && _lastWasFake && _lastDataId == dataId && kinds.ContainsKey(_lastValue)
                ? _lastValue
                : 0;
            if (chosen == 0)
            {
                chosen = int.MaxValue;
                foreach (int id in kinds.Keys)
                {
                    if (id < chosen)
                        chosen = id;
                }
            }

            objectId = chosen;
            kind = kinds[chosen];
            return true;
        }

        private static bool IsHost()
            => Managers.Host != null && Managers.Host.IsHost;

        private static string DescribeSources(int max)
        {
            var parts = new List<string>();

            int holders = 0;
            var holderIds = new List<int>();
            Dictionary<int, DeviceBase> cache = Managers.Device?.Cache;
            if (cache != null)
            {
                foreach (KeyValuePair<int, DeviceBase> kv in cache)
                {
                    if (!(kv.Value is ItemHolder holder))
                        continue;

                    holders++;
                    DeviceInfo info = holder.Info;
                    if (info == null || info.StateList == null || info.StateList.Count == 0)
                        continue;

                    AddSample(holderIds, info.StateList[0], max);
                }
            }
            parts.Add($"地面 ItemHolder {holders} 个（DataId：{JoinIds(holderIds)}）");

            int mirrorCount = 0;
            var mirrorIds = new List<int>();
            foreach (Server.Game.ItemMirror.Record record in Server.Game.ItemMirror.GetAll())
            {
                mirrorCount++;
                AddSample(mirrorIds, record.DataId, max);
            }
            parts.Add($"客户端物品镜像 {mirrorCount} 条（DataId：{JoinIds(mirrorIds)}）");

            if (IsHost())
            {
                int itemCount = 0;
                var itemIds = new List<int>();
                List<Server.Game.Item> items = Server.Game.ItemManager.Instance?.Items;
                if (items != null)
                {
                    foreach (Server.Game.Item item in items)
                    {
                        if (item?.Info == null)
                            continue;

                        itemCount++;
                        AddSample(itemIds, item.Info.DataId, max);
                    }
                }
                parts.Add($"房主物品表 {itemCount} 件（DataId：{JoinIds(itemIds)}）");
            }
            else
            {
                parts.Add("房主物品表 不可用（非房主）");
            }

            return string.Join("；", parts);
        }

        private static void AddSample(List<int> ids, int id, int max)
        {
            if (ids.Count >= max || ids.Contains(id))
                return;

            ids.Add(id);
        }

        private static string JoinIds(List<int> ids)
            => ids.Count == 0 ? "无" : string.Join(",", ids);

        private static bool TryCheckGate(MyPlayer my, out string key, out string detail)
        {
            key = null;
            detail = null;

            if (my == null || my.PublicInfo == null || my.Inventory == null)
            {
                key = "no-context";
                detail = "未取到本机玩家/PublicInfo/Inventory";
                return false;
            }
            if (Managers.Game == null)
            {
                key = "game-null";
                detail = "Managers.Game 未就绪";
                return false;
            }

            if (!Managers.Game.IsAlive)
            {
                key = "dead";
                detail = "本机已死亡";
                return false;
            }
            if (my.IsSpectator)
            {
                key = "spectator";
                detail = "观战中";
                return false;
            }
            if (my.State == EPlayerState.Possess)
            {
                key = "possess";
                detail = "附身中";
                return false;
            }
            if (TabletOpen())
            {
                key = "tablet";
                detail = "平板打开中（暂停，关闭后补回）";
                return false;
            }

            switch (my.State)
            {
                case EPlayerState.Idle:
                case EPlayerState.Run:
                case EPlayerState.Interact:
                case EPlayerState.Attack:
                case EPlayerState.Knockback:
                case EPlayerState.Sit:
                    return true;
                default:
                    key = "state";
                    detail = $"玩家状态={my.State}（拖尸/采集/钓鱼/施法/扫描/隐藏时不发包）";
                    return false;
            }
        }

        private static void LogGate(string key, string detail, MyPlayer my, float now)
        {
            if (!FakeHandItemFeature.DiagnosticLog)
                return;
            if (_gateLogTimes.TryGetValue(key, out float last) && now - last < GateLogInterval)
                return;
            _gateLogTimes[key] = now;

            Log.Info<FakeHandItemFeature>(
                $"[诊断] 未生效（{key}）：{detail}；阶段={Managers.Game?.State}，Alive={Managers.Game?.IsAlive}，" +
                $"Color={my?.Color}，Spectator={my?.IsSpectator}，PlayerState={my?.State}，Tablet={TabletOpen()}，" +
                $"Hand={my?.Inventory?.Hand?.DataId}，Weapon={my?.Inventory?.Weapon?.DataId}，" +
                $"ServerHand={my?.PublicInfo?.HandItemId}，Target={FakeHandItemFeature.TargetDataId}。");
        }

        private static void LogSnapshot(float now)
        {
            try
            {
                string patch = DescribePatch();
                if (!TryGetContext(out MyPlayer my))
                {
                    Log.Info<FakeHandItemFeature>($"[诊断] Tick 已执行（LateUpdate 补丁生效），但未取到本机玩家；{patch}。");
                    return;
                }

                bool gate = TryCheckGate(my, out string gateKey, out string gateDetail);
                bool targetOk = TryValidateTarget(FakeHandItemFeature.TargetDataId, out _, out string targetError);
                Log.Info<FakeHandItemFeature>(
                    $"[诊断] Tick 已执行（LateUpdate 补丁生效）：Target={FakeHandItemFeature.TargetDataId}" +
                    $"（{(targetOk ? "有效" : targetError)}），阶段={Managers.Game?.State}，Alive={Managers.Game?.IsAlive}，" +
                    $"Color={my.Color}，Spectator={my.IsSpectator}，PlayerState={my.State}，Tablet={TabletOpen()}，" +
                    $"Hand={my.Inventory.Hand.DataId}，Weapon={my.Inventory.Weapon.DataId}，ServerHand={my.PublicInfo.HandItemId}，" +
                    $"Cache={Managers.Device?.Cache?.Count ?? 0}；{DescribeSources(4)}；" +
                    $"门闩={(gate ? "通过" : $"拒绝（{gateKey}：{gateDetail}）")}；{patch}。");
            }
            catch (Exception ex)
            {
                Log.Warn<FakeHandItemFeature>(ex, "[诊断] Tick 快照失败");
            }
        }

        private static string DescribePatch()
        {
            try
            {
                System.Reflection.MethodInfo method = AccessTools.Method(typeof(UI_GameScene), "LateUpdate");
                if (method == null)
                    return "补丁自检=未找到 UI_GameScene.LateUpdate";

                Patches patches = Harmony.GetPatchInfo(method);
                int postfixes = patches?.Postfixes?.Count ?? 0;
                return $"补丁自检=UI_GameScene.LateUpdate postfix {postfixes} 个";
            }
            catch (Exception ex)
            {
                return $"补丁自检失败：{ex.Message}";
            }
        }

        private static bool IsLobbyTrophy(MyPlayer my)
        {
            if (Managers.Game == null || Managers.Game.State != EGameState.Lobby || my?.PublicInfo == null)
                return false;

            int id = my.PublicInfo.HandItemId;
            return id == Define.ITEM_ID_TROPHY_GOLD
                   || id == Define.ITEM_ID_TROPHY_SILVER
                   || id == Define.ITEM_ID_TROPHY_BRONZE;
        }

        private static bool TabletOpen()
        {
            try
            {
                return Managers.Tablet != null
                       && Managers.Tablet.Tablet != null
                       && Managers.Tablet.Tablet.isActiveAndEnabled;
            }
            catch
            {
                return false;
            }
        }

        private static bool TryGetContext(out MyPlayer my)
        {
            my = Managers.Player?.MyPlayer;
            return my != null && my.PublicInfo != null && my.Inventory != null;
        }

        private static bool TryValidateTarget(int dataId, out ItemData data, out string error)
        {
            data = null;
            error = null;

            if (dataId <= 0)
            {
                error = $"TargetDataId={dataId} 为空或未配置";
                return false;
            }
            if (!HandItemIdSet.Contains(dataId))
            {
                error = $"TargetDataId={dataId} 不在可手持物品列表中";
                return false;
            }

            TryGetItemData(dataId, out data);
            return true;
        }

        private static bool TryGetItemData(int dataId, out ItemData data)
        {
            data = null;
            Dictionary<int, ItemData> dic = Managers.Data?.ItemDic;
            return dic != null && dic.TryGetValue(dataId, out data) && data != null;
        }

        private static string FormatLabel(int dataId, ItemData data)
        {
            string name = LocalizedName(data);
            return string.IsNullOrEmpty(name)
                ? dataId.ToString(CultureInfo.InvariantCulture)
                : $"{dataId} {name}";
        }

        private static string LocalizedName(ItemData data)
        {
            if (data == null || string.IsNullOrEmpty(data.NameTextID))
                return null;

            Dictionary<string, TextData> dic = Managers.Data?.TextDic;
            if (dic == null || !dic.TryGetValue(data.NameTextID, out TextData text) || text == null)
                return null;
            return string.IsNullOrEmpty(text.Text) ? null : text.Text;
        }

        private static bool Send(int objectId, out string error)
            => ClientPackets.TrySend(new C_MODIFY_PLAYER
            {
                Type = EModifyPlayerEvent.ChangeHandItem,
                Value = objectId,
            }, out error);
    }
}
