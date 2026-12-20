// 作用：提供强制选角的命令入口；不负责补丁挂载与聊天拦截。
using DT_Tools.Commands;
using DT_Tools.Core.Attributes;
using DT_Tools.Features.ForceRinPick;
using DT_Tools.Game;
using Protocol;

namespace DT_Tools.Commands.ForcePick
{
    /// <summary>
    /// /force_pick — 房主强制指定玩家本次选角；非房主降级为只给自己选角。
    /// </summary>
    /// <remarks>
    /// 房主路径与聊天指令 <c>!force</c> 共用 <see cref="ForceRinPickLogic"/> 的一次性登记表：
    /// 命令只登记，真正的改写发生在服务端 <c>GameRoom.PickCharacter</c> 的 Prefix 里。
    /// 非房主路径无法触碰服务端的登记表，只能发送 <c>C_PICK_CHARACTER</c> 给自己选角，
    /// 且服务端仍会按选角阶段与角色占用情况决定是否接受。
    /// 段 <c>[ForceRinPick]</c> 关闭时命令仍可注册，但功能补丁不生效，因此命令会提示先启用。
    /// </remarks>
    internal sealed class ForcePickCommand : ICommand
    {
        public string Name => "force_pick";

        public string[] Aliases => new[] { "fp", "强制选角" };

        public string Usage => "force_pick <玩家ID|玩家名> [角色ID|角色名]（房主） / force_pick [角色]（非房主）";

        public string Description => "房主：强制指定玩家本次选角为指定角色；非房主：只能为自己请求选角。需启用 [ForceRinPick] 功能段。";

        public string Author => "crimsonote";

        public FeatureTag Tags => FeatureTag.PlayerIdentity | FeatureTag.SysHost;

        // 门禁不在这里做：房主可以指定他人，非房主降级为自己选角。
        public bool RequireHost => false;

        public CommandResult Execute(CommandContext ctx)
        {
            if (!DT_Tools.Core.Engine.Enabled<ForceRinPickFeature>())
            {
                const string disabled = "功能段 [ForceRinPick] 未启用，强制选角不会生效。";
                ctx.Warn(disabled);
                return CommandResult.Fail("feature_disabled", disabled);
            }

            return HostGuard.IsHost ? ExecuteHost(ctx) : ExecuteClient(ctx);
        }

        /// <summary>房主：登记一次性强制目标，由服务端 PickCharacter 的 Prefix 改写。</summary>
        private static CommandResult ExecuteHost(CommandContext ctx)
        {
            if (ctx.Args.Length < 1)
            {
                string usage = "用法: /force_pick <玩家ID|玩家名> [角色ID|角色名]";
                ctx.Warn(usage);
                return CommandResult.Fail("missing_target", usage);
            }

            Server.Game.Player target = ForceRinPickLogic.ResolveTarget(ctx.Args[0]);
            if (target == null)
            {
                string miss = $"未找到玩家：{ctx.Args[0]}";
                ctx.Warn(miss);
                return CommandResult.Fail("target_not_found", miss);
            }

            string charArg = ctx.Args.Length > 1 ? ctx.Args[1] : ForceRinPickFeature.DefaultCharacter;
            int characterId = ForceRinPickLogic.ResolveCharacter(charArg);
            if (characterId <= 0)
            {
                string miss = $"未找到角色：{charArg}";
                ctx.Warn(miss);
                return CommandResult.Fail("character_not_found", miss);
            }

            ForceRinPickLogic.Mark(target.PublicInfo.PlayerId, characterId);
            string text =
                $"已安排：玩家 {target.PublicInfo.PlayerId}（{target.Name}）本次选角强制为 {charArg}（DataId {characterId}）。";
            ctx.Reply(text);
            return CommandResult.Success(new { playerId = target.PublicInfo.PlayerId, characterId });
        }

        /// <summary>非房主：只为自己发 C_PICK_CHARACTER；单参按角色解析，双参取第二个。</summary>
        private static CommandResult ExecuteClient(CommandContext ctx)
        {
            string charArg = ctx.Args.Length >= 2
                ? ctx.Args[1]
                : ctx.Args.Length == 1
                    ? ctx.Args[0]
                    : ForceRinPickFeature.DefaultCharacter;

            int characterId = ForceRinPickLogic.ResolveCharacter(charArg);
            if (characterId <= 0)
            {
                string miss = $"未找到角色：{charArg}。非房主只能对自己使用：force_pick [角色]。";
                ctx.Warn(miss);
                return CommandResult.Fail("character_not_found", miss);
            }

            if (!ClientPackets.TrySend(new C_PICK_CHARACTER { CharacterId = characterId }, out string error))
            {
                string fail = $"选角发包失败：{error}";
                ctx.Warn(fail);
                return CommandResult.Fail("send_failed", fail);
            }

            string text =
                $"非房主：只能为自己选角，已发送 C_PICK_CHARACTER → {charArg}（DataId {characterId}）；服务端可能拒绝已被占用的角色。";
            ctx.Reply(text);
            return CommandResult.Success(new { self = true, characterId });
        }
    }
}
