using System.Collections.Generic;
using DT_Tools.Core;
using DT_Tools.Core.Attributes;
using DummyClient;
using Server.Game;
using Steamworks;
using UnityEngine;

namespace DT_Tools.Features.ForceRelay
{
    /// <summary>
    /// 隐私保护：强制 P2P 走 Steam SDR 中继，关闭 ICE 直连，避免交换真实公网 / 内网候选地址。
    /// </summary>
    /// <remarks>
    /// 原版 SteamP2PTransport.ConfigureTransportSelection（0.1.18c DummyClient/SteamP2PTransport.cs:182）设置 ICE_Enable=-1（用户默认）、ICE_Penalty=0、SDR_Penalty=1000。本功能覆盖为 ICE_Enable=0 + SDR_Penalty=0，两端各自生效（side=Both）。
    /// OnPatched 时 Steam 可能尚未就绪，故全部 try/catch；真正生效依赖 ConfigureTransportSelection 的 Postfix（进房 Init 时必跑）。
    /// 热切链路：开关变化时对房主侧已建立的 guest 连接各发起一条新连接，
    /// 由原生 <c>P2PSessionManager.AssignConnection</c>（0.1.18c :167923）替换并关闭旧连接；旧连接回调被 <c>ClearConnection</c>（:167935）判成 stale 忽略。
    /// </remarks>
    [PatchFeature(
        "隐私保护强制中继：关闭 ICE 直连，P2P 仅走 Steam SDR 中继，避免暴露真实 IP（两端各自生效）。" +
        "开关变化时可对已建立的连接热切（房主侧发起，其他玩家无需安装）。",
        defaultEnabled: false,
        side: FeatureSide.Both,
        Tags = FeatureTag.SysNetwork,
        Author = "梦初雪, crimsonote")]
    public sealed class ForceRelayFeature
    {
        // 与原版 ConfigureTransportSelection 对齐（0.1.18c SteamP2PTransport.cs:184）
        const int VanillaIceEnable = -1;
        const int VanillaIcePenalty = 0;
        const int VanillaSdrPenalty = 1000;

        // ICE_Enable=0 → Disable（DescribeIceEnable，同文件:248）
        const int ForceIceEnable = 0;
        const int ForceIcePenalty = 100000;
        const int ForceSdrPenalty = 0;

        /// <summary>开关变化时，对已建立的房间连接自动热切（房主侧发起）。</summary>
        [Config("开关变化时，对已建立的房间连接自动热切：新建一条连接替换，旧连接由游戏自动关闭。" +
                "只房主需要安装；其他玩家走接收方，原生自动完成。")]
        public static bool HotSwitchLinks = true;

        /// <summary>客户端也允许主动发起热切（默认关，房主发起仍是安全路径）。</summary>
        [Config("客户端主动热切（默认关）：客户端自己发起对房主的新连接。" +
                "开启后客户端也会在开关变化时重建自己到房主的连接；需要本机安装本插件。" +
                "房主没装也能用（房主侧原生接受入站连接）。")]
        public static bool ClientInitiated = false;

        /// <summary>热切新连接的等待超时（秒），超时放弃并保留旧连接。</summary>
        [Config("热切新连接的等待超时（秒）：超时未连上就放弃，旧连接保持不动。", Min = 1f, Max = 30f)]
        public static float SwitchTimeoutSeconds = 5f;

        /// <summary>待接管的新连接，键 = 新连接句柄。</summary>
        private static readonly Dictionary<HSteamNetConnection, PendingSwitch> Pending =
            new Dictionary<HSteamNetConnection, PendingSwitch>();

        /// <summary>一条待接管的新连接。</summary>
        private struct PendingSwitch
        {
            public CSteamID Peer;
            public HostPeerSession Session;
            public HSteamNetConnection Old;
            public float Deadline;
        }

        /// <summary>
        /// 补丁挂载后：若 cfg 已启用则尝试覆盖（Steam 未就绪时静默跳过，见 AGENTS.md §8）。
        /// </summary>
        public static void OnPatched()
        {
            try
            {
                if (Engine.Enabled<ForceRelayFeature>())
                    ApplyForceRelay(log: true);
            }
            catch (global::System.Exception ex)
            {
                // 门闩仍生效；进房时 ConfigureTransportSelection Postfix 会再应用
                Log.Warn(Engine.SectionOf(typeof(ForceRelayFeature)), ex, "OnPatched 应用中继配置失败（将在进房 Init 时重试）");
            }
        }

