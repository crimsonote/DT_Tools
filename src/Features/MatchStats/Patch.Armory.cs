// 作用：识别白方直接从武器架拔刀的对局；不负责对局结果汇总与界面。
using System;
using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.MatchStats
{
    [HarmonyPatch(typeof(Server.Game.Armory), "AcquireWeapon")]
    internal static class MatchStatsSelfDrawPatch
    {
        private static void Prefix(Server.Game.Player player, out bool __state)
            => __state = player != null && player.Weapon != null;

        private static void Postfix(Server.Game.Player player, bool __state)
        {
            if (__state || player == null || player.Weapon == null || !player.WeaponFromArmory)
                return;
            if (!Engine.Enabled<MatchStatsFeature>())
                return;
            try
            {
                MatchStatsLogic.MarkSelfDraw(player);
            }
            catch (Exception ex)
            {
                Log.Exception<MatchStatsFeature>(ex, "自拔刀标记失败");
            }
        }
    }
}
