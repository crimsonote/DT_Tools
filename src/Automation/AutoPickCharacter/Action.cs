// 作用：执行自动选角的自动化动作；不负责触发判定与配置声明。
using System;
using System.Reflection;
using DT_Tools.Game;
using Protocol;
using UnityEngine;

namespace DT_Tools.Automation.AutoPickCharacter
{
    internal static class AutoPickCharacterAction
    {
        private static FieldInfo _pickTimerStartedField;
        private static FieldInfo _pickSubmitField;
        private static bool _waitingReadyLogged;
        private static UI_PickPopup _cachedPickUi;
        private static float _nextPickUiScanAt;

        public static void AutoPick()
        {
            float delay = Mathf.Max(0f, AutoPickCharacterModule.DelaySeconds);
            if (AutoPickCharacterState.PhaseEnterRealtime < 0f)
            {
                AutoPickCharacterState.PhaseEnterRealtime = Time.realtimeSinceStartup;
                _waitingReadyLogged = false;
                _cachedPickUi = null;
                _nextPickUiScanAt = 0f;
            }

            if (Time.realtimeSinceStartup - AutoPickCharacterState.PhaseEnterRealtime < delay)
            {
                if (!AutoPickCharacterState.WaitingLogged)
                {
                    Log.Info<AutoPickCharacterModule>($"等待 {delay:0.##}s 后开始发包（等服务端选角就绪）");
                    AutoPickCharacterState.WaitingLogged = true;
                }
                return;
            }

            // 0.2.6：客户端进入 PickCharacter 往往早于服务端 StartPick 的 SyncAllPlayer 完成。
            // 服务端 _pickReady 为 false 时会静默忽略 C_PICK_CHARACTER（只在 Unity 日志打
            // "[Pick] PickCharacter ignored - phase not ready yet"），旧实现盲发 20 次会在就绪前耗尽。
            // 这里直接读官方 UI 的状态：官方按钮同样只在 _timerStarted 为 true 时才允许发包。
            bool submitted;
            bool ready = TryGetPickUiReady(out submitted);
            if (submitted)
                return;
            if (!ready)
            {
                if (!_waitingReadyLogged)
                {
                    Log.Info<AutoPickCharacterModule>(
                        "等待选角界面就绪（服务端 SyncAllPlayer 完成后才开始发包）");
                    _waitingReadyLogged = true;
                }
                return;
            }

            int maxAttempts = Mathf.Max(1, AutoPickCharacterModule.MaxAttempts);
            if (AutoPickCharacterState.Attempts >= maxAttempts)
            {
                if (!AutoPickCharacterState.GaveUpLogged)
                {
                    Log.Warn<AutoPickCharacterModule>($"已达最大尝试次数 {maxAttempts}，停止本阶段发包");
                    AutoPickCharacterState.GaveUpLogged = true;
                }
                return;
            }

            float interval = Mathf.Max(0.1f, AutoPickCharacterModule.RetryInterval);
            if (AutoPickCharacterState.Attempts > 0
                && Time.realtimeSinceStartup < AutoPickCharacterState.NextTryRealtime)
                return;

            int id = ResolvePickId();
            if (!AutoPickCharacterLogic.IsKnown(id) && id != AutoPickCharacterLogic.RandomId)
                Log.Warn<AutoPickCharacterModule>($"CharacterId={id} 不在当前角色表中，仍将发送");

            if (!ClientPackets.TrySend(new C_PICK_CHARACTER { CharacterId = id }, out string error))
            {
                Log.Warn<AutoPickCharacterModule>($"选角发送失败: {error}");
                AutoPickCharacterState.NextTryRealtime = Time.realtimeSinceStartup + interval;
                return;
            }

            AutoPickCharacterState.Attempts++;
            AutoPickCharacterState.NextTryRealtime = Time.realtimeSinceStartup + interval;
            Log.Info<AutoPickCharacterModule>(
                $"已发送 C_PICK_CHARACTER CharacterId={id}（{AutoPickCharacterLogic.GetDisplayName(id)}）" +
                $" 第{AutoPickCharacterState.Attempts}/{maxAttempts}次");
        }

