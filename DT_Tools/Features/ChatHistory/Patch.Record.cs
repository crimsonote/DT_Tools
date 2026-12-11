using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.ChatHistory
{
    /// <summary>
    /// 打字机公开频道记录点：SendDeviceChatMessage 无本地拒绝分支（0.1.18c VoiceManager.cs:1286
    /// 直接 SendChatPacket），Postfix 即实际发出。
    /// </summary>
    /// <remarks>
    /// 打字机历史独立成池，不与全局聊天混用。
    /// </remarks>
    [HarmonyPatch(typeof(VoiceManager), nameof(VoiceManager.SendDeviceChatMessage))]
    internal static class ChatHistoryRecordInterphoneOpenPatch
    {
        private static void Postfix(string message)
        {
            if (!Engine.Enabled<ChatHistoryFeature>())
                return;
            ChatHistoryStore.Record(ChatHistoryChannel.InterphoneOpen, message);
        }
    }

    /// <summary>
    /// 打字机秘密频道记录点：SendSecretChatMessage 冷却未就绪时静默拒绝不发包
}
