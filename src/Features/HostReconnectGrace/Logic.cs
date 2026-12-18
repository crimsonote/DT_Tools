using System.Collections;
using DT_Tools.Core;
using Steamworks;
using UnityEngine;

namespace DT_Tools.Features.HostReconnectGrace
{
    /// <summary>
    /// 房主 Steam 断线宽限的协程与状态机。
    /// </summary>
    /// <remarks>
    /// 只在 Unity 主线程使用：断线回调来自 Steamworks 的 Poll 循环，本就跑在主线程。
    /// 宽限期间不暂停游戏，也不显示迁移遮罩，恢复后只校验 Steam 大厅是否仍可用。
    /// </remarks>
    internal static class HostReconnectGraceLogic
    {
        /// <summary>当前是否处于宽限期，用于阻止重复启动协程。</summary>
        public static bool Running { get; private set; }

        /// <summary>超时回放原方法时置位，让 Prefix 放行一次而不被再次拦截。</summary>
        public static bool SkipOnce;

        /// <summary>
        /// 启动宽限协程。
        /// </summary>
        /// <param name="net">当前 NetworkManager 实例；调用方须已确认它是房主且处于房间内。</param>
        public static void Begin(NetworkManager net)
        {
            if (Running)
                return;
            Running = true;
            // 先置原版防重入字段：宽限期间若 Steam 再次断开，原方法会直接 return，不会二次散房
            SetPending(net, true);
            CoroutineHost.Start(Grace(net));
        }

        private static IEnumerator Grace(NetworkManager net)
        {
            float seconds = HostReconnectGraceFeature.GraceSeconds;
            float deadline = Time.realtimeSinceStartup + seconds;
            Log.Info<HostReconnectGraceFeature>($"房主 Steam 连接丢失，进入 {seconds} 秒宽限（等待 Steam 重新登录）……");

            while (Time.realtimeSinceStartup < deadline)
            {
                // 房间已经结束（玩家主动退出/被解散），宽限没有意义
                if (net == null || net.GameServer == null)
                {
                    End(net, leave: false, "房间已结束");
                    yield break;
                }

                if (Managers.Steam != null && Managers.Steam.IsLoggedIn())
                {
                    if (LobbyUsable())
                    {
                        End(net, leave: false, "Steam 已恢复，保住房间");
                    }
                    else
                    {
                        Log.Warn<HostReconnectGraceFeature>("Steam 已恢复，但 Steam 大厅已失效（无成员），按原版退出");
                        End(net, leave: true, "大厅已失效");
                    }
                    yield break;
                }

                yield return null;
            }

            End(net, leave: true, "宽限超时");
        }

        /// <summary>
        /// 结束宽限。
        /// </summary>
        /// <param name="net">当前 NetworkManager 实例；为空时只清状态。</param>
        /// <param name="leave">为 true 时复位防重入字段并调用原方法，由原版执行退出流程。</param>
        /// <param name="reason">写进日志的原因，中文短语。</param>
        /// <remarks>
        /// 不复刻原版的 OccurError / ErrorMessage / Leave / 回大厅序列，改为回放原方法，
        /// 游戏升级时只需确认方法还在，不会因复制体走样。
        /// </remarks>
        private static void End(NetworkManager net, bool leave, string reason)
        {
            Running = false;
            if (net == null)
                return;

            SetPending(net, false);

            if (!leave)
            {
                Log.Info<HostReconnectGraceFeature>(reason);
                return;
            }

            Log.Warn<HostReconnectGraceFeature>($"{reason}，按原版散房");
            SkipOnce = true;
            try
            {
                net.HandleLocalNetworkDisconnect();
            }
            catch (global::System.Exception ex)
            {
                Log.Warn<HostReconnectGraceFeature>(ex, "回放原版断线处理失败");
            }
            finally
            {
                SkipOnce = false;
            }
        }

        /// <summary>
        /// Steam 大厅是否仍然可用。
        /// </summary>
        /// <returns>Steam 侧该大厅仍有成员时为 true；大厅引用失效或成员为 0 时为 false。</returns>
        /// <remarks>
        /// 不能只信 SteamLobbyManager.InLobby：它只是 <c>LobbyId != CSteamID.Nil</c> 的陈旧字段
        /// （0.1.18c SteamLobbyManager.InLobby），断线时没有代码清空它，必须再问 Steam 侧成员数。
        /// </remarks>
        private static bool LobbyUsable()
        {
            var lobby = Managers.Network != null ? Managers.Network.Lobby : null;
            if (lobby == null || !lobby.InLobby)
                return false;
            if (lobby.LobbyId == CSteamID.Nil)
                return false;
            return SteamMatchmaking.GetNumLobbyMembers(lobby.LobbyId) > 0;
        }

        private static global::System.Reflection.FieldInfo _pendingField;

        /// <summary>
        /// 写入原版防重入字段 <c>_steamReconnectGracePending</c>。
        /// </summary>
        /// <param name="net">目标 NetworkManager 实例。</param>
        /// <param name="value">要写入的布尔值。</param>
        /// <remarks>
        /// 字段为私有（0.1.18c NetworkManager，待核对行号）。写入失败只降级为可能被重复触发一次，
        /// 不阻断宽限本身。
        /// </remarks>
        private static void SetPending(NetworkManager net, bool value)
        {
            try
            {
                _pendingField = _pendingField ?? HarmonyLib.AccessTools.Field(typeof(NetworkManager), "_steamReconnectGracePending");
                _pendingField?.SetValue(net, value);
            }
            catch (global::System.Exception ex)
            {
                Log.Warn<HostReconnectGraceFeature>(ex, "写入 _steamReconnectGracePending 失败");
            }
        }
    }
}
