using DT_Tools.Core;
using HarmonyLib;
using TMPro;

namespace DT_Tools.Features.ChatLimit
{
    /// <summary>
    /// UI_MastermindRadio.Init 后置：抬高黑幕无线电（秘密频道）输入框上限。
    /// </summary>
    /// <remarks>
    /// 0.2.0 把秘密通话从发信机拆成独立的 <c>UI_MastermindRadio</c>（0.2.0 UI_MastermindRadio.cs:112286），
    /// <c>Init(RectTransform clock)</c> 为 public（:112521），BuildInput 里写死
    /// <c>characterLimit = 100</c>（:112627）；输入框 <c>_input</c> 私有（:112465）。
    /// </remarks>
    [HarmonyPatch(typeof(UI_MastermindRadio), nameof(UI_MastermindRadio.Init))]
    internal static class ChatLimitRadioPatch
    {
        private static void Postfix(UI_MastermindRadio __instance)
        {
            if (!Engine.Enabled<ChatLimitFeature>())
                return;

            ChatLimitLogic.RaiseLimit(
                Traverse.Create(__instance).Field<TMP_InputField>("_input").Value);
        }
    }
}
