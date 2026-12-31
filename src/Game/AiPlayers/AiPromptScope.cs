// 作用：以 Harmony 作用域参数化复用原版靠近目标选择与提示方法；仅主线程同步求值，不改宿主 MyPlayer/设备提示状态。
using System;
using System.Collections.Generic;
using System.Reflection;
using HarmonyLib;
using Protocol;
using UnityEngine;
using DT_Tools.Core;

namespace DT_Tools.Game.AiPlayers
{
    /// <summary>一次原版提示求值所需的 AI 上下文（来自 AI 运行态与合法观察）。</summary>
    internal sealed class AiPromptContext
    {
        public string AiId;
        public int PlayerId;
        public Vector2 Position;
        public EPlayerColor Color;
        public EPlayerState PlayerState;
        public int HandItemId;
        public bool HasTablet;
        public int WeaponDataId;
        public bool IsAlive;
        public bool IsSpectator;
        public bool IsGhost;
        public EGameState GameState;
        public bool Darkness;
        public bool IsUnlimitedScan;
        public bool WeaponPickupLocked;
        public int RemainDeviceScan;
        public Func<global::DeviceBase, bool> Filter;
        public int DesiredDeviceId;
    }

    /// <summary>原版目标选择与提示求值结果。</summary>
    internal sealed class AiPromptHit
    {
        public global::DeviceBase Device;
        public int Index;
        public int DeviceId;
        public string InteractText;
        public bool CanInteract;
        public bool IsScanTarget;
        public string DetectiveUseText;
        public bool CanDetectiveUse;
        public string SabotageText;
        public bool CanSabotage;
    }

    internal static class AiPromptScope
    {
        private const string HarmonyId = "DT_Tools.AiPlayers.PromptScope";
        private const string LogTag = "AiPlayer";
        private static bool _initTried;
        private static bool _initOk;
        private static Harmony _harmony;
        private static global::MyPlayer _proxy;
        private static global::Inventory _proxyInventory;
        private static FieldInfo _skipScanField;
        private static PropertyInfo _isScanTargetProperty;
        internal static FieldInfo _playerManagerMyPlayerField;
        internal static FieldInfo _gameStateField;
        internal static FieldInfo _gameAliveField;
        internal static FieldInfo _gameSpectatorField;
        internal static FieldInfo _gameDarknessField;
        internal static FieldInfo _gameRemainScanField;
        internal static FieldInfo _gameUnlimitedScanField;
        internal static FieldInfo _gameWeaponPickupField;
        internal static FieldInfo _activeInteractField;
        internal static FieldInfo _activeSabotageField;
        internal static FieldInfo _activeDetectiveField;
        internal static string LastFailure { get; private set; }

