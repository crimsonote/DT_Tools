// 作用：为皮肤全解锁挂载补丁拦截；不负责配置声明与状态存储。
using System;
using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.UnlockCostumes
{
    // ItemDefs 随游戏版本收录全部皮肤，ShopItemDefs 只含商城皮肤。
    // 以 ItemDefs 判定可让后援者皮肤一并放行，且无需硬编码物品 ID。
    internal static class UnlockCostumesTargets
    {
        internal static bool IsUnlockedItemDef(int itemDef)
            => itemDef > 0 && Array.IndexOf(PlayerCostume.ItemDefs, itemDef) >= 0;
    }

    [HarmonyPatch(typeof(SteamInventorySource), nameof(SteamInventorySource.HasItem))]
    internal static class UnlockCostumesHasItemPatch
    {
        private static bool Prefix(int itemDef, ref bool __result)
        {
            if (!Engine.Enabled<UnlockCostumesFeature>())
                return true;

            if (!UnlockCostumesTargets.IsUnlockedItemDef(itemDef))
                return true;

            __result = true;
            return false;
        }
    }

    // 0.2.4 的后援者皮肤在 OwnsMine 内另有 BackerRewardPendingKey 门闩，仅拦 HasItem 不足以放行。
    [HarmonyPatch(typeof(PlayerCostume), nameof(PlayerCostume.OwnsMine))]
    internal static class UnlockCostumesOwnsMinePatch
    {
        private static bool Prefix(int itemDef, ref bool __result)
        {
            if (!Engine.Enabled<UnlockCostumesFeature>())
                return true;

            if (!UnlockCostumesTargets.IsUnlockedItemDef(itemDef))
                return true;

            __result = true;
            return false;
        }
    }
}
