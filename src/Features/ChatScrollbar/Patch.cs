using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.ChatScrollbar
{
    /// <summary>
    /// 挂载点：<c>UI_TrialChat.Init</c>（public override，0.2.0 Assembly-CSharp.decompiled.cs:97806）。
    /// </summary>
    /// <remarks>
    /// Init 末尾已经过 <c>BuildLog</c>（:97917），<c>_scroll</c>（:97702）此时可用；
    /// <c>Setup</c>（:97836）内部也调 Init，故对局（UI_GameScene）与庭审（UI_TrialEvent）
    /// 两条实例化路径只需这一个挂点。样式见 <see cref="ChatScrollbarLogic"/>。
    /// </remarks>
    [HarmonyPatch(typeof(UI_TrialChat), nameof(UI_TrialChat.Init))]
    internal static class ChatScrollbarPatch
    {
        [HarmonyPostfix]
        private static void Postfix(UI_TrialChat __instance)
        {
            if (!Engine.Enabled<ChatScrollbarFeature>())
                return;
            ChatScrollbarLogic.Attach(__instance);
        }
    }
}