        internal static void Init()
        {
            if (_initTried) return;
            _initTried = true;
            bool ok = true;
            try
            {
                _harmony = new Harmony(HarmonyId);
                Patch(typeof(global::PlayerManager), "get_MyPlayer", nameof(AiPromptPatches.GetMyPlayer), ref ok);
                Patch(typeof(global::Player), "get_State", nameof(AiPromptPatches.GetPlayerState), ref ok);
                Patch(typeof(global::MyPlayer), "get_Color", nameof(AiPromptPatches.GetColor), ref ok);
                Patch(typeof(global::Player), "get_HandItemId", nameof(AiPromptPatches.GetHandItem), ref ok);
                Patch(typeof(global::MyPlayer), "get_HandItemId", nameof(AiPromptPatches.GetHandItem), ref ok);
                Patch(typeof(global::Player), "get_PublicInfo", nameof(AiPromptPatches.GetPublicInfo), ref ok);
                Patch(typeof(global::MyPlayer), "get_Inventory", nameof(AiPromptPatches.GetInventory), ref ok);
                Patch(typeof(global::Inventory), "HasTablet", nameof(AiPromptPatches.HasTablet), ref ok);
                Patch(typeof(global::MyPlayer), "get_Controller", nameof(AiPromptPatches.GetController), ref ok);
                Patch(typeof(global::MyPlayer), "get_InteractDevice", nameof(AiPromptPatches.GetInteractDevice), ref ok);
                Patch(typeof(global::MyPlayer), "set_InteractDevice", nameof(AiPromptPatches.SetInteractDevice), ref ok);
                Patch(typeof(global::MyPlayer), "get_InteractDeviceIndex", nameof(AiPromptPatches.GetInteractDeviceIndex), ref ok);
                Patch(typeof(global::MyPlayer), "set_InteractDeviceIndex", nameof(AiPromptPatches.SetInteractDeviceIndex), ref ok);
                Patch(typeof(global::GameManagerEX), "get_State", nameof(AiPromptPatches.GetGameState), ref ok);
                Patch(typeof(global::GameManagerEX), "get_IsAlive", nameof(AiPromptPatches.GetGameIsAlive), ref ok);
                Patch(typeof(global::GameManagerEX), "get_IsSpectator", nameof(AiPromptPatches.GetGameIsSpectator), ref ok);
                Patch(typeof(global::GameManagerEX), "get_Darkness", nameof(AiPromptPatches.GetGameDarkness), ref ok);
                Patch(typeof(global::GameManagerEX), "get_RemainDeviceScan", nameof(AiPromptPatches.GetRemainDeviceScan), ref ok);
                Patch(typeof(global::GameManagerEX), "get_IsUnlimitedScan", nameof(AiPromptPatches.GetIsUnlimitedScan), ref ok);
                Patch(typeof(global::GameManagerEX), "get_WeaponPickupLocked", nameof(AiPromptPatches.GetWeaponPickupLocked), ref ok);
                Patch(typeof(global::DeviceBase), "get_IsActiveInteractKey", nameof(AiPromptPatches.GetActiveInteract), ref ok);
                Patch(typeof(global::DeviceBase), "set_IsActiveInteractKey", nameof(AiPromptPatches.SetActiveInteract), ref ok);
                Patch(typeof(global::DeviceBase), "get_IsActiveInteractSabotageKey", nameof(AiPromptPatches.GetActiveSabotage), ref ok);
                Patch(typeof(global::DeviceBase), "set_IsActiveInteractSabotageKey", nameof(AiPromptPatches.SetActiveSabotage), ref ok);
                Patch(typeof(global::DeviceBase), "get_IsActiveDetectiveUseKey", nameof(AiPromptPatches.GetActiveDetectiveUse), ref ok);
                Patch(typeof(global::DeviceBase), "set_IsActiveDetectiveUseKey", nameof(AiPromptPatches.SetActiveDetectiveUse), ref ok);
                Patch(typeof(global::DeviceManager), "SetContactOperatingDoor", nameof(AiPromptPatches.SkipSetContactOperatingDoor), ref ok);
                Patch(typeof(global::GameManagerEX), "BroadcastSceneEvent", nameof(AiPromptPatches.SkipBroadcastSceneEvent), ref ok);
                Patch(typeof(global::DeviceBase), "StartContact", nameof(AiPromptPatches.SkipStartContact), ref ok);
                Patch(typeof(global::DeviceBase), "EndContact", nameof(AiPromptPatches.SkipEndContact), ref ok);
                Patch(typeof(global::GhostFollow), "FindCandidate", nameof(AiPromptPatches.SkipFindCandidate), ref ok);
                PatchOptional(typeof(global::Managers), "get_Timeline", nameof(AiPromptPatches.SkipTimeline));
                _skipScanField = AccessTools.Field(typeof(global::DeviceBase), "_skipScan");
                _isScanTargetProperty = AccessTools.Property(typeof(global::DeviceBase), "IsScanTarget");
                _playerManagerMyPlayerField = AccessTools.Field(typeof(global::PlayerManager), "<MyPlayer>k__BackingField");
                _gameStateField = AccessTools.Field(typeof(global::GameManagerEX), "_state");
                _gameAliveField = AccessTools.Field(typeof(global::GameManagerEX), "<IsAlive>k__BackingField");
                _gameSpectatorField = AccessTools.Field(typeof(global::GameManagerEX), "<IsSpectator>k__BackingField");
                _gameDarknessField = AccessTools.Field(typeof(global::GameManagerEX), "_darkness");
                _gameRemainScanField = AccessTools.Field(typeof(global::GameManagerEX), "<RemainDeviceScan>k__BackingField");
                _gameUnlimitedScanField = AccessTools.Field(typeof(global::GameManagerEX), "<IsUnlimitedScan>k__BackingField");
                _gameWeaponPickupField = AccessTools.Field(typeof(global::GameManagerEX), "<WeaponPickupLocked>k__BackingField");
                _activeInteractField = AccessTools.Field(typeof(global::DeviceBase), "<IsActiveInteractKey>k__BackingField");
                _activeSabotageField = AccessTools.Field(typeof(global::DeviceBase), "<IsActiveInteractSabotageKey>k__BackingField");
                _activeDetectiveField = AccessTools.Field(typeof(global::DeviceBase), "<IsActiveDetectiveUseKey>k__BackingField");
                _initOk = ok && _skipScanField != null;
                if (!_initOk)
                    Log.Warn(LogTag, "AI 原版提示代理补丁不完整，press 将无法使用原版提示路径");
            }
            catch (Exception ex)
            {
                _initOk = false;
                Log.Warn(LogTag, ex, "初始化 AI 原版提示代理补丁失败");
            }
        }

