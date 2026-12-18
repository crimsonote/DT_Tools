// 作用：为皮肤全解锁挂载补丁拦截；不负责配置声明与状态存储。
using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.UnlockCostumes
{
    // PlayerCostume.OwnsMine 与商店分栏均只经 HasItem 判定，拦此一处即贯通选项、锁定与切换。
    [HarmonyPatch(typeof(SteamInventorySource), nameof(SteamInventorySource.HasItem))]
    internal static class UnlockCostumesHasItemPatch
    {
        private static bool Prefix(int itemDef, ref bool __result)
        {
            if (!Engine.Enabled<UnlockCostumesFeature>())
                return true;

            if (!PlayerCostume.IsShopItemDef(itemDef))
                return true;

            __result = true;
            return false;
        }
    }
}
