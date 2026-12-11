// 作用：声明退出票据修复功能的元数据与开关；不实现补丁与运行时逻辑。
using DT_Tools.Core;
using DT_Tools.Core.Attributes;

namespace DT_Tools.Features.SteamQuitFix
{
    [PatchFeature(
        "退出票据修复：游戏在本体 OnApplicationQuit 中已调用 SteamAPI.Shutdown，却在随后的 OnDestroy 里取消 WebAPI 票据，导致正常退出报 Steamworks is not initialized，并使 _voice.OnDestroy 被跳过。本补丁在关停前取消票据，并兜底吞掉关停后的取消异常。",
        defaultEnabled: true,
        side: FeatureSide.Both,
        Tags = FeatureTag.SysBackend,
        Author = "梦初雪")]
    public sealed class SteamQuitFixFeature
    {
    }
}