        private static void Patch(Type type, string methodName, string prefixName, ref bool ok)
        {
            try
            {
                MethodInfo target = AccessTools.Method(type, methodName);
                if (target == null)
                {
                    ok = false;
                    Log.Warn(LogTag, $"AI 原版提示代理找不到 {type.FullName}.{methodName}");
                    return;
                }
                _harmony.Patch(target, prefix: new HarmonyMethod(typeof(AiPromptPatches), prefixName));
            }
            catch (Exception ex)
            {
                ok = false;
                Log.Warn(LogTag, ex, $"AI 原版提示代理 patch {type.Name}.{methodName} 失败");
            }
        }

        private static void PatchOptional(Type type, string methodName, string prefixName)
        {
            try
            {
                MethodInfo target = AccessTools.Method(type, methodName);
                if (target != null) _harmony.Patch(target, prefix: new HarmonyMethod(typeof(AiPromptPatches), prefixName));
            }
            catch (Exception ex)
            {
                Log.Warn(LogTag, ex, $"AI 原版提示代理可选 patch {type.Name}.{methodName} 失败");
            }
        }

        internal static bool IsReady => _initOk;

        /// <summary>
        /// 真实调用原版 DeviceManager.SearchInteractDevice（带 AI 已知设备 filter）与原版提示方法。
        /// 仅主线程，同步执行；失败返回 false，不抛出到调用方。
        /// </summary>
        internal static bool TrySelect(AiPromptContext ctx, out AiPromptHit hit)
        {
            hit = null;
            LastFailure = null;
            if (ctx == null) return false;
            Init();
            if (!_initOk) return false;
            AiPromptScopeImpl scope = null;
            try
            {
                scope = AiPromptScopeImpl.Enter(ctx, ref _proxy, ref _proxyInventory, _skipScanField, _isScanTargetProperty);
                var dm = global::Managers.Device;
                if (dm == null || scope.Proxy == null) return false;
                scope.Proxy.transform.position = new Vector3(ctx.Position.x, ctx.Position.y, 0f);
                scope.SelectedDevice = null;
                scope.SelectedIndex = 0;
                dm.SearchInteractDevice(scope.Proxy, ctx.HasTablet, ctx.Filter);
                var device = scope.SelectedDevice;
                int index = scope.SelectedIndex;
                if (device == null && ctx.DesiredDeviceId > 0 &&
                    dm.Cache.TryGetValue(ctx.DesiredDeviceId, out global::DeviceBase wanted) &&
                    wanted != null && wanted.gameObject.activeSelf &&
                    (ctx.Filter == null || ctx.Filter(wanted)))
                {
                    int rectIndex = FindInteractRect(wanted, ctx.Position);
                    if (rectIndex >= 0 && wanted.IsValidDevice(rectIndex))
                    {
                        scope.SelectedDevice = wanted;
                        scope.SelectedIndex = rectIndex;
                        device = wanted;
                        index = rectIndex;
                    }
                }
                if (device == null)
                {
                    LastFailure = DescribeMiss(ctx, dm, scope);
                    return false;
                }
                if (ctx.Filter != null && !ctx.Filter(device))
                {
                    LastFailure = $"原版选中 #{device.ID}，但该目标不在此 AI 的合法观察内";
                    return false;
                }
                hit = ProbeInScope(scope, device, index, ctx);
                return hit != null;
            }
            catch (Exception ex)
            {
                Log.Warn(LogTag, ex, "AI 原版提示求值失败");
                return false;
            }
            finally
            {
                scope?.Dispose();
            }
        }

