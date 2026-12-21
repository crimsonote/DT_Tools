// 作用：声明聊天 /lang 入口功能与启用状态；不实现补丁与命令逻辑。
using DT_Tools.Core.Attributes;

namespace DT_Tools.Features.LanguageChat
{
    /// <summary>
    /// 聊天 <c>/lang</c> 入口：在房主侧拦截聊天指令，读写跨模组语言表。
    /// </summary>
    /// <remarks>
    /// 与命令域的 <c>/lang</c> 共用 <see cref="DT_Tools.Core.LanguageRegistry"/> 的同一份表；
    /// 聊天入口面向所有玩家（设置自己），房主子命令仅房主可用。
    /// </remarks>
    [PatchFeature(
        "聊天 /lang 入口：玩家在聊天框输入 /lang 查看或设置语言，房主可用 /lang set 调整他人。",
        defaultEnabled: true,
        side: FeatureSide.Host,
        Tags = FeatureTag.UiChat | FeatureTag.SysHost,
        Author = "crimsonote")]
    public sealed class LanguageChatFeature
    {
    }
}
