using DT_Tools.Core.Attributes;

namespace DT_Tools.Features.DoorLockServer
{
    /// <summary>
    /// 锁门服务端：0.1.x 的原版 <c>Door.HandleEvent</c> 只允许黑幕锁门，本功能按 LockDoorMode
    /// 额外放行黑方/白方/所有身份，并调整冷却间隔。
    /// </summary>
    /// <remarks>
    /// ⚠️ 0.2.0 不可恢复：游戏删除了玩家锁门机制。
    /// <c>Server.Game.Door.HandleEvent</c> 变成空实现（0.2.0 Assembly-CSharp.decompiled.cs:214812），
    /// 客户端 <c>Door.Interact</c> 只发 <c>C_INTERACT_DOOR</c>（:3163），没有 <c>C_HANDLE_DOOR</c> 的发送点，
    /// <c>LockDoor()</c> 只被 Lever 使用（:215170/:215212/:215262），
    /// <c>S_COOLTIME_SABOTAGE</c> 改作证据销毁冷却（:57694）。
    /// 因此本功能在该版本不会触发（默认关闭），补丁前缀只在恢复该协议的服务端上有意义。
    ///
    /// 保留的实现要点：锁门序列逐句镜像 0.1.21c 的 HandleEvent（冷却用 <c>LockInteract</c> 毫秒版，
    /// 0.2.0 的等价机制），解锁倒计时用 <c>StateList[1]/[2]</c> 自行推进（原版 <c>TickDoor</c>
    /// 已在 0.2.0 删除，改用 public 的 <c>LockDoor</c>/<c>UnlockDoor</c>/<c>BroadcastState</c> 组合）。
    /// 客户端按钮显示由「SabotageButtonUnlock」负责；能否锁门取决于房主是否启用本功能。
    /// </remarks>
    [PatchFeature(
        "锁门服务端（0.2.0 起游戏已删除玩家锁门，本功能不会触发）：LockDoorMode 选额外放行谁（Dark=默认原版仅黑幕；Black=黑幕+黑方；White=黑幕+白方；All=全部）；锁门冷却间隔 Interval 可调（原版 40s，0=无冷却）。",
        defaultEnabled: false,
        side: FeatureSide.Host,
        Tags = FeatureTag.GameDoor,
        Author = "梦初雪")]
    public sealed class DoorLockServerFeature
    {
        [Config("锁门额外放行身份：Dark=默认（原版档位，仅黑幕）；Black=黑幕+黑方；White=黑幕+白方；All=全部。")]
        public static LockDoorMode Mode = LockDoorMode.Black;

        [Config("锁门冷却间隔（秒）：多久可以再次锁门（服务端判定，客户端倒计时自动跟随）。0=无冷却。原版 40。")]
        public static int Interval = 40;
    }
}