        private static int FindInteractRect(global::DeviceBase device, Vector2 pos)
        {
            if (device?.Rects == null) return -1;
            Vector3 origin = device.transform.position;
            for (int i = 0; i < device.Rects.Count; i++)
            {
                Protocol.RectInfo rect = device.Rects[i];
                if (rect?.Pos == null || rect.Size == null) continue;
                float x0 = origin.x + rect.Pos.X;
                float y0 = origin.y + rect.Pos.Y;
                float x1 = x0 + rect.Size.X;
                float y1 = y0 + rect.Size.Y;
                if (pos.x > x0 && pos.x < x1 && pos.y > y0 && pos.y <= y1) return i;
            }
            return -1;
        }

        private static string DescribeMiss(AiPromptContext ctx, global::DeviceManager dm, AiPromptScopeImpl scope)
        {
            int id = ctx?.DesiredDeviceId ?? 0;
            if (dm?.Cache == null || id <= 0) return "原版靠近提示未选中目标";
            if (!dm.Cache.TryGetValue(id, out global::DeviceBase d) || d == null)
                return $"原版提示缓存中没有目标 #{id}";
            var sb = new System.Text.StringBuilder();
            Vector3 proxyPos = scope?.Proxy != null ? scope.Proxy.transform.position : Vector3.zero;
            sb.Append($"目标 #{id} 未命中：active={d.gameObject.activeSelf} type={d.DeviceType} rects={d.Rects?.Count ?? 0} pos=({ctx.Position.x:F1},{ctx.Position.y:F1}) proxy=({proxyPos.x:F1},{proxyPos.y:F1})");
            if (d.Rects != null)
            {
                for (int i = 0; i < d.Rects.Count; i++)
                {
                    Protocol.RectInfo rect = d.Rects[i];
                    if (rect?.Pos == null || rect.Size == null) continue;
                    float x0 = d.transform.position.x + rect.Pos.X;
                    float y0 = d.transform.position.y + rect.Pos.Y;
                    float x1 = x0 + rect.Size.X;
                    float y1 = y0 + rect.Size.Y;
                    bool inside = ctx.Position.x > x0 && ctx.Position.x < x1 &&
                                  ctx.Position.y > y0 && ctx.Position.y < y1;
                    sb.Append($" rect{i}=[{x0:F1},{y0:F1},{x1:F1},{y1:F1}] inside={inside}");
                }
            }
            return sb.ToString();
        }

        private static AiPromptHit ProbeInScope(AiPromptScopeImpl scope, global::DeviceBase device, int index, AiPromptContext ctx)
        {
            if (device == null) return null;
            scope.ResetDeviceFlags(device);
            object oldSkip = _skipScanField != null ? _skipScanField.GetValue(device) : null;
            object oldInteract = _activeInteractField != null ? _activeInteractField.GetValue(device) : null;
            object oldSabotage = _activeSabotageField != null ? _activeSabotageField.GetValue(device) : null;
            object oldDetective = _activeDetectiveField != null ? _activeDetectiveField.GetValue(device) : null;
            try
            {
                string interactText = device.GetInteractMessageBase(index);
                bool interactActive = scope.GetFlags(device).Interact;
                string detectiveText = device.GetDetectiveUseMessage(index);
                bool detectiveActive = scope.GetFlags(device).DetectiveUse;
                string sabotageText = device.GetInteractSabotageMessageBase(index);
                bool sabotageActive = scope.GetFlags(device).Sabotage;
                bool isScan = false;
                if (_isScanTargetProperty != null)
                {
                    try { isScan = (bool)_isScanTargetProperty.GetValue(device, null); }
                    catch { }
                }
                return new AiPromptHit
                {
                    Device = device,
                    Index = index,
                    DeviceId = device.ID,
                    InteractText = interactText ?? "",
                    CanInteract = !string.IsNullOrEmpty(interactText) && interactActive,
                    IsScanTarget = isScan,
                    DetectiveUseText = detectiveText ?? "",
                    CanDetectiveUse = !string.IsNullOrEmpty(detectiveText) && detectiveActive,
                    SabotageText = sabotageText ?? "",
                    CanSabotage = !string.IsNullOrEmpty(sabotageText) && sabotageActive,
                };
            }
            finally
            {
                if (_skipScanField != null && oldSkip != null) _skipScanField.SetValue(device, oldSkip);
                if (_activeInteractField != null && oldInteract != null) _activeInteractField.SetValue(device, oldInteract);
                if (_activeSabotageField != null && oldSabotage != null) _activeSabotageField.SetValue(device, oldSabotage);
                if (_activeDetectiveField != null && oldDetective != null) _activeDetectiveField.SetValue(device, oldDetective);
            }
        }
    }

    internal sealed class AiPromptDeviceFlags
    {
        public bool Interact;
        public bool Sabotage;
        public bool DetectiveUse;
    }

    /// <summary>活动作用域实现（thread-static，仅主线程同步）。</summary>
    internal sealed class AiPromptScopeImpl : IDisposable
    {
        private static readonly AiPromptScopeImpl[] None = new AiPromptScopeImpl[0];
        [ThreadStatic] private static AiPromptScopeImpl _current;
        internal static AiPromptScopeImpl Current => _current;

        internal AiPromptContext Context;
        internal global::MyPlayer Proxy;
        internal global::Inventory Inventory;
        internal PublicPlayerInfo PublicInfo;
        internal global::DeviceBase SelectedDevice;
        internal int SelectedIndex;
        internal global::PlayerManager SavedPlayerManager;
        internal global::GameManagerEX SavedGameManager;
        internal object SavedMyPlayer;
        internal object SavedState;
        internal object SavedAlive;
        internal object SavedSpectator;
        internal object SavedDarkness;
        internal object SavedRemainScan;
        internal object SavedUnlimitedScan;
        internal object SavedWeaponPickup;
        private readonly Dictionary<global::DeviceBase, AiPromptDeviceFlags> _flags = new Dictionary<global::DeviceBase, AiPromptDeviceFlags>();
        private AiPromptScopeImpl _previous;
        private bool _disposed;

