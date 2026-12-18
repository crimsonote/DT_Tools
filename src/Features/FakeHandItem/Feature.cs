// 作用：声明伪造手持外观功能的配置与生命周期；不实现状态机与补丁。
using DT_Tools.Core.Attributes;

namespace DT_Tools.Features.FakeHandItem
{
    [PatchFeature(
        "伪造手持外观：开了以后手上一直有东西。优先级为真实 Hand → 真实 Weapon（发包让它常驻显示）→ 配置的 TargetDataId（用同 DataId 的真实物品对象伪造）；大厅、选角、生存都生效，任意阵营可用。",
        defaultEnabled: false,
        side: FeatureSide.Client,
        Tags = FeatureTag.PlayerVisual | FeatureTag.GameWeapon,
        Author = "梦初雪")]
    public sealed class FakeHandItemFeature
    {
        [Config("空手时要显示的物品 DataId（默认 2001 小刀）。选项复用 ItemPools.Full（10xx 道具/材料/任务物、20xx 武器、30xx 娱乐道具、灯笼），排除平板与问号花；只有存在同 DataId 的真实物品对象时才显示。带风险标记的项仅提示风险，不阻止使用。")]
        public static int TargetDataId = Define.ITEM_ID_KNIFE;

        [Config("诊断日志：每次状态迁移（Real/Fake/Empty）、门闩拒绝原因与三个触发点命中的输出，同一原因限流。")]
        public static bool DiagnosticLog = true;

        private static void OnLoaded() => FakeHandItemLogic.BindOptions();

        private static void OnEnabled()
        {
            FakeHandItemLogic.Reset();
            FakeHandItemLogic.LogEnabledDiagnostics();
        }

        private static void OnDisabled() => FakeHandItemLogic.DisableAndClear();
    }
}