        public static void SyncLobbyCharacter()
        {
            if (AutoPickCharacterModule.Mode == AutoPickMode.Random)
                return;

            int id = AutoPickCharacterModule.CharacterId;
            if (id == AutoPickCharacterLogic.RandomId)
                return;

            if (Time.realtimeSinceStartup < AutoPickCharacterState.NextLobbyTryRealtime)
                return;

            int maxLobbyAttempts = Mathf.Max(1, AutoPickCharacterModule.MaxAttempts);
            if (AutoPickCharacterState.LobbyAttempts >= maxLobbyAttempts)
            {
                if (!AutoPickCharacterState.LobbyGaveUpLogged)
                {
                    Log.Warn<AutoPickCharacterModule>(
                        $"大厅换角已达最大尝试次数 {maxLobbyAttempts}（对齐选角 MaxAttempts），停止同步；"
                        + "目标角色可能已被占用或被服务端拒绝，重新进大厅后可再试");
                    AutoPickCharacterState.LobbyGaveUpLogged = true;
                }
                return;
            }

            try
            {
                if (Managers.Player?.MyPlayer == null)
                {
                    AutoPickCharacterState.NextLobbyTryRealtime = Time.realtimeSinceStartup + 0.5f;
                    return;
                }

                int current = Managers.Player.MyPlayer.PublicInfo.CharacterId;
                if (current == id && AutoPickCharacterState.LastLobbySyncedId == id)
                    return;

                if (current == id)
                {
                    AutoPickCharacterState.LastLobbySyncedId = id;
                    return;
                }

                AutoPickCharacterState.LobbyAttempts++;
                if (!ClientPackets.TrySend(new C_MODIFY_PLAYER
                {
                    Type = EModifyPlayerEvent.ChangeCharacter,
                    Value = id
                }, out string error))
                {
                    Log.Warn<AutoPickCharacterModule>($"大厅换角失败（第 {AutoPickCharacterState.LobbyAttempts}/{maxLobbyAttempts} 次）: {error}");
                    AutoPickCharacterState.NextLobbyTryRealtime = Time.realtimeSinceStartup + 1.5f;
                    return;
                }

                AutoPickCharacterState.LastLobbySyncedId = id;
                AutoPickCharacterState.NextLobbyTryRealtime = Time.realtimeSinceStartup + 1.0f;
                Log.Info<AutoPickCharacterModule>(
                    $"大厅已请求换角 → {id}（{AutoPickCharacterLogic.GetDisplayName(id)}）"
                    + $" 第{AutoPickCharacterState.LobbyAttempts}/{maxLobbyAttempts}次");
            }
            catch (Exception ex)
            {
                Log.Warn<AutoPickCharacterModule>($"大厅换角异常: {ex.Message}");
                AutoPickCharacterState.NextLobbyTryRealtime = Time.realtimeSinceStartup + 2f;
            }
        }

        private static int ResolvePickId()
        {
            if (AutoPickCharacterModule.Mode == AutoPickMode.Random)
                return AutoPickCharacterLogic.RandomId;

            int fixedId = AutoPickCharacterModule.CharacterId;

            if (AutoPickCharacterModule.FallbackToRandom && AutoPickCharacterState.Attempts > 0)
            {
                int maxAttempts = Mathf.Max(1, AutoPickCharacterModule.MaxAttempts);
                int half = Math.Max(1, maxAttempts / 2);
                if (AutoPickCharacterState.Attempts >= half)
                {
                    if (AutoPickCharacterState.Attempts == half)
                        Log.Info<AutoPickCharacterModule>(
                            $"Fixed 目标可能被占用，后续尝试改用随机 ({AutoPickCharacterLogic.RandomId})");
                    return AutoPickCharacterLogic.RandomId;
                }
            }

            return fixedId;
        }

        /// <summary>
        /// 读官方选角界面的状态。只读反射；找不到界面时返回 false（继续等，不提前发包）。
        /// 如果游戏改了私有字段名，则退回旧行为（允许发送），避免自动化彻底失效。
        /// </summary>
        private static bool TryGetPickUiReady(out bool submitted)
        {
            submitted = false;
            UI_PickPopup popup = _cachedPickUi;
            if (popup == null)
            {
                float now = Time.realtimeSinceStartup;
                if (now < _nextPickUiScanAt)
                    return false;
                _nextPickUiScanAt = now + 0.25f;

                try
                {
                    UI_PickPopup inactive = null;
                    UI_PickPopup[] all = Resources.FindObjectsOfTypeAll<UI_PickPopup>();
                    for (int i = 0; i < all.Length; i++)
                    {
                        UI_PickPopup p = all[i];
                        if (p == null || p.gameObject == null || !p.gameObject.scene.IsValid())
                            continue;
                        if (p.gameObject.activeInHierarchy)
                        {
                            popup = p;
                            break;
                        }
                        if (inactive == null)
                            inactive = p;
                    }
                    if (popup == null)
                        popup = inactive;
                    _cachedPickUi = popup;
                }
                catch
                {
                    return true;
                }
            }

            if (popup == null)
                return false;

            if (_pickTimerStartedField == null)
                _pickTimerStartedField = typeof(UI_PickPopup).GetField(
                    "_timerStarted", BindingFlags.Instance | BindingFlags.NonPublic);
            if (_pickSubmitField == null)
                _pickSubmitField = typeof(UI_PickPopup).GetField(
                    "_submit", BindingFlags.Instance | BindingFlags.NonPublic);

            if (_pickTimerStartedField == null)
                return true;

            submitted = _pickSubmitField != null && (bool)_pickSubmitField.GetValue(popup);
            return (bool)_pickTimerStartedField.GetValue(popup);
        }
    }
}