        internal static AiPromptScopeImpl Enter(AiPromptContext ctx, ref global::MyPlayer proxy, ref global::Inventory inventory,
            FieldInfo skipScanField, PropertyInfo scanTargetProperty)
        {
            if (proxy == null)
            {
                var go = new GameObject("AiPromptProxy");
                go.SetActive(false);
                proxy = go.AddComponent<global::MyPlayer>();
                proxy.name = "AiPromptProxy";
                inventory = new global::Inventory(proxy);
                UnityEngine.Object.DontDestroyOnLoad(go);
            }
            if (inventory == null) inventory = new global::Inventory(proxy);
            var scope = new AiPromptScopeImpl
            {
                Context = ctx,
                Proxy = proxy,
                Inventory = inventory,
                _previous = _current,
            };
            scope.PublicInfo = new PublicPlayerInfo
            {
                PlayerId = ctx.PlayerId,
                State = ctx.PlayerState,
                HandItemId = ctx.HandItemId,
            };
            inventory.Weapon.SetItem(new ItemInfo { DataId = ctx.WeaponDataId });
            scope.SavedPlayerManager = global::Managers.Player;
            scope.SavedGameManager = global::Managers.Game;
            scope.SavedMyPlayer = AiPromptScope._playerManagerMyPlayerField?.GetValue(scope.SavedPlayerManager);
            scope.SavedState = AiPromptScope._gameStateField?.GetValue(scope.SavedGameManager);
            scope.SavedAlive = AiPromptScope._gameAliveField?.GetValue(scope.SavedGameManager);
            scope.SavedSpectator = AiPromptScope._gameSpectatorField?.GetValue(scope.SavedGameManager);
            scope.SavedDarkness = AiPromptScope._gameDarknessField?.GetValue(scope.SavedGameManager);
            scope.SavedRemainScan = AiPromptScope._gameRemainScanField?.GetValue(scope.SavedGameManager);
            scope.SavedUnlimitedScan = AiPromptScope._gameUnlimitedScanField?.GetValue(scope.SavedGameManager);
            scope.SavedWeaponPickup = AiPromptScope._gameWeaponPickupField?.GetValue(scope.SavedGameManager);
            if (AiPromptScope._playerManagerMyPlayerField != null && scope.SavedPlayerManager != null)
                AiPromptScope._playerManagerMyPlayerField.SetValue(scope.SavedPlayerManager, proxy);
            if (scope.SavedGameManager != null)
            {
                if (AiPromptScope._gameStateField != null) AiPromptScope._gameStateField.SetValue(scope.SavedGameManager, ctx.GameState);
                if (AiPromptScope._gameAliveField != null) AiPromptScope._gameAliveField.SetValue(scope.SavedGameManager, ctx.IsAlive);
                if (AiPromptScope._gameSpectatorField != null) AiPromptScope._gameSpectatorField.SetValue(scope.SavedGameManager, ctx.IsSpectator);
                if (AiPromptScope._gameDarknessField != null) AiPromptScope._gameDarknessField.SetValue(scope.SavedGameManager, ctx.Darkness);
                if (AiPromptScope._gameRemainScanField != null) AiPromptScope._gameRemainScanField.SetValue(scope.SavedGameManager, ctx.RemainDeviceScan);
                if (AiPromptScope._gameUnlimitedScanField != null) AiPromptScope._gameUnlimitedScanField.SetValue(scope.SavedGameManager, ctx.IsUnlimitedScan);
                if (AiPromptScope._gameWeaponPickupField != null) AiPromptScope._gameWeaponPickupField.SetValue(scope.SavedGameManager, ctx.WeaponPickupLocked);
            }
            _current = scope;
            return scope;
        }

        internal AiPromptDeviceFlags GetFlags(global::DeviceBase device)
        {
            if (!_flags.TryGetValue(device, out var f))
            {
                f = new AiPromptDeviceFlags { Interact = true, Sabotage = true, DetectiveUse = true };
                _flags[device] = f;
            }
            return f;
        }

