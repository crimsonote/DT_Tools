using DT_Tools.Core;
using DT_Tools.Game;
using HarmonyLib;

namespace DT_Tools.Features.Mp3Voice
{
    internal static class Mp3VoicePatch
    {
        /// <summary>按 V 判定：放歌且发送方式为代采时返回 false（等效「始终开麦」）。</summary>
        [HarmonyPatch(typeof(VoiceManager), nameof(VoiceManager.IsPushTalk), MethodType.Getter)]
        internal static class PushToTalkHook
        {
            private static void Postfix(ref bool __result)
            {
                if (!Engine.Enabled<Mp3VoiceFeature>()) return;
                if (!Mp3VoiceFeature.IgnorePushToTalk) return;
                if (!MicBroadcast.Playing) return;

                MicBroadcast.TransportState snap = MicBroadcast.Snapshot();
                if (snap == null || snap.Send != MicBroadcast.SendVirtual) return;   // mix/local 一律不强制
                __result = false;
            }
        }
    }
}