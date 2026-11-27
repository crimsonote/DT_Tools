using DT_Tools.Core;
using HarmonyLib;
using TMPro;

namespace DT_Tools.Features.ChatLimit
{
    /// <summary>
    /// UI_ChatDevicePopup.Init 后置：抬高聊天设备输入框上限。
    /// </summary>
    /// <remarks>
    /// 公共方法（nameof 定位），0.2.0 UI_ChatDevicePopup.cs:60894（Init 里 :60915 写 characterLimit = 100）；
    /// 私有字段 _input：0.2.0 UI_ChatDevicePopup.cs:60878。
    /// 0.2.0 起发信机只剩公开频道（Open 无 isSecret），故不再需要按频道分流。
    /// </remarks>
    [HarmonyPatch(typeof(UI_ChatDevicePopup), nameof(UI_ChatDevicePopup.Init))]
    internal static class ChatLimitChatDevicePatch
    {
        private static void Postfix(UI_ChatDevicePopup __instance)
        {
            if (!Engine.Enabled<ChatLimitFeature>())
                return;

            ChatLimitLogic.RaiseLimit(
                Traverse.Create(__instance).Field("_input").GetValue<TMP_InputField>());
        }
    }
}
