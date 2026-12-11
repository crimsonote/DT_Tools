// 作用：声明皮肤全解锁功能、配置项与启用状态；不实现补丁与运行时逻辑。
using DT_Tools.Core;
using DT_Tools.Core.Attributes;

namespace DT_Tools.Features.UnlockCostumes
{
    [PatchFeature(
        "皮肤全解锁：本地视为拥有全部商城皮肤（角色 102/103 的 Costume1）。开启期间商店皮肤页签只显示已拥有项（无法购买皮肤）；切换皮肤仍需在商店皮肤页手动确认。\n联机同步走 Steam 大厅成员数据键 costume，服务端不校验皮肤归属；其他玩家可选择未拥有内容。",
        defaultEnabled: false,
        side: FeatureSide.Client,
        Tags = FeatureTag.SysEconomy | FeatureTag.PlayerIdentity | FeatureTag.UiShop,
        Author = "梦初雪")]
    public sealed class UnlockCostumesFeature
    {
    }
}
