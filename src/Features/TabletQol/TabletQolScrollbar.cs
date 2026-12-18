// 作用：实现会议/调查阶段平板两项优化的相关逻辑；不负责其他功能的补丁与配置。
using DT_Tools.Core;
using DT_Tools.Game;
using UnityEngine;
using UnityEngine.UI;

namespace DT_Tools.Features.TabletQol
{
    /// <summary>
    /// ① 滚动条：运行时给平板/发信机/讲台大屏列表的 ScrollRect 补上可拖拽滚动条。
    /// </summary>
    /// <remarks>
    /// 装配细节（轨道/手柄/方向/可见性）统一在 <see cref="ScrollbarFactory"/>，本类只负责把
    /// 配置读成参数、按功能区分条名与日志。
    /// 默认贴边（BarOffset=0）；BarTrackClickPages 打开时轨道吃点击（关闭则轨道不抢底下按钮的点击，
    /// 只留手柄可拖）。replaceExisting：举报页那根原版 Scrollbar 轨道/手柄两张 Image 的 alpha
    /// 都是 0，看不见却 raycastTarget=1，继续 active 会吃掉右侧一竖条的点击 ⇒ 换上我们的并隐藏它。
    /// 自己挂过的那根按条名认出来，重复调用仍是空操作。
    /// </remarks>
    internal static class TabletQolScrollbar
    {
        /// <summary>本功能挂的条名；按它识别「已是我们挂的」，也用于热关闭时清理。</summary>
        internal const string BarName = "DT_TabletScrollbar";

        /// <summary>
        /// 给指定 ScrollRect 挂滚动条，并记录结果。
        /// </summary>
        /// <param name="scroll">目标滚动区。</param>
        /// <param name="label">列表名（日志用）。</param>
        /// <param name="reason">触发原因（日志用）。</param>
        /// <param name="replaceExisting">是否换掉原版自带的滚动条。</param>
        /// <param name="owner">列表所属界面名（日志用，默认「平板」）。</param>
        /// <returns>本次是否新挂上。</returns>
        public static bool Attach(ScrollRect scroll, string label, string reason, bool replaceExisting = false, string owner = "平板")
        {
            if (scroll == null)
                return false;

            var result = ScrollbarFactory.Attach(
                scroll,
                null,                                   // 挂在可视区内侧（与旧行为一致）
                BarName,
                TabletQolFeature.BarWidth,
                TabletQolFeature.BarOffset,
                TabletQolFeature.BarAlwaysVisible,
                TabletQolFeature.BarTrackClickPages,
                replaceExisting);

            if (result.AlreadyOurs || !result.Attached)
                return false;

            Log.Info<TabletQolFeature>(
                $"{owner}列表已挂滚动条：{label}（{reason}；{(result.Vertical ? "右侧竖条" : "底部横条")}，" +
                $"宽 {Mathf.Clamp(TabletQolFeature.BarWidth, 4, 40)}px，内缩 {Mathf.Clamp(TabletQolFeature.BarOffset, 0, 60)}px，" +
                $"{(TabletQolFeature.BarAlwaysVisible ? "常驻" : "内容超出时才出现")}，" +
                $"{(TabletQolFeature.BarTrackClickPages ? "轨道吃点击" : "轨道不吃点击")}；" +
                $"当时轴=竖{scroll.vertical}/横{scroll.horizontal}{(result.AxisForced ? "（都没开，按竖排处理）" : "")}" +
                $"{(result.Replaced == null ? "" : $"；原版自带那根（{result.Replaced.name}）已换成本条并隐藏")}）");
            if (result.Replaced != null)
                result.Replaced.gameObject.SetActive(false);   // 看不见却吃点击的那根，别再挡着

            return true;
        }
    }
}
