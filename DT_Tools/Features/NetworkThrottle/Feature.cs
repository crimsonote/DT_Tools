using DT_Tools.Core;
using DT_Tools.Core.Attributes;

namespace DT_Tools.Features.NetworkThrottle
{
    /// <summary>
    /// 网络节流（房主侧）：在移动包的出站口做静止去重、按距离降频、死者降频与不可靠发送，
    /// 降低房主上行并减少 SDR 发送队列的排队延迟。
    /// </summary>
    /// <remarks>
    /// 挂点只有一处：<c>Server.Game.HostPeerSession.Send(IMessage)</c>（0.1.18c :180903），
    /// 且只处理 <c>Protocol.S_MOVE</c>；其它包一个字节不碰。
    /// 判定维度：
    /// · 静止去重按「移动者」——内容与上次放行值相同就跳过；
    /// · 降频按「收件人 ↔ 移动者」——同一份移动对不同人可以有不同频率；
    /// · 观测豁免（附身小熊 / 小熊主人）在该维度上强制全速。
    /// 见 AGENTS.md §1、§7、§11。
    /// </remarks>
    [PatchFeature(
        "网络节流（房主侧）：对移动包做静止去重、按距离降频、死者降频与不可靠发送，" +
        "降低房主上行并减少排队延迟。默认关闭，按需在 DT 配置页或 .cfg 打开。",
        defaultEnabled: false,
        side: FeatureSide.Host,
        Tags = FeatureTag.SysNetwork,
        Author = "crimsonote")]
    public sealed class NetworkThrottleFeature
    {
        // ══════════════════ 去重 ══════════════════

        /// <summary>静止 / 无变化时不发移动包。</summary>
        [Config("静止/无变化时不发移动包：位置、朝向、速度、移动状态都没变就跳过。")]
        public static bool SkipIdleMove = true;

        /// <summary>位置容差（世界单位）。</summary>
        [Config("位置容差（世界单位）：小于它视为没动，用来吸收物理抖动。", Min = 0f, Max = 100f)]
        public static float IdlePosEpsilon = 1f;

        /// <summary>速度容差。</summary>
        [Config("速度容差：小于它视为静止，避免推挤/蹭墙的微小速度被当成移动。", Min = 0f, Max = 10f)]
        public static float IdleSpeedEpsilon = 0.05f;

        // ══════════════════ 发送方式 ══════════════════

        /// <summary>S_MOVE 改走不可靠通道。</summary>
        [Config("S_MOVE 改用不可靠发送：丢包不重传、不队头阻塞；丢一包最多让远端停顿 0.1 秒。")]
        public static bool UnreliableMove = true;

        // ══════════════════ 距离降频 ══════════════════

        /// <summary>近距离阈值（世界单位）。0 = 不做距离降频。</summary>
        [Config("距离降频阈值（世界单位）：收件人离移动者超过它就降到远距频率。" +
                "相机半宽约 850，建议 900（屏幕内保持原频）。0 = 关闭距离降频。",
            Min = 0f, Max = 5000f)]
        public static float NearDistance = 900f;

        /// <summary>近距 / 正常收件人的移动广播上限（Hz）。</summary>
        [Config("近距/正常收件人的移动广播上限（Hz）。", Min = 1, Max = 20)]
        public static int NearMoveHz = 10;

        /// <summary>远距收件人的移动广播上限（Hz）。</summary>
        [Config("远距收件人的移动广播上限（Hz）。", Min = 1, Max = 20)]
        public static int FarMoveHz = 5;

        // ══════════════════ 死者 ══════════════════

        /// <summary>死者 / 幽灵收移动的上限（Hz）。</summary>
        [Config("死者/幽灵收移动的上限（Hz）。10 = 与活人同频；5 = 幽灵视角略粗但省包。", Min = 1, Max = 20)]
        public static int GhostMoveHz = 10;

        /// <summary>死者距离裁剪（世界单位）。0 = 不限。</summary>
        [Config("死者距离裁剪（世界单位）：幽灵与移动者超过它就完全不收该移动包。0 = 不限。",
            Min = 0f, Max = 5000f)]
        public static float GhostMaxDistance = 0f;

        // ══════════════════ 观测豁免 ══════════════════

        /// <summary>观测豁免：附身小熊与小熊主人对范围内移动保持全速。</summary>
        [Config("观测豁免：附身小熊（Possess）的玩家、以及小熊主人对熊范围内移动者保持全速，" +
                "兜住客户端靠近提醒与地图标记的时机。")]
        public static bool ObserveExempt = true;

        // ══════════════════ 统计 ══════════════════

        /// <summary>统计日志间隔（秒）。0 = 关闭。</summary>
        [Config("节流统计日志间隔（秒）：每 N 秒打一行放行/跳过计数。0 = 关闭。", Min = 0, Max = 600)]
        public static int StatsSeconds = 10;

        /// <summary>功能热开启：清空节流缓存与计数。</summary>
        public static void OnEnabled()
        {
            NetworkThrottleState.Reset();
        }

        /// <summary>功能热关闭：清空节流缓存与计数。</summary>
        public static void OnDisabled()
        {
            NetworkThrottleState.Reset();
        }
    }
}
