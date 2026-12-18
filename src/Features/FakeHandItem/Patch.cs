// 作用：挂载伪造手持外观的触发器；不负责状态机与配置声明。
using HarmonyLib;
using Protocol;

namespace DT_Tools.Features.FakeHandItem
{
    [HarmonyPatch(typeof(UI_GameScene), "LateUpdate")]
    internal static class FakeHandItemTickPatch
    {
        private static void Postfix() => FakeHandItemLogic.Tick();
    }

    [HarmonyPatch(typeof(GameManagerEX), nameof(GameManagerEX.State), MethodType.Setter)]
    internal static class FakeHandItemPhasePatch
    {
        private static void Postfix(EGameState value) => FakeHandItemLogic.OnPhaseChanged(value);
    }

    [HarmonyPatch(typeof(Inventory), nameof(Inventory.InsertWeapon))]
    internal static class FakeHandItemWeaponPatch
    {
        private static void Postfix(ItemInfo info) => FakeHandItemLogic.OnWeaponInserted(info);
    }
}
