using System;
using System.Reflection;
using DT_Tools.Core;
using DT_Tools.Game.WebTablet;
using DummyClient;
using HarmonyLib;
using Protocol;

namespace DT_Tools.Features.WebTablet
{
    /// <summary>
    /// 玩家加入房间：<c>PacketHandler.Handle_S_ADD_PLAYER</c> 后缀（0.1.18c PacketHandler.cs:45948）。
    /// </summary>
    /// <remarks>
    /// 该处理器先 <c>Managers.Player.Spawn</c> 再更新房间人数；后缀时玩家已在缓存里，
    /// 可以取到显示名。只在大厅阶段记录（见 <see cref="WebTabletBridge.RecordJoinLeave"/>）。
    /// <para>
    /// ⚠ <c>PacketHandler</c> 是 internal：不能 <c>typeof</c>，也不能用
    /// <c>[HarmonyPatch("PacketHandler", …)]</c> 字符串重载（它会把名字当程序集限定名，去
    /// <c>0Harmony</c> 里找一个叫 <c>.PacketHandler</c> 的类型，0.1.18c 实测 TypeLoadException）。
    /// 必须用 <see cref="HarmonyTargetMethod"/> + <see cref="AccessTools.TypeByName(string)"/>。
    /// </para>
    /// </remarks>
    [HarmonyPatch]
    internal static class WebTabletJoinPatch
    {
        [HarmonyTargetMethod]
        private static MethodBase TargetMethod()
            => WebTabletPacketHooks.Find("Handle_S_ADD_PLAYER");

        [HarmonyPostfix]
        private static void Postfix(Packet packet)
        {
            if (!Engine.Enabled<WebTabletFeature>())
                return;

            try
            {
                if (packet?.Pkt is S_ADD_PLAYER pkt)
                    WebTabletBridge.RecordJoinLeave(pkt.PlayerId, joined: true);
            }
            catch (Exception ex)
            {
                Log.Warn<WebTabletFeature>(ex, "加入房间记录失败");
            }
        }
    }

    /// <summary>
    /// 玩家离开房间：<c>PacketHandler.Handle_S_LEAVE_GAME</c> 前缀（0.1.18c PacketHandler.cs:45819）。
    /// </summary>
    /// <remarks>
    /// 必须用前缀：原方法会 <c>Managers.Player.Despawn</c>，之后就拿不到玩家名了。
    /// 被房主移出房间的分支（自己就是被移出者）不记录，那会直接切回主菜单。
    /// </remarks>
    [HarmonyPatch]
    internal static class WebTabletLeavePatch
    {
        [HarmonyTargetMethod]
        private static MethodBase TargetMethod()
            => WebTabletPacketHooks.Find("Handle_S_LEAVE_GAME");

        [HarmonyPrefix]
        private static void Prefix(Packet packet)
        {
            if (!Engine.Enabled<WebTabletFeature>())
                return;

            try
            {
                if (packet?.Pkt is S_LEAVE_GAME pkt)
                    WebTabletBridge.RecordJoinLeave(pkt.PlayerId, joined: false);
            }
            catch (Exception ex)
            {
                Log.Warn<WebTabletFeature>(ex, "离开房间记录失败");
            }
        }
    }

    /// <summary>
    /// 定位 internal 的 <c>PacketHandler</c> 处理器。
    /// </summary>
    internal static class WebTabletPacketHooks
    {
        /// <summary>
        /// 按名字取 <c>PacketHandler</c> 的 <c>(IPacketSink, Packet)</c> 静态方法。
        /// </summary>
        /// <param name="name">处理器方法名，如 <c>Handle_S_ADD_PLAYER</c>。</param>
        /// <returns>方法元数据；类型或方法不存在时返回 null，Harmony 会按挂载失败记录。</returns>
        internal static MethodBase Find(string name)
        {
            Type type = AccessTools.TypeByName("PacketHandler");
            if (type == null)
            {
                Log.Warn<WebTabletFeature>($"找不到 PacketHandler（{name}），该补丁无法挂载。");
                return null;
            }

            MethodBase method = AccessTools.Method(type, name, new[] { typeof(IPacketSink), typeof(Packet) });
            if (method == null)
                Log.Warn<WebTabletFeature>($"找不到 PacketHandler.{name}(IPacketSink, Packet)，该补丁无法挂载。");

            return method;
        }
    }
}
