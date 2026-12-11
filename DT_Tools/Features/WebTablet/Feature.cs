using DT_Tools.Core;
using DT_Tools.Core.Attributes;
using DT_Tools.Game.WebTablet;

namespace DT_Tools.Features.WebTablet
{
    /// <summary>
    /// 平板电脑（实验性）：采集聊天、命题、线索、照片与阶段切换，供 WebUI「平板电脑」应用展示、导出与发言。
    /// </summary>
    /// <remarks>
    /// 补丁只做采集，不改变游戏逻辑。关闭时清空存储，阶段记录一并忘记，重新启用后由 SyncState 补齐。
    /// 发言与照片经 WebConsole 发出，协议与游戏内平板相同（见 Game/WebTablet/WebTabletBridge.cs）。
    /// </remarks>
    [PatchFeature(
        "平板电脑（实验性）：WebUI 新增「平板电脑」应用，左侧聊天、右侧线索；记录阶段切换，支持导出文本或图片、清理，并可在大厅与学级裁判发言。\n0.2.3 起裁判阶段每人每场只能成功提交 1 张照片，第 2 张起被服务端静默丢弃（界面仍显示成功）。",
        defaultEnabled: false,
        side: FeatureSide.Client,
        Tags = FeatureTag.UiTablet | FeatureTag.UiChat,
        Author = "梦初雪")]
    public sealed class WebTabletFeature
    {
        /// <summary>
        /// 聊天流最多保留的条数；0 表示不裁剪。
        /// </summary>
        /// <remarks>
        /// 旧实现固定 1000 条。改为配置后由 <see cref="WebTabletStore.SetMaxLines"/> 热更新
        /// （<c>HandleState</c> 每次读取，改配置立即生效）。
        /// </remarks>
        [Config("聊天流最多保留多少条（0 = 不限制）。默认 10000；改小会在下次入库时裁掉最旧的记录。", Min = 0, Max = 100000)]
        public static int MaxLines = 10000;

        /// <summary>装载/热开启时应用聊天上限（启动读档不触发 OnEnabled，故两处都要）。</summary>
        private static void OnLoaded() => WebTabletStore.SetMaxLines(MaxLines);

        /// <summary>
        /// 启动时若功能已启用：恢复历史并应用聊天上限。
        /// </summary>
        /// <remarks>
        /// AGENTS.md §8：启动读档不触发 OnEnabled，必须在 OnPatched 补做。
        /// </remarks>
        private static void OnPatched()
        {
            if (!Engine.Enabled<WebTabletFeature>())
                return;

            WebTabletStore.SetMaxLines(MaxLines);
            WebTabletHistory.Load();
        }

        private static void OnEnabled()
        {
            WebTabletStore.SetMaxLines(MaxLines);
            WebTabletHistory.Load();
        }

        /// <summary>
        /// 热关闭：先落盘，再清空内存与阶段记录（AGENTS.md §8 副作用清理）。
        /// </summary>
        private static void OnDisabled()
        {
            WebTabletHistory.Save();
            WebTabletStore.Reset();
        }
    }
}