        internal void ResetDeviceFlags(global::DeviceBase device)
        {
            var f = GetFlags(device);
            f.Interact = true;
            f.Sabotage = true;
            f.DetectiveUse = true;
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            if (AiPromptScope._playerManagerMyPlayerField != null && SavedPlayerManager != null)
                AiPromptScope._playerManagerMyPlayerField.SetValue(SavedPlayerManager, SavedMyPlayer);
            if (SavedGameManager != null)
            {
                if (AiPromptScope._gameStateField != null) AiPromptScope._gameStateField.SetValue(SavedGameManager, SavedState);
                if (AiPromptScope._gameAliveField != null) AiPromptScope._gameAliveField.SetValue(SavedGameManager, SavedAlive);
                if (AiPromptScope._gameSpectatorField != null) AiPromptScope._gameSpectatorField.SetValue(SavedGameManager, SavedSpectator);
                if (AiPromptScope._gameDarknessField != null) AiPromptScope._gameDarknessField.SetValue(SavedGameManager, SavedDarkness);
                if (AiPromptScope._gameRemainScanField != null) AiPromptScope._gameRemainScanField.SetValue(SavedGameManager, SavedRemainScan);
                if (AiPromptScope._gameUnlimitedScanField != null) AiPromptScope._gameUnlimitedScanField.SetValue(SavedGameManager, SavedUnlimitedScan);
                if (AiPromptScope._gameWeaponPickupField != null) AiPromptScope._gameWeaponPickupField.SetValue(SavedGameManager, SavedWeaponPickup);
            }
            _current = _previous;
        }
    }

    /// <summary>Harmony Prefix；未在 PromptScope 内全部走原实现。</summary>
    internal static class AiPromptPatches
    {
        private static bool InScope(global::Player instance)
        {
            var s = AiPromptScopeImpl.Current;
            return s != null && ReferenceEquals(instance, s.Proxy);
        }

        public static bool GetMyPlayer(ref global::MyPlayer __result)
        {
            var s = AiPromptScopeImpl.Current;
            if (s == null) return true;
            __result = s.Proxy;
            return false;
        }

        public static bool GetPlayerState(global::Player __instance, ref EPlayerState __result)
        {
            if (!InScope(__instance)) return true;
            __result = AiPromptScopeImpl.Current.Context.PlayerState;
            return false;
        }

        public static bool GetColor(global::MyPlayer __instance, ref EPlayerColor __result)
        {
            if (!InScope(__instance)) return true;
            __result = AiPromptScopeImpl.Current.Context.Color;
            return false;
        }

        public static bool GetHandItem(global::Player __instance, ref int __result)
        {
            if (!InScope(__instance)) return true;
            __result = AiPromptScopeImpl.Current.Context.HandItemId;
            return false;
        }

        public static bool GetPublicInfo(global::Player __instance, ref PublicPlayerInfo __result)
        {
            if (!InScope(__instance)) return true;
            __result = AiPromptScopeImpl.Current.PublicInfo;
            return false;
        }

        public static bool GetInventory(global::MyPlayer __instance, ref global::Inventory __result)
        {
            if (!InScope(__instance)) return true;
            __result = AiPromptScopeImpl.Current.Inventory;
            return false;
        }

        public static bool HasTablet(global::Inventory __instance, ref bool __result)
        {
            var s = AiPromptScopeImpl.Current;
            if (s == null || !ReferenceEquals(__instance, s.Inventory)) return true;
            __result = s.Context.HasTablet;
            return false;
        }

        public static bool GetController(global::MyPlayer __instance, ref global::PlayerController __result)
        {
            if (!InScope(__instance)) return true;
            __result = null;
            return false;
        }

        public static bool GetInteractDevice(global::MyPlayer __instance, ref global::DeviceBase __result)
        {
            if (!InScope(__instance)) return true;
            __result = AiPromptScopeImpl.Current.SelectedDevice;
            return false;
        }

        public static bool SetInteractDevice(global::MyPlayer __instance, global::DeviceBase value)
        {
            if (!InScope(__instance)) return true;
            AiPromptScopeImpl.Current.SelectedDevice = value;
            return false;
        }

        public static bool GetInteractDeviceIndex(global::MyPlayer __instance, ref int __result)
        {
            if (!InScope(__instance)) return true;
            __result = AiPromptScopeImpl.Current.SelectedIndex;
            return false;
        }