        public static void OnEnabled()
        {
            try { ApplyForceRelay(log: true); }
            catch (global::System.Exception ex)
            {
                Log.Warn(Engine.SectionOf(typeof(ForceRelayFeature)), ex, "OnEnabled 应用失败");
            }

            // 配置已生效后，把已有连接热切到新路径（房主切 guest；客户端可选切自己到房主）。
            CoroutineHost.Post(() => SwitchLinks("开启强制中继"));
        }

        public static void OnDisabled()
        {
            try { RestoreVanilla(); }
            catch (global::System.Exception ex)
            {
                Log.Warn(Engine.SectionOf(typeof(ForceRelayFeature)), ex, "OnDisabled 恢复失败");
            }

            CoroutineHost.Post(() => SwitchLinks("关闭强制中继"));
        }

        /// <summary>
        /// 强制中继：禁用 ICE，抬高 ICE 惩罚，SDR 无额外惩罚。
        /// </summary>
        /// <param name="log">是否把设置结果输出到日志，默认不输出。</param>
        internal static void ApplyForceRelay(bool log = false)
        {
            // Steam 未初始化时 SetConfigValue 可能抛或返回 false
            if (Managers.Steam == null || !Managers.Steam.IsInitialized)
            {
                if (log)
                    Log.Info(Engine.SectionOf(typeof(ForceRelayFeature)),
                        "Steam 未初始化，跳过本次强制中继配置");
                return;
            }

            bool okIce = SetGlobalInt32(
                ESteamNetworkingConfigValue.k_ESteamNetworkingConfig_P2P_Transport_ICE_Enable,
                ForceIceEnable);
            bool okPen = SetGlobalInt32(
                ESteamNetworkingConfigValue.k_ESteamNetworkingConfig_P2P_Transport_ICE_Penalty,
                ForceIcePenalty);
            bool okSdr = SetGlobalInt32(
                ESteamNetworkingConfigValue.k_ESteamNetworkingConfig_P2P_Transport_SDR_Penalty,
                ForceSdrPenalty);

            if (log)
            {
                if (okIce && okSdr)
                    Log.Info(Engine.SectionOf(typeof(ForceRelayFeature)),
                        $"已强制 SDR 中继（ICE=Disable/{ForceIceEnable}, ICE penalty={ForceIcePenalty}, SDR penalty={ForceSdrPenalty}） ice={okIce} pen={okPen} sdr={okSdr}");
                else
                    Log.Warn(Engine.SectionOf(typeof(ForceRelayFeature)),
                        $"强制中继配置部分失败 ice={okIce} pen={okPen} sdr={okSdr}");
            }
        }

        /// <summary>
        /// 恢复原版 ICE=user-default / ICE penalty=0 / SDR penalty=1000。
        /// </summary>
        internal static void RestoreVanilla()
        {
            if (Managers.Steam == null || !Managers.Steam.IsInitialized)
                return;

            bool ok = SetGlobalInt32(
                    ESteamNetworkingConfigValue.k_ESteamNetworkingConfig_P2P_Transport_ICE_Enable,
                    VanillaIceEnable)
                && SetGlobalInt32(
                    ESteamNetworkingConfigValue.k_ESteamNetworkingConfig_P2P_Transport_ICE_Penalty,
                    VanillaIcePenalty)
                && SetGlobalInt32(
                    ESteamNetworkingConfigValue.k_ESteamNetworkingConfig_P2P_Transport_SDR_Penalty,
                    VanillaSdrPenalty);
            if (ok)
                Log.Info(Engine.SectionOf(typeof(ForceRelayFeature)),
                    "已恢复原版传输选择（ICE=user-default, ICE penalty=0, SDR penalty=1000）");
            else
                Log.Warn(Engine.SectionOf(typeof(ForceRelayFeature)), "恢复原版传输选择失败");
        }

