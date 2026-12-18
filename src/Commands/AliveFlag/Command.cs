// 作用：实现 /set_alive 命令的参数解析与执行；不负责命令注册与其他命令。
using System.Collections.Generic;
using System.Linq;
using DT_Tools.Core.Attributes;
using DT_Tools.Game;
using Server.Game;

namespace DT_Tools.Commands.AliveFlag
{
    internal sealed class AliveFlagCommand : ICommand
    {
        public string Name => "set_alive";
        public string[] Aliases => new[] { "setalive", "死活" };
        public string Usage => "set_alive <all|#playerId> <0|1|false|true> [corpse]";
        public string Description => "直接改写指定玩家的 IsAlive 标记：1 恢复为存活，0 切为死亡。加 corpse 参数时同步处理尸体（0 在原死亡位置生成尸体，1 清理该玩家尸体并清掉发现记录与庭审引用）；不加则只翻状态、不碰尸体。需房主·Survive/Detective/Trial 阶段。";
        public string Author => "梦初雪";
        public FeatureTag Tags => FeatureTag.GameKill;
        public bool RequireHost => true;

        public CommandResult Execute(CommandContext ctx)
        {
            if (!AliveFlagArgs.TryParse(ctx.Args, out var args, out string parseError))
            {
                ctx.Reply($"{parseError}。用法: /{Usage}");
                return CommandResult.Fail("invalid args");
            }

            var room = GameRoom.Instance;
            if (room == null)
            {
                ctx.Reply("当前没有活动的游戏房间。");
                return CommandResult.Fail("no room");
            }

            if (!AliveFlagLogic.TryGuard(room, out string guardCode, out string guardText))
            {
                ctx.Reply(guardText);
                return CommandResult.Fail(guardCode);
            }

            var corpseTouched = new List<Server.Game.Player>();

            if (args.All)
            {
                var candidates = room.Players
                    .Where(p => p?.PublicInfo != null && !p.IsSpectator)
                    .OrderBy(p => p.PublicInfo.PlayerId)
                    .ToList();

                var flip = candidates.Where(p => p.IsAlive != args.Alive).ToList();
                var same = candidates.Where(p => p.IsAlive == args.Alive).ToList();

                if (flip.Count == 0 && !args.WithCorpse)
                {
                    ctx.Reply($"全员已经是{(args.Alive ? "存活" : "死亡")}状态，无需变更。");
                    return CommandResult.Success(AliveFlagFormat.Result(args.Alive,
                        new List<Server.Game.Player>(), false, corpseTouched));
                }

                AliveFlagLogic.Apply(room, flip, args.Alive, args.WithCorpse, corpseTouched);
                if (args.WithCorpse)
                    AliveFlagLogic.ApplyCorpseOnly(room, same, args.Alive, corpseTouched);

                ctx.Reply(flip.Count == 0
                    ? AliveFlagFormat.CorpseOnly(args.Alive, candidates, corpseTouched)
                    : AliveFlagFormat.Reply(flip, args.Alive, args.WithCorpse, corpseTouched));

                return CommandResult.Success(AliveFlagFormat.Result(args.Alive, flip, args.WithCorpse,
                    corpseTouched));
            }

            var one = PlayerQuery.FindById(room, args.PlayerId);
            if (one == null)
            {
                ctx.Reply($"找不到 PlayerId={args.PlayerId} 的玩家，可用 /list_alive 查看存活玩家列表。");
                return CommandResult.Fail("target not found");
            }

            if (one.IsSpectator)
            {
                ctx.Reply($"#{args.PlayerId} {one.Name} 是观战者，不参与存活标记。");
                return CommandResult.Fail("target is spectator");
            }

            if (one.IsAlive == args.Alive)
            {
                if (!args.WithCorpse)
                {
                    ctx.Reply(AliveFlagFormat.Already(args.Alive, one.Name, args.PlayerId));
                    return CommandResult.Success(AliveFlagFormat.Result(args.Alive,
                        new List<Server.Game.Player>(), false, corpseTouched));
                }

                var solo = new List<Server.Game.Player> { one };
                AliveFlagLogic.ApplyCorpseOnly(room, solo, args.Alive, corpseTouched);
                ctx.Reply(AliveFlagFormat.CorpseOnly(args.Alive, solo, corpseTouched));
                return CommandResult.Success(AliveFlagFormat.Result(args.Alive,
                    new List<Server.Game.Player>(), true, corpseTouched));
            }

            var targets = new List<Server.Game.Player> { one };
            AliveFlagLogic.Apply(room, targets, args.Alive, args.WithCorpse, corpseTouched);
            ctx.Reply(AliveFlagFormat.Reply(targets, args.Alive, args.WithCorpse, corpseTouched));
            return CommandResult.Success(AliveFlagFormat.Result(args.Alive, targets, args.WithCorpse,
                corpseTouched));
        }
    }
}
