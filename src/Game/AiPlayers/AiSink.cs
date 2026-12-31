// 作用：把发给单个 AI 的 S_* 包转交观察中枢；不修改包、不影响真实网络。
using System;
using DummyClient;
using Google.Protobuf;
using UnityEngine;

namespace DT_Tools.Game.AiPlayers
{
    /// <summary>合成会话的底层接收端。HostPeerSession 只把它当作普通玩家的出站网络。</summary>
    public sealed class AiSink : IPacketSink
    {
        private readonly AiHub _hub;
        private readonly string _aiId;
        private int _faults;

        public AiSink(AiHub hub, string aiId)
        {
            _hub = hub ?? throw new ArgumentNullException(nameof(hub));
            _aiId = aiId ?? throw new ArgumentNullException(nameof(aiId));
        }

        public void Send(IMessage packet)
        {
            if (packet == null) return;
            try
            {
                _hub.Apply(_aiId, packet, Time.realtimeSinceStartup);
            }
            catch (Exception ex)
            {
                _faults++;
                if (_faults <= 3 || _faults % 100 == 0)
                    Log.Warn("AiPlayer", ex, $"归一化 AI 观察包 {packet.Descriptor?.Name} 失败（累计 {_faults} 次）");
            }
        }
    }
}
