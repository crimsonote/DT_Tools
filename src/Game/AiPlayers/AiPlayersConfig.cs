// 作用：声明 AI 玩家模组侧配置；不负责注册、观察或执行。
using DT_Tools.Core.Attributes;

namespace DT_Tools.Game.AiPlayers
{
    /// <summary>AI 玩家模组侧的运行参数与人类节奏上限。</summary>
    [ConfigSection("AI 玩家：合成正常玩家会话、行动限速/限频与自动应答。")]
    public sealed class AiPlayersConfig
    {
        [Config("是否允许创建和控制 AI 玩家。关闭后已有 AI 停止接收新意图。")]
        public static bool Enabled = true;

        [Config("移动速度系数（相对角色当前 Speed）。正常玩家为 1.0，默认略慢以留出人类反应余量。", Min = 0.5f, Max = 1.0f)]
        public static float SpeedFactor = 0.94f;

        [Config("每个 AI 创建时在 SpeedFactor 上的随机抖动，避免所有 AI 同步移动。", Min = 0f, Max = 0.08f)]
        public static float SpeedJitter = 0.04f;

        [Config("两次非自动交互之间的最短间隔（秒）。原版 InteractLock 为 0.5 秒。", Min = 0.5f, Max = 5f)]
        public static float InteractGapSeconds = 0.55f;

        [Config("单个 AI 创建后随机分配的人类反应延迟上限（秒），用于意图/阶段确认。", Min = 0f, Max = 2f)]
        public static float ReactionJitterSeconds = 0.35f;

        [Config("是否自动回复阶段切换的 C_COMPLETE_PACKET，避免服务端等待 10 秒宽限。")]
        public static bool AutoCompletePacket = true;

        [Config("进入选角阶段后是否自动提交创建时分配的角色，避免等待 40 秒强制随机。")]
        // 默认关闭：进入选人阶段不自动选人，由 agent 主动发包（pick）决定角色。
        public static bool AutoPickCharacter = false;

        [Config("进入选人阶段后是否自动选择随机角色（发送 C_PICK_CHARACTER CharacterId=-2）。开启时优先于 AutoPickCharacter；服务端尚未进入可接收选人的瞬间会自动短重试。")]
        public static bool AutoPickRandom = true;

        [Config("每个小队最多允许创建的 AI 玩家数（仍受房间座位与人数上限约束）。", Min = 1, Max = 16)]
        public static int MaxAiPlayers = 8;

        [Config("事件环形缓冲容量；外部游标落后时旧事件会被淘汰。", Min = 500, Max = 20000)]
        public static int EventCapacity = 8000;

        [Config("是否为 AI 玩家创建原版客户端 Player 实体，并用 Rigidbody2D 物理驱动移动。关闭后移动会拒绝执行，不再回退到无碰撞的坐标路径。")]
        public static bool UseClientEntity = true;

        [Config("AI 动作模式：Faithful=要求真实走位与交互提示；FastLocal=仅测试房跳过走位和提示，仍保留服务端状态、物品与计时约束。")]
        public static AiExecutionMode ExecutionMode = AiExecutionMode.Faithful;

        [Config("外部控制器心跳租约秒数。0=不检查；超时后停止当前移动并暂停 AI，但保留游戏内会话。", Min = 0f, Max = 60f)]
        public static float ControllerLeaseSeconds = 15f;

        [Config("自定义坐标校验使用的角色净空半径（世界单位）。", Min = 8f, Max = 128f)]
        public static float PointClearanceRadius = 36f;
    }
}
