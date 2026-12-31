// 作用：为断电可交互挂载补丁拦截；不负责配置声明与状态存储。
// 0.2.6 适配：原版移除了 DeviceBase.CanUseDarkness，断电拦截改为
// GetInteractMessageBase 中「NeedsPower && !IsPowerFreeState && Darkness」检查。
// IsPowerFreeState 为 protected virtual（仅 DeviceBase=false 及 Boiler/Charger/Warp 覆写，
// 全游戏唯一消费点就是上述断电检查），功能开启时让 getter 恒真即达成断电可交互。
using System.Collections.Generic;
using System.Reflection;
using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.DarkInteract
{
    [HarmonyPatch]
    internal static class DarkInteractPatch
    {
        internal static IEnumerable<MethodBase> TargetMethods()
        {
            var baseGetter = AccessTools.Property(typeof(DeviceBase), "IsPowerFreeState")?.GetGetMethod(true);
            if (baseGetter != null)
                yield return baseGetter;
            foreach (var t in new[] { typeof(Boiler), typeof(Charger), typeof(Warp) })
            {
                var getter = AccessTools.Property(t, "IsPowerFreeState")?.GetGetMethod(true);
                if (getter != null)
                    yield return getter;
            }
        }

        private static void Postfix(ref bool __result)
        {
            if (!Engine.Enabled<DarkInteractFeature>())
                return;
            __result = true;
        }
    }
}
