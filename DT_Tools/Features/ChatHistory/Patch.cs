using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.ChatHistory
{
    /// <summary>
    /// 记录点（全局聊天）：VoiceManager.SendChatMessage 是 EChatType.NormalChat 的唯一出口
    /// （0.2.0 VoiceManager.cs:56115 → SendChatPacket），0.2.0 里只剩下屏幕聊天条
    /// UI_TrialChat 调用它（:98156）。在此记录可保证历史与实际发出一致。
    /// </summary>
    /// <remarks>
    /// Postfix 时机 = 消息已确定发出。
    /// 发信机公开频道记录在 Patch.Record.cs（独立通道）；PhotoSend 的「![文字](路径)」文字
    /// 先发也入历史，翻出后重发等于重发该照片。
    /// </remarks>
    [HarmonyPatch(typeof(VoiceManager), nameof(VoiceManager.SendChatMessage))]
    internal static class ChatHistoryRecordPatch
    {
        private static void Postfix(string message)
        {
            if (!Engine.Enabled<ChatHistoryFeature>())
                return;
            ChatHistoryStore.Record(ChatHistoryChannel.GlobalChat, message);
        }
    }
}
