// 作用：提供强制选角的命令入口；不负责补丁挂载与聊天拦截。
using DT_Tools.Commands;
using DT_Tools.Core.Attributes;
using DT_Tools.Features.ForceRinPick;

namespace DT_Tools.Commands.ForcePick
{
    /// <summary>
    /// /force_pick — 强制指定玩家本次选角为指定角色。
    /// </summary>
    /// <remarks>
    /// 与聊天指令 <c>!force</c> 共用 <see cref="ForceRinPickLogic"/> 的一次性登记表：
    /// 命令只登记，真正的改写发生在服务端 <c>GameRoom.PickCharacter</c> 的 Prefix 里。
    /// 段 <c>[ForceRinPick]</c> 关闭时命令仍可注册，但功能补丁不生效，因此命令会提示先启用。
    /// </remarks>
    internal sealed class ForcePickCommand : ICommand
    {
        public string Name => "force_pick";

        public string[] Aliases => new[] { "fp", "强制选角" };

        public string Usage => "force_pick <玩家ID|玩家名> [角色ID|角色名]";

        public string Description => "强制指定玩家本次选角为指定角色（仅房主；需启用 [ForceRinPick] 功能段）。省略角色时用段里的 DefaultCharacter。";

        public string Author => "crimsonote";

        public FeatureTag Tags => FeatureTag.PlayerIdentity | FeatureTag.SysHost;

        public bool RequireHost => true;

        public CommandResult Execute(CommandContext ctx)
        {
            if (!DT_Tools.Core.Engine.Enabled<ForceRinPickFeature>())
            {
                const string disabled = "功能段 [ForceRinPick] 未启用，强制选角不会生效。";
                ctx.Warn(disabled);
                return CommandResult.Fail("feature_disabled", disabled);
            }

            if (ctx.Args.Length < 1)
            {
                string usage = $"用法: /{Usage}";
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
    }
}