        public static bool SetInteractDeviceIndex(global::MyPlayer __instance, int value)
        {
            if (!InScope(__instance)) return true;
            AiPromptScopeImpl.Current.SelectedIndex = value;
            return false;
        }

        public static bool GetGameState(ref EGameState __result)
        {
            var s = AiPromptScopeImpl.Current;
            if (s == null) return true;
            __result = s.Context.GameState;
            return false;
        }

        public static bool GetGameIsAlive(ref bool __result)
        {
            var s = AiPromptScopeImpl.Current;
            if (s == null) return true;
            __result = s.Context.IsAlive;
            return false;
        }

        public static bool GetGameIsSpectator(ref bool __result)
        {
            var s = AiPromptScopeImpl.Current;
            if (s == null) return true;
            __result = s.Context.IsSpectator;
            return false;
        }

        public static bool GetGameDarkness(ref bool __result)
        {
            var s = AiPromptScopeImpl.Current;
            if (s == null) return true;
            __result = s.Context.Darkness;
            return false;
        }

        public static bool GetRemainDeviceScan(ref int __result)
        {
            var s = AiPromptScopeImpl.Current;
            if (s == null) return true;
            __result = s.Context.RemainDeviceScan;
            return false;
        }

        public static bool GetIsUnlimitedScan(ref bool __result)
        {
            var s = AiPromptScopeImpl.Current;
            if (s == null) return true;
            __result = s.Context.IsUnlimitedScan;
            return false;
        }

        public static bool GetWeaponPickupLocked(ref bool __result)
        {
            var s = AiPromptScopeImpl.Current;
            if (s == null) return true;
            __result = s.Context.WeaponPickupLocked;
            return false;
        }

        public static bool GetActiveInteract(global::DeviceBase __instance, ref bool __result)
        {
            var s = AiPromptScopeImpl.Current;
            if (s == null) return true;
            __result = s.GetFlags(__instance).Interact;
            return false;
        }

        public static bool SetActiveInteract(global::DeviceBase __instance, bool value)
        {
            var s = AiPromptScopeImpl.Current;
            if (s == null) return true;
            s.GetFlags(__instance).Interact = value;
            return false;
        }

        public static bool GetActiveSabotage(global::DeviceBase __instance, ref bool __result)
        {
            var s = AiPromptScopeImpl.Current;
            if (s == null) return true;
            __result = s.GetFlags(__instance).Sabotage;
            return false;
        }

        public static bool SetActiveSabotage(global::DeviceBase __instance, bool value)
        {
            var s = AiPromptScopeImpl.Current;
            if (s == null) return true;
            s.GetFlags(__instance).Sabotage = value;
            return false;
        }

        public static bool GetActiveDetectiveUse(global::DeviceBase __instance, ref bool __result)
        {
            var s = AiPromptScopeImpl.Current;
            if (s == null) return true;
            __result = s.GetFlags(__instance).DetectiveUse;
            return false;
        }

        public static bool SetActiveDetectiveUse(global::DeviceBase __instance, bool value)
        {
            var s = AiPromptScopeImpl.Current;
            if (s == null) return true;
            s.GetFlags(__instance).DetectiveUse = value;
            return false;
        }

        public static bool SkipSetContactOperatingDoor() => AiPromptScopeImpl.Current == null;

        public static bool SkipBroadcastSceneEvent() => AiPromptScopeImpl.Current == null;

        public static bool SkipStartContact() => AiPromptScopeImpl.Current == null;

        public static bool SkipEndContact() => AiPromptScopeImpl.Current == null;

        public static bool SkipFindCandidate(ref global::Player __result, ref float distance)
        {
            if (AiPromptScopeImpl.Current == null) return true;
            __result = null;
            distance = float.MaxValue;
            return false;
        }

        public static bool SkipTimeline(ref global::TimelineManager __result)
        {
            if (AiPromptScopeImpl.Current == null) return true;
            __result = null;
            return false;
        }
    }
}
