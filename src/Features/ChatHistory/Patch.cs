// 作用：为聊天历史导航挂载补丁拦截；不负责配置声明与状态存储。
using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.ChatHistory
{
    /// <summary>
    /// 记录点（全局聊天）：VoiceManager.SendChatMessage 是 EChatType.NormalChat 的唯一出口
    /// （0.2.3 VoiceManager.cs:1363 → SendChatPacket），屏幕聊天条与庭审聊天共用
    /// UI_TrialChat 调用它（0.2.3 UI_TrialChat.cs:544）。在此记录可保证历史与实际发出一致。
    /// </summary>
    /// <remarks>
    /// Postfix 时机 = 消息已确定发出。
    /// 发信机公开频道与无线电秘密频道记录在 Patch.Record.cs（各自独立通道）；PhotoSend 的「![文字](路径)」文字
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
