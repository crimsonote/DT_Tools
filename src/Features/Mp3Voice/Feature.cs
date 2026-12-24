using DT_Tools.Core.Attributes;

namespace DT_Tools.Features.Mp3Voice
{
    /// <summary>
    /// 放歌时无视「按V」设置强制开麦，只对代采（virtual）生效。
    /// </summary>
    /// <remarks>
    /// 原版 <c>VoiceManager.RefreshMuteMic</c>：<c>IsPushTalk=true</c> 且没按住 V 时把
    /// <c>Comms.IsMuted</c> 置 true，音乐也会被一起静音。代采模式下管线采集器已被
    /// <c>VirtualMicCapture</c> 顶替，真实麦克风不进管线，所以此时强制开麦是安全的；
    /// mix 模式会读真实麦克风，**不**强制，避免泄漏。
    /// </remarks>
    [PatchFeature(
        "放歌时无视「按V」设置强制开麦（仅代采 virtual 模式；mix 模式不生效，避免真实麦克风泄露）。",
        defaultEnabled: false,
        side: FeatureSide.Client,
        Tags = FeatureTag.SysAudio | FeatureTag.UiChat,
        Author = "crimsonote")]
    public sealed class Mp3VoiceFeature
    {
        /// <summary>是否在代采放歌时强制开麦；关闭则完全按游戏设置（按V）。</summary>
        [Config("放歌时无视「按V」设置强制开麦（仅代采 virtual 模式；mix 模式不生效，避免真实麦克风泄露）。")]
        public static bool IgnorePushToTalk = true;
    }
}