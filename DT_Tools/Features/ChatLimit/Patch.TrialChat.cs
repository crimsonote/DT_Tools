using DT_Tools.Core;
using HarmonyLib;
using TMPro;

namespace DT_Tools.Features.ChatLimit
{
    /// <summary>
    /// UI_TrialChat.Init 后置：抬高屏幕聊天条输入框上限。
    /// </summary>
    /// <remarks>
    /// 0.2.0 删除了 UI_DirectChat，直聊 UI 合并进 <c>UI_TrialChat</c>（0.2.0 UI_TrialChat.cs:97624）；
    /// <c>Init</c> 为 public override（:97805），BuildInput 里写死 <c>characterLimit = 100</c>（:97984）。
    /// 输入框是私有字段 <c>_input</c>（:97686），按 AGENTS.md §10 用字符串定位。
    /// 注意原版另用静态 <c>CharLimit</c>（:97782，按语言 42～78）限制行数换行判定，
    /// 与 characterLimit 无关，不需要改。
    /// </remarks>
    [HarmonyPatch(typeof(UI_TrialChat), nameof(UI_TrialChat.Init))]
    internal static class ChatLimitTrialChatPatch
    {
        private static void Postfix(UI_TrialChat __instance)
        {
            if (!Engine.Enabled<ChatLimitFeature>())
                return;

            ChatLimitLogic.RaiseLimit(
                Traverse.Create(__instance).Field<TMP_InputField>("_input").Value);
        }
    }
}
