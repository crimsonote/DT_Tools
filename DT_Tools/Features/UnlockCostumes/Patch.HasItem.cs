// 作用：为皮肤全解锁挂载补丁拦截；不负责配置声明与状态存储。
using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.UnlockCostumes
{
    // PlayerCostume.OwnsMine 与商店分栏均只经 HasItem 判定，拦此一处即贯通选项、锁定与切换。
    // 本地 libs 为 0.2.0：PlayerCostume 类型与 HasItem 方法都要按 0.2.3 运行期形状反射定位。
    [HarmonyPatch(typeof(SteamInventorySource), "HasItem", new[] { typeof(int) })]
    internal static class UnlockCostumesHasItemPatch
    {
        private static readonly System.Type PlayerCostumeType = AccessTools.TypeByName("PlayerCostume");

        private static readonly System.Reflection.MethodInfo IsShopItemDefMethod =
            PlayerCostumeType == null
                ? null
                : AccessTools.Method(PlayerCostumeType, "IsShopItemDef", new[] { typeof(int) });

        private static bool Prefix(int itemDef, ref bool __result)
        {
            if (!Engine.Enabled<UnlockCostumesFeature>())
                return true;

            if (IsShopItemDefMethod == null || !(bool)IsShopItemDefMethod.Invoke(null, new object[] { itemDef }))
                return true;

            __result = true;
            return false;
        }
    }
}