        /// <summary>
        /// 对当前连接发起热切：房主对每个真实 guest 发起；客户端在 <see cref="ClientInitiated"/> 打开时对自己到房主的连接发起。
        /// </summary>
        /// <param name="reason">触发原因，只用于日志。</param>
        internal static void SwitchLinks(string reason)
        {
            if (!HotSwitchLinks)
                return;

            var network = Managers.Network;
            var p2p = network?.P2P;
            if (p2p == null)
                return;

            bool isHost = Managers.Host != null && Managers.Host.IsHost;
            if (!isHost)
            {
                if (ClientInitiated)
                    StartClientSwitch(network, reason);
                return;
            }

            int started = 0;
            foreach (var session in p2p.All)
            {
                if (StartSwitch(session, requirePlayer: true))
                    started++;
            }

            if (started > 0)
            {
                Log.Info(Engine.SectionOf(typeof(ForceRelayFeature)),
                    $"热切链路（{reason}）：已对 {started} 条连接发起重建，等待新连接接管");
            }
        }

        /// <summary>
        /// 客户端主动把「自己到房主」的连接重建一次。
        /// </summary>
        /// <param name="network">当前网络管理器，不能为 null。</param>
        /// <param name="reason">触发原因，只用于日志。</param>
        private static void StartClientSwitch(NetworkManager network, string reason)
        {
            if (network.GameHostSteamId == CSteamID.Nil)
                return;

            if (!(network.GameServer is HostPeerSession session))
                return;

            if (StartSwitch(session, requirePlayer: false))
            {
                Log.Info(Engine.SectionOf(typeof(ForceRelayFeature)),
                    $"热切链路（{reason}）：客户端已发起对房主的重建，等待新连接接管");
            }
        }

        /// <summary>
        /// 对单个会话发起一条新连接并登记为待接管。
        /// </summary>
        /// <param name="session">目标会话，必须有真实 Steam 连接。</param>
        /// <param name="requirePlayer">是否要求会话已绑定真实玩家（房主侧 guest 为 true，客户端到房主为 false）。</param>
        /// <returns>true 表示已发起。</returns>
        private static bool StartSwitch(HostPeerSession session, bool requirePlayer)
        {
            if (session == null)
                return false;

            if (requirePlayer && (session.Player == null || session.Player.IsDummy))
                return false;

            var steam = session.Underlying as SteamP2PSession;
            if (steam == null || steam.Connection == HSteamNetConnection.Invalid)
                return false;

            if (HasPendingFor(session.SteamId))
                return false;

            var identity = default(SteamNetworkingIdentity);
            identity.SetSteamID(session.SteamId);
            var newConn = SteamNetworkingSockets.ConnectP2P(ref identity, 0, 0, null);
            if (newConn == HSteamNetConnection.Invalid)
            {
                Log.Warn(Engine.SectionOf(typeof(ForceRelayFeature)),
                    $"热切建连失败 peer={session.SteamId}（保留旧连接）");
                return false;
            }

            Pending[newConn] = new PendingSwitch
            {
                Peer = session.SteamId,
                Session = session,
                Old = steam.Connection,
                Deadline = Time.realtimeSinceStartup + SwitchTimeoutSeconds,
            };
            return true;
        }

