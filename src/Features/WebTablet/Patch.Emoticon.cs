using System;
using DT_Tools.Core;
using DT_Tools.Game.WebTablet;
using HarmonyLib;

namespace DT_Tools.Features.WebTablet
{
    /// <summary>
    /// 表情（非裁判阶段）：<c>Player.UseEmotion(int)</c> 后缀。
    /// </summary>
    /// <remarks>
    /// 玩家头顶的气泡最终都汇总到客户端 <c>Player.UseEmotion</c>（0.1.18c :20695）：
    /// 自己按表情键时原版 UI 会本地调用它，别人发来的 <c>S_USE_EMOTION</c> 经
    /// <c>PacketHandler.Handle_S_USE_EMOTION</c> 也调用它。挂这里比挂 internal 的
    /// <c>PacketHandler</c> 更稳，而且天然覆盖「自己发的」——服务端
    /// <c>BroadcastToPlayerAndObservers</c> 只发给 SharedPlayers，不包含发送者本人。
    /// </remarks>
    [HarmonyPatch(typeof(Player), nameof(Player.UseEmotion))]
    internal static class WebTabletPlayerEmoticonPatch
    {
        [HarmonyPostfix]
        private static void Postfix(Player __instance, int emotionId)
        {
            if (!Engine.Enabled<WebTabletFeature>())
                return;

            try
            {
                if (__instance?.PublicInfo != null)
                    WebTabletBridge.RecordEmoticon(__instance.PublicInfo.PlayerId, emotionId);
            }
            catch (Exception ex)
            {
                Log.Warn<WebTabletFeature>(ex, "表情记录失败");
            }
        }
    }

    /// <summary>
    /// 表情（学级裁判）：<c>UI_TrialEvent.UseEmotion(int, int)</c> 后缀（0.1.18c :75295）。
    /// </summary>
    /// <remarks>
    /// 裁判阶段 <c>Handle_S_USE_EMOTION</c> 走 <c>TrialUI.UseEmotion</c>，不经过
    /// <c>Player.UseEmotion</c>；服务端此时用 <c>room.Broadcast</c> 发全房（包含发送者），
    /// 所以这里只记录一次即可，不需要本地回显。
    /// </remarks>
    [HarmonyPatch(typeof(UI_TrialEvent), nameof(UI_TrialEvent.UseEmotion))]
    internal static class WebTabletTrialEmoticonPatch
    {
        [HarmonyPostfix]
        private static void Postfix(int playerId, int emotionId)
        {
            if (!Engine.Enabled<WebTabletFeature>())
                return;

            try
            {
                WebTabletBridge.RecordEmoticon(playerId, emotionId);
            }
            catch (Exception ex)
            {
                Log.Warn<WebTabletFeature>(ex, "裁判表情记录失败");
            }
        }
    }
}