        /// <summary>
        /// 每帧检查待接管的新连接：连上就替换，失败/超时就放弃并保留旧连接。
        /// </summary>
        internal static void TickPending()
        {
            if (Pending.Count == 0)
                return;

            float now = Time.realtimeSinceStartup;
            List<HSteamNetConnection> done = null;

            foreach (var pair in Pending)
            {
                var conn = pair.Key;
                var pending = pair.Value;

                if (!SteamNetworkingSockets.GetConnectionInfo(conn, out var info))
                {
                    (done ??= new List<HSteamNetConnection>()).Add(conn);
                    continue;
                }

                switch (info.m_eState)
                {
                    case ESteamNetworkingConnectionState.k_ESteamNetworkingConnectionState_Connected:
                        // 房主侧是发起方：原生只在「接受入站连接」时自动 Assign（:168806），
                        // 这里补上同一动作；它会关掉旧连接，旧回调由 ClearConnection 判 stale 忽略。
                        Managers.Network?.P2P?.AssignConnection(pending.Peer, conn);
                        Log.Info(Engine.SectionOf(typeof(ForceRelayFeature)),
                            $"热切完成 peer={pending.Peer}，新连接已接管（旧连接由 AssignConnection 关闭）");
                        (done ??= new List<HSteamNetConnection>()).Add(conn);
                        break;

                    case ESteamNetworkingConnectionState.k_ESteamNetworkingConnectionState_ClosedByPeer:
                    case ESteamNetworkingConnectionState.k_ESteamNetworkingConnectionState_ProblemDetectedLocally:
                        Log.Warn(Engine.SectionOf(typeof(ForceRelayFeature)),
                            $"热切失败 peer={pending.Peer} reason={info.m_eEndReason}（保留旧连接）");
                        SteamNetworkingSockets.CloseConnection(conn, 0, null, bEnableLinger: false);
                        (done ??= new List<HSteamNetConnection>()).Add(conn);
                        break;

                    default:
                        if (now >= pending.Deadline)
                        {
                            Log.Warn(Engine.SectionOf(typeof(ForceRelayFeature)),
                                $"热切超时 peer={pending.Peer}（保留旧连接）");
                            SteamNetworkingSockets.CloseConnection(conn, 0, null, bEnableLinger: false);
                            (done ??= new List<HSteamNetConnection>()).Add(conn);
                        }
                        break;
                }
            }

            if (done != null)
            {
                for (int i = 0; i < done.Count; i++)
                    Pending.Remove(done[i]);
            }
        }

        /// <summary>
        /// 客户端的 host 旧连接关闭是否应被忽略（等待新连接接管）。
        /// </summary>
        /// <remarks>
        /// 客户端发起热切时，房主侧先接受新连接并关旧连接，旧连接的 Closed 回调会早于客户端的 Assign；
        /// 若不拦截，<c>ClearConnection</c> 会删掉 <c>_sessions[host]</c> 并触发 60 秒重连遮罩。
        /// </remarks>
        /// <param name="cb">Steam 连接状态回调。</param>
        /// <returns>true 表示跳过原版关闭处理。</returns>
        internal static bool ShouldIgnoreHostClosed(SteamNetConnectionStatusChangedCallback_t cb)
        {
            if (!ClientInitiated)
                return false;

            if (Managers.Host == null || Managers.Host.IsHost)
                return false;

            var state = cb.m_info.m_eState;
            if (state != ESteamNetworkingConnectionState.k_ESteamNetworkingConnectionState_ClosedByPeer
                && state != ESteamNetworkingConnectionState.k_ESteamNetworkingConnectionState_ProblemDetectedLocally)
                return false;

            CSteamID host = Managers.Network != null ? Managers.Network.GameHostSteamId : CSteamID.Nil;
            if (host == CSteamID.Nil)
                return false;

            CSteamID peer = cb.m_info.m_identityRemote.GetSteamID();
            return peer == host && HasPendingFor(peer);
        }

        /// <summary>
        /// 该 peer 是否已有待接管的新连接。
        /// </summary>
        /// <param name="peer">目标 SteamID。</param>
        /// <returns>true 表示已有一条在等，避免重复发起。</returns>
        private static bool HasPendingFor(CSteamID peer)
        {
            foreach (var pair in Pending)
            {
                if (pair.Value.Peer == peer)
                    return true;
            }

            return false;
        }

        /// <summary>
        /// 与游戏 SteamP2PTransport.SetGlobalInt32 同实现
        /// （0.1.18c DummyClient/SteamP2PTransport.cs:269）。
        /// </summary>
        /// <param name="key">要设置的 Steam 网络配置项。</param>
        /// <param name="value">配置值。</param>
        /// <returns>设置成功时为 true。</returns>
        static bool SetGlobalInt32(ESteamNetworkingConfigValue key, int value)
        {
            global::System.IntPtr ptr = global::System.Runtime.InteropServices.Marshal.AllocHGlobal(4);
            try
            {
                global::System.Runtime.InteropServices.Marshal.WriteInt32(ptr, value);
                return SteamNetworkingUtils.SetConfigValue(
                    key,
                    ESteamNetworkingConfigScope.k_ESteamNetworkingConfig_Global,
                    global::System.IntPtr.Zero,
                    ESteamNetworkingConfigDataType.k_ESteamNetworkingConfig_Int32,
                    ptr);
            }
            finally
            {
                global::System.Runtime.InteropServices.Marshal.FreeHGlobal(ptr);
            }
        }
    }
}
