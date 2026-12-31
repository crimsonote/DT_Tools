// 作用：在无游戏程序集环境下验证类人节奏守卫与网格寻路；不启动游戏、不连接模组。
using System;
using System.Collections.Generic;
using DT_Tools.Game.AiPlayers;

namespace DT_Tools.Game.AiPlayers
{
    // AiGrid 的纯逻辑测试只需要坐标值，不引入依赖 Newtonsoft 的完整协议文件。
    public sealed class AiPoint
    {
        public float X { get; set; }
        public float Y { get; set; }
        public AiPoint() { }
        public AiPoint(float x, float y) { X = x; Y = y; }
    }
}

internal static class Program
{
    private static int _passed;
    private static int _failed;

    private static int Main()
    {
        GuardSpeedClamp();
        GuardChatBudget();
        GuardInteractCooldown();
        GuardVotePerEpoch();
        MorseTimingIsRandomTotal();
        GridStraightLine();
        GridAroundWall();
        GridUnreachable();
        GridBlockedGoalSnaps();
        GridOutOfBounds();
        GridSameCell();
        GridValidateCustomPoint();
        GridValidatePointReachability();
        GridRoomBoundaryRequiresDoorLink();
        FineGridAroundFurniture();
        FineGridRespectsRoomBoundary();
        FineGridDoorGapNotCellCenter();
        FullMapFineGridRespectsMapBounds();
        FullMapFineGridRoutesAcrossPhysicalGap();
        FullMapSweptObstacleBlocksCornerClip();
        FineGridBetweenExplicitCells();
        TimelineUnreportedKillHidden();
        TimelineReportedKillNeighbors();
        TimelineObscureOffKillNeighbors();
        TimelineKillOnGridIsLost();
        TimelineAttackTimeForcesFloor();
        TimelineOffsetGridAndPick();
        TimelineDifferentialAgainstDecompiled();
        Console.WriteLine($"AI 纯逻辑测试：PASS {_passed}，FAIL {_failed}");
        return _failed == 0 ? 0 : 1;
    }

    private static void Check(bool condition, string name, string detail = null)
    {
        if (condition)
        {
            _passed++;
            Console.WriteLine($"PASS {name}");
        }
        else
        {
            _failed++;
            Console.WriteLine($"FAIL {name}" + (detail == null ? "" : $" — {detail}"));
        }
    }

    private static void GuardSpeedClamp()
    {
        var g = new AiGuard();
        g.TryApproveMove("a", 0f, 0f, 0.0, 560f, out _, out _, out _);
        g.TryApproveMove("a", 560f, 0f, 0.1, 560f, out float ax, out float ay, out string reason);
        Check(ax < 70f && ax > 55f && Math.Abs(ay) < 0.01f && reason != null,
            "移动超速按速度包络钳制", $"ax={ax} ay={ay} reason={reason}");
    }

    private static void GuardChatBudget()
    {
        var g = new AiGuard();
        int ok = 0;
        for (int i = 0; i < 6; i++)
            if (g.TryApproveChat("a", 10.0 + i * 0.01, out _)) ok++;
        bool sixthRejected = ok == 5;
        bool refilled = g.TryApproveChat("a", 10.4, out _);
        Check(sixthRejected && refilled, "聊天 5 token 预算与每秒回 3", $"ok={ok} refilled={refilled}");
    }

    private static void GuardInteractCooldown()
    {
        var g = new AiGuard(0.55f);
        bool first = g.TryApproveInteract("a", 1.0, out _);
        bool second = g.TryApproveInteract("a", 1.2, out _);
        bool third = g.TryApproveInteract("a", 1.6, out _);
        Check(first && !second && third, "交互最小间隔 0.55 秒", $"{first}/{second}/{third}");
    }

    private static void MorseTimingIsRandomTotal()
    {
        double min = AiInteractionTiming.MorseCompletionDelay(0.0);
        double mean = AiInteractionTiming.MorseCompletionDelay(0.5);
        double max = AiInteractionTiming.MorseCompletionDelay(1.0);
        bool ok = Math.Abs(min - 5.0) < 0.001 &&
                  Math.Abs(mean - 10.0) < 0.001 &&
                  Math.Abs(max - 15.0) < 0.001;
        Check(ok, "Morse 从开始到提交的总耗时在 10±5 秒内随机",
            $"min={min:F2} mean={mean:F2} max={max:F2}");
    }

    private static void GuardVotePerEpoch()
    {
        var g = new AiGuard();
        bool first = g.TryApproveVote("a", 3, out _);
        bool second = g.TryApproveVote("a", 3, out _);
        bool next = g.TryApproveVote("a", 4, out _);
        Check(first && !second && next, "投票纪元去重", $"{first}/{second}/{next}");
    }

    private static List<AiTimelineFrameMeta> RegularAndKill(int start, int end, int step, int killTime, int attackTime = 0)
    {
        var frames = new List<AiTimelineFrameMeta>();
        for (int t = start; t <= end; t += step)
        {
            if (t == killTime) continue;
            frames.Add(new AiTimelineFrameMeta { Time = t, IsKill = false });
        }
        if (killTime > 0)
            frames.Add(new AiTimelineFrameMeta { Time = killTime, IsKill = true, AttackTime = attackTime });
        return frames;
    }

    private static void TimelineUnreportedKillHidden()
    {
        // offset=0，10..70 每 10 秒规则帧 + 37 秒击杀帧（未报告、Obscure=true）。
        // TimelineMirror 在 30/40 中按 Pick(37,1)=0 选 30 作为丢失帧；隐藏帧不可出现、丢失帧不可拍。
        var frames = RegularAndKill(10, 70, 10, 37);
        var corpses = new[] { new AiTimelineCorpseMeta { DeadTime = 37, VictimId = 1, IsReport = false } };
        var rules = AiTimelineRules.Compute(0, true, frames, corpses);
        bool killHidden = rules.IsHiddenSlot(37) && !rules.ContainsSlot(37);
        bool lostIs30 = rules.IsLostSlot(30) && rules.ContainsSlot(30) && !rules.IsLostSlot(40);
        bool othersShootable = rules.IsShootable(10) && rules.IsShootable(40) && rules.IsShootable(50) && rules.IsShootable(70);
        bool hiddenNotShootable = !rules.IsShootable(37) && !rules.IsShootable(30);
        bool killSlotsOnlyLost = rules.KillSlots.Count == 1 && rules.KillSlots[0] == 30;
        bool slotCount = rules.Slots.Count == 7; // 10,20,30(lost),40,50,60,70；37 不出现
        Check(killHidden && lostIs30 && othersShootable && hiddenNotShootable && killSlotsOnlyLost && slotCount,
            "时间线：未报告击杀隐藏 37 帧并映射 30 丢失槽", $"slots=[{string.Join(",", rules.Slots)}] kill=[{string.Join(",", rules.KillSlots)}]");
    }

    private static void TimelineReportedKillNeighbors()
    {
        var frames = RegularAndKill(10, 70, 10, 37);
        var corpses = new[] { new AiTimelineCorpseMeta { DeadTime = 37, VictimId = 1, IsReport = true } };
        var rules = AiTimelineRules.Compute(0, true, frames, corpses);
        bool killVisible = rules.ContainsSlot(37) && !rules.IsLostSlot(37) && rules.IsShootable(37);
        bool neighborsRemoved = !rules.ContainsSlot(30) && !rules.ContainsSlot(40) && rules.IsRemovedSlot(30) && rules.IsRemovedSlot(40);
        bool otherRegular = rules.IsShootable(10) && rules.IsShootable(20) && rules.IsShootable(50) && rules.IsShootable(70);
        bool slotsExact = rules.Slots.Count == 6 && rules.KillSlots.Count == 1 && rules.KillSlots[0] == 37; // 10,20,37,50,60,70
        Check(killVisible && neighborsRemoved && otherRegular && slotsExact,
            "时间线：已报告击杀可见并移除相邻 30/40 规则帧", $"slots=[{string.Join(",", rules.Slots)}]");
    }

    private static void TimelineObscureOffKillNeighbors()
    {
        var frames = RegularAndKill(10, 50, 10, 37);
        var corpses = new[] { new AiTimelineCorpseMeta { DeadTime = 37, VictimId = 1, IsReport = false } };
        var rules = AiTimelineRules.Compute(0, false, frames, corpses);
        bool killVisible = rules.IsShootable(37);
        bool neighborsRemoved = !rules.ContainsSlot(30) && !rules.ContainsSlot(40);
        bool noLost = !rules.IsLostSlot(30) && !rules.IsLostSlot(40);
        bool slotsExact = rules.Slots.Count == 4; // 10,20,37,50；30/40 被移除
        Check(killVisible && neighborsRemoved && noLost && slotsExact,
            "时间线：Obscure=false 未报告击杀也可见并移除邻帧", $"slots=[{string.Join(",", rules.Slots)}]");
    }

    private static void TimelineKillOnGridIsLost()
    {
        // 击杀时间恰在 10 秒网格 50：隐藏窗只有 50，且 50 属于 regular，故作为丢失槽保留而不可拍。
        var frames = RegularAndKill(10, 70, 10, 50);
        var corpses = new[] { new AiTimelineCorpseMeta { DeadTime = 50, VictimId = 1, IsReport = false } };
        var rules = AiTimelineRules.Compute(0, true, frames, corpses);
        bool lostAtKill = rules.ContainsSlot(50) && rules.IsLostSlot(50) && rules.IsHiddenSlot(50);
        bool killNotShootable = !rules.IsShootable(50) && rules.IsKillSlot(50);
        bool killSlots = rules.KillSlots.Count == 1 && rules.KillSlots[0] == 50;
        bool otherShootable = rules.IsShootable(10) && rules.IsShootable(40) && rules.IsShootable(70);
        Check(lostAtKill && killNotShootable && killSlots && otherShootable,
            "时间线：网格上的未报告击杀帧转为丢失槽且不可拍", $"slots=[{string.Join(",", rules.Slots)}]");
    }

    private static void TimelineAttackTimeForcesFloor()
    {
        // 57 秒未报告击杀：默认候选 50/60，Pick(57,1)=1 → 隐藏 60；AttackTime<=50 时强制隐藏 50。
        var baseFrames = RegularAndKill(10, 70, 10, 57);
        var corpse = new[] { new AiTimelineCorpseMeta { DeadTime = 57, VictimId = 1, IsReport = false } };
        var defaultRules = AiTimelineRules.Compute(0, true, baseFrames, corpse);
        var attackedFrames = RegularAndKill(10, 70, 10, 57, attackTime: 45);
        var attackedRules = AiTimelineRules.Compute(0, true, attackedFrames, corpse);
        bool defaultCeil = defaultRules.IsLostSlot(60) && !defaultRules.IsLostSlot(50);
        bool attackFloor = attackedRules.IsLostSlot(50) && !attackedRules.IsLostSlot(60);
        bool bothNotShootable = !attackedRules.IsShootable(50) && !attackedRules.IsShootable(57);
        Check(defaultCeil && attackFloor && bothNotShootable,
            "时间线：AttackTime 参与精确隐藏窗选择", $"defLost60={defaultRules.IsLostSlot(60)} atkLost50={attackedRules.IsLostSlot(50)}");
    }

    private static void TimelineOffsetGridAndPick()
    {
        // offset=3：规则帧为 13,23,...,73；57 秒未报告击杀候选 53/63，Pick(57,2)=1 → 隐藏 63。
        var frames = RegularAndKill(13, 73, 10, 57);
        var corpses = new[] { new AiTimelineCorpseMeta { DeadTime = 57, VictimId = 2, IsReport = false } };
        var rules = AiTimelineRules.Compute(3, true, frames, corpses);
        bool hidden63 = rules.IsLostSlot(63) && rules.IsHiddenSlot(57) && !rules.ContainsSlot(57);
        bool regularOthers = rules.IsShootable(13) && rules.IsShootable(53) && rules.IsShootable(73);
        bool killSlots = rules.KillSlots.Count == 1 && rules.KillSlots[0] == 63;
        Check(hidden63 && regularOthers && killSlots,
            "时间线：Offset 对齐网格与 Pick 决定隐藏丢失槽", $"slots=[{string.Join(",", rules.Slots)}]");
    }

    // ---- 时间线差分：参照实现逐行照抄 0.2.4 TimelineMirror + TimelineManager.Rebuild 的隐藏/丢失/移除/槽位逻辑 ----

    private sealed class RefFrame
    {
        public int Time;
        public bool IsKill;
        public int AttackTime;
    }

    private sealed class RefCorpse
    {
        public int DeadTime;
        public int VictimId;
        public bool IsReport;
    }

    private sealed class RefTimeline
    {
        public readonly SortedDictionary<int, RefFrame> Frames = new SortedDictionary<int, RefFrame>();
        public int Offset = -1;
        public readonly HashSet<int> Hidden = new HashSet<int>();
        public readonly HashSet<int> Lost = new HashSet<int>();
        public readonly HashSet<int> Removed = new HashSet<int>();
        public readonly Dictionary<int, int> LostOfKill = new Dictionary<int, int>();
        public readonly List<int> Slots = new List<int>();
        public readonly List<int> KillSlots = new List<int>();

        public void Put(int offset, RefFrame frame)
        {
            Offset = offset;
            if (!Frames.TryGetValue(frame.Time, out var value) || !value.IsKill || frame.IsKill)
                Frames[frame.Time] = frame;
        }

        public void Rebuild(bool obscure, List<RefCorpse> corpses)
        {
            Hidden.Clear();
            Lost.Clear();
            LostOfKill.Clear();
            Removed.Clear();
            foreach (var corpse in corpses)
            {
                bool clear = corpse.IsReport || !obscure;
                if (!clear && TryGetHiddenWindow(corpse.DeadTime, corpse.VictimId, out int hidden))
                {
                    Hidden.Add(corpse.DeadTime);
                    Hidden.Add(hidden);
                    LostOfKill[corpse.DeadTime] = hidden;
                }
                else if (clear && TryGetKillNeighbors(corpse.DeadTime, out int prev, out int next))
                {
                    Removed.Add(prev);
                    Removed.Add(next);
                }
            }
            Slots.Clear();
            foreach (int key in Frames.Keys)
            {
                if (!Hidden.Contains(key))
                {
                    if (!Removed.Contains(key) || IsKillSlot(key)) Slots.Add(key);
                }
                else if (IsRegular(key))
                {
                    Slots.Add(key);
                    Lost.Add(key);
                }
            }
            KillSlots.Clear();
            foreach (var frame in Frames)
            {
                if (!frame.Value.IsKill) continue;
                if (!Hidden.Contains(frame.Key)) KillSlots.Add(frame.Key);
                else if (LostOfKill.TryGetValue(frame.Key, out int value) && Lost.Contains(value)) KillSlots.Add(value);
            }
        }

        private bool TryGetHiddenWindow(int deadTime, int victimId, out int hidden)
        {
            hidden = 0;
            if (Offset < 0 || !Frames.TryGetValue(deadTime, out var value) || !value.IsKill) return false;
            int num = 10;
            int first = FirstRegularTime();
            int last = LastRegularTime();
            int floor = deadTime - Mod(deadTime - Offset, num);
            int ceil = floor == deadTime ? deadTime : floor + num;
            var options = new List<int>(2);
            AddOption(options, floor, first, last);
            bool attackedBeforeFloor = value.AttackTime > 0 && value.AttackTime <= floor;
            if (ceil != floor && (!attackedBeforeFloor || options.Count == 0)) AddOption(options, ceil, first, last);
            if (options.Count == 0) return false;
            hidden = options[Pick(deadTime, victimId, 0, options.Count)];
            return true;
        }

        private bool TryGetKillNeighbors(int deadTime, out int prev, out int next)
        {
            prev = 0;
            next = 0;
            if (Offset < 0 || !Frames.TryGetValue(deadTime, out var value) || !value.IsKill) return false;
            prev = deadTime - Mod(deadTime - Offset, 10);
            next = prev + 10;
            return prev != deadTime;
        }

        private bool IsRegular(int time) => Offset >= 0 && Mod(time - Offset, 10) == 0;

        private bool IsKillSlot(int time) => Frames.TryGetValue(time, out var value) && value.IsKill;

        private int FirstRegularTime()
        {
            foreach (int key in Frames.Keys)
                if (Mod(key - Offset, 10) == 0) return key;
            return int.MinValue;
        }

        private int LastRegularTime()
        {
            int result = int.MinValue;
            foreach (int key in Frames.Keys)
                if (Mod(key - Offset, 10) == 0) result = key;
            return result;
        }

        private static void AddOption(List<int> options, int hidden, int first, int last)
        {
            if (hidden >= first && hidden <= last) options.Add(hidden);
        }

        private static int Pick(int deadTime, int victimId, int salt, int count)
        {
            int num = (deadTime * 73856093) ^ (victimId * 19349663) ^ (salt * 83492791);
            int num2 = (num ^ (num >>> 13)) * 1540483477;
            return (int)((uint)(num2 ^ (num2 >>> 15)) % (uint)count);
        }

        private static int Mod(int value, int n) => (value % n + n) % n;
    }

    private static void TimelineDifferentialAgainstDecompiled()
    {
        int[] offsets = { -1, 0, 3, 7 };
        int[] starts = { 0, 3, 10 };
        int[] killOffsets = { -11, -5, 0, 7, 10, 15, 27, 40 };
        int[] victims = { 1, 2, 5 };
        bool[] bools = { true, false };
        int cases = 0;
        string firstBad = null;
        foreach (int offset in offsets)
        foreach (int start in starts)
        foreach (int killOffset in killOffsets)
        foreach (int victim in victims)
        foreach (bool obscure in bools)
        foreach (bool report in bools)
        foreach (int attackDelta in new[] { 0, -3, 3 })
        {
            int kill = start + killOffset;
            var refT = new RefTimeline();
            for (int t = start; t <= start + 60; t += 10)
                refT.Put(offset, new RefFrame { Time = t });
            refT.Put(offset, new RefFrame { Time = kill, IsKill = true, AttackTime = Math.Max(0, kill + attackDelta) });
            var refCorpses = new List<RefCorpse> { new RefCorpse { DeadTime = kill, VictimId = victim, IsReport = report } };
            refT.Rebuild(obscure, refCorpses);

            var frames = new List<AiTimelineFrameMeta>();
            foreach (var f in refT.Frames.Values)
                frames.Add(new AiTimelineFrameMeta { Time = f.Time, IsKill = f.IsKill, AttackTime = f.AttackTime });
            var corpses = new List<AiTimelineCorpseMeta>();
            foreach (var c in refCorpses)
                corpses.Add(new AiTimelineCorpseMeta { DeadTime = c.DeadTime, VictimId = c.VictimId, IsReport = c.IsReport });
            var rules = AiTimelineRules.Compute(offset, obscure, frames, corpses);
            cases++;

            var times = new HashSet<int>(refT.Frames.Keys);
            foreach (int t in refT.Hidden) times.Add(t);
            foreach (int t in refT.Removed) times.Add(t);
            foreach (int t in refT.Slots) times.Add(t);
            foreach (int t in rules.Slots) times.Add(t);
            bool same = SameList(refT.Slots, rules.Slots) && SameList(refT.KillSlots, rules.KillSlots);
            foreach (int t in times)
            {
                same &= refT.Hidden.Contains(t) == rules.IsHiddenSlot(t);
                same &= refT.Lost.Contains(t) == rules.IsLostSlot(t);
                same &= refT.Removed.Contains(t) == rules.IsRemovedSlot(t);
                same &= refT.Slots.Contains(t) == rules.ContainsSlot(t);
            }
            if (!same && firstBad == null)
                firstBad = $"offset={offset} start={start} kill={kill} victim={victim} obscure={obscure} report={report} attack={Math.Max(0, kill + attackDelta)} refSlots=[{string.Join(",", refT.Slots)}] aiSlots=[{string.Join(",", rules.Slots)}] refKill=[{string.Join(",", refT.KillSlots)}] aiKill=[{string.Join(",", rules.KillSlots)}]";
        }
        Check(cases > 1000 && firstBad == null,
            "时间线差分：随机化矩阵与 0.2.4 反编译参照实现逐项一致", $"{cases} 例；首个差异 {firstBad}");
    }

    private static bool SameList(List<int> a, IReadOnlyList<int> b)
    {
        if (a.Count != b.Count) return false;
        for (int i = 0; i < a.Count; i++)
            if (a[i] != b[i]) return false;
        return true;
    }

    private static List<List<byte>> Map(int width, int height, byte fill = 1)
    {
        var map = new List<List<byte>>();
        for (int x = 0; x < width; x++)
        {
            var col = new List<byte>();
            for (int y = 0; y < height; y++) col.Add(fill);
            map.Add(col);
        }
        return map;
    }

    private static float Center(int cell) => (cell + 0.5f) * AiGrid.CellSize;

    private static void GridStraightLine()
    {
        var grid = AiGrid.FromMap(Map(6, 6), 0f, 0f);
        bool ok = grid.TryFindPath(Center(0), Center(0), Center(5), Center(0), out var path, out string err);
        Check(ok && path != null && path.Count == 1 && Near(path[^1].X, Center(5)),
            "空地直线路径被拉直到一个目标点", $"ok={ok} count={path?.Count} err={err}");
    }

    private static void GridAroundWall()
    {
        var map = Map(6, 5);
        for (int y = 0; y < 4; y++) map[2][y] = 0;
        var grid = AiGrid.FromMap(map, 0f, 0f);
        bool ok = grid.TryFindPath(Center(0), Center(0), Center(5), Center(0), out var path, out string err);
        Check(ok && path != null && path.Count >= 2 && Near(path[^1].X, Center(5)),
            "绕墙可达并回到目标", $"ok={ok} count={path?.Count} err={err}");
    }

    private static void GridUnreachable()
    {
        var map = Map(6, 5);
        for (int y = 0; y < 5; y++) map[3][y] = 0;
        var grid = AiGrid.FromMap(map, 0f, 0f);
        bool ok = grid.TryFindPath(Center(0), Center(0), Center(5), Center(0), out _, out string err);
        Check(!ok && !string.IsNullOrEmpty(err), "完全封死时返回不可达", $"ok={ok} err={err}");
    }

    private static void GridBlockedGoalSnaps()
    {
        var map = Map(5, 5);
        map[4][4] = 0;
        var grid = AiGrid.FromMap(map, 0f, 0f);
        bool ok = grid.TryFindPath(Center(0), Center(0), Center(4), Center(4), out var path, out string err);
        Check(ok && path != null && Near(path[^1].X, Center(3)) && Near(path[^1].Y, Center(4)),
            "目标格被占时吸附最近可走格", $"ok={ok} end={path?[^1].X},{path?[^1].Y} err={err}");
    }

    private static void GridOutOfBounds()
    {
        var grid = AiGrid.FromMap(Map(5, 5), 0f, 0f);
        bool ok = grid.TryFindPath(Center(0), Center(0), -500f, 0f, out _, out string err);
        Check(!ok && !string.IsNullOrEmpty(err), "越界目标被拒绝", err);
    }

    private static void GridSameCell()
    {
        var grid = AiGrid.FromMap(Map(5, 5), 0f, 0f);
        bool ok = grid.TryFindPath(Center(2), Center(2), Center(2) + 20f, Center(2) + 10f, out var path, out string err);
        Check(ok && path != null && path.Count == 1 && Near(path[0].X, Center(2) + 20f) && Near(path[0].Y, Center(2) + 10f),
            "同格内保留精确目标点", $"ok={ok} err={err}");
    }

    private static void GridValidateCustomPoint()
    {
        var map = Map(5, 5);
        map[4][4] = 0;
        var grid = AiGrid.FromMap(map, 0f, 0f);
        bool exact = grid.TryValidatePoint(Center(2), Center(2), 0f, out var p1, out string exactErr);
        Check(exact && Near(p1.X, Center(2)) && Near(p1.Y, Center(2)),
            "自定义点位于可通行格时保留原坐标", $"ok={exact} err={exactErr}");

        bool snapped = grid.TryValidatePoint(Center(4), Center(4), AiGrid.CellSize,
            out var p2, out string snapErr);
        Check(snapped && p2 != null && !Near(p2.X, Center(4)),
            "自定义点落在障碍时仅在容差内吸附", $"ok={snapped} pos={p2?.X},{p2?.Y} err={snapErr}");

        bool rejected = grid.TryValidatePoint(Center(4), Center(4), 0f, out _, out string rejectErr);
        Check(!rejected && !string.IsNullOrEmpty(rejectErr),
            "零容差障碍点直接拒绝", $"ok={rejected} err={rejectErr}");
    }

    private static void GridValidatePointReachability()
    {
        var map = Map(6, 5);
        for (int y = 0; y < 5; y++) map[3][y] = 0;
        var grid = AiGrid.FromMap(map, 0f, 0f);
        bool ok = grid.TryValidatePointFrom(Center(0), Center(0), Center(5), Center(0), 0f,
            out _, out string err);
        Check(!ok && !string.IsNullOrEmpty(err) && err.Contains("不可达"),
            "静态可通行但被墙隔开的自定义点拒绝", $"ok={ok} err={err}");
    }

    private static void GridRoomBoundaryRequiresDoorLink()
    {
        var map = Map(4, 3);
        for (int y = 0; y < 3; y++)
        {
            for (int x = 2; x < 4; x++) map[x][y] = 2;
        }
        var grid = AiGrid.FromMap(map, 0f, 0f);
        bool withoutDoor = grid.TryFindPath(Center(1), Center(1), Center(2), Center(1), out _, out _);
        Check(!withoutDoor, "相邻房间值不能直接穿墙连通", $"withoutDoor={withoutDoor}");
    }

    private static void FineGridAroundFurniture()
    {
        var coarse = AiGrid.FromMap(Map(5, 4), 0f, 0f);
        var fine = AiFineGrid.ForRoom(coarse, 1, 40f);
        // 在房间中间放一排竖向家具，粗网格完全看不到它。
        float midX = 2.5f * AiGrid.CellSize;
        fine.BlockRect(midX - 70f, 120f, midX + 70f, 700f);
        bool ok = fine.TryFindPath(300f, 400f, 800f, 400f, out var path);
        bool avoids = ok && path != null && path.Count > 0;
        if (avoids)
        {
            foreach (var p in path)
            {
                if (p.X >= midX - 70f && p.X <= midX + 70f && p.Y >= 120f && p.Y <= 700f)
                    avoids = false;
            }
        }
        Check(avoids, "细网格绕过粗网格看不到的家具碰撞体", $"ok={ok} count={path?.Count}");

        fine.BlockRect(0f, 120f, fine.MaxX, 700f);
        bool blocked = fine.TryFindPath(300f, 400f, 800f, 400f, out _);
        Check(!blocked, "细网格家具封死时明确不可达", $"blocked={blocked}");
    }

    private static void FineGridRespectsRoomBoundary()
    {
        var map = Map(4, 2);
        for (int y = 0; y < 2; y++)
        {
            map[0][y] = 1;
            map[1][y] = 1;
            map[2][y] = 2;
            map[3][y] = 2;
        }
        var coarse = AiGrid.FromMap(map, 0f, 0f);
        var fine = AiFineGrid.ForRoom(coarse, 1, 40f);
        bool ok = fine.TryFindPath(100f, 100f, Center(3), 100f, out _);
        Check(!ok, "细网格不会越过房间值边界", $"ok={ok}");
    }

    private static void FineGridDoorGapNotCellCenter()
    {
        var fine = AiFineGrid.ForBounds(0f, 0f, 5f * AiGrid.CellSize, 5f * AiGrid.CellSize, 32f);
        float wallY = 2f * AiGrid.CellSize;
        const float gapLeft = 360f;
        const float gapRight = 520f;
        fine.BlockRect(0f, wallY, gapLeft, wallY + 64f);
        fine.BlockRect(gapRight, wallY, 5f * AiGrid.CellSize, wallY + 64f);
        float startX = 2.5f * AiGrid.CellSize;
        float goalY = 1.5f * AiGrid.CellSize;
        float startY = 3.5f * AiGrid.CellSize;
        bool straightBlocked = fine.WorldToCell(startX, wallY + 32f, out int bx, out int by) &&
                               fine.IsBlocked(bx, by);
        bool ok = fine.TryFindPath(startX, startY, startX, goalY, 8, true, out var path, out string err);
        bool clear = ok && path != null && FinePathClear(fine, startX, startY, path);
        bool throughGap = clear && FinePathCrossesGap(startX, startY, path, wallY, gapLeft, gapRight);
        Check(straightBlocked && ok && clear && throughGap,
            "跨房门细网格绕过门扇并穿过真实门洞",
            $"blocked={straightBlocked} ok={ok} clear={clear} gap={throughGap} count={path?.Count} err={err}");
    }

    private static void FullMapFineGridRespectsMapBounds()
    {
        var map = Map(6, 5);
        map[3][2] = 0;
        var coarse = AiGrid.FromMap(map, 0f, 0f);
        var fine = AiFineGrid.ForCoarseMap(coarse, 32f);
        bool zeroCellBlocked = fine.WorldToCell(Center(3), Center(2), out int cx, out int cy) &&
                               fine.IsBlocked(cx, cy);
        bool ok = fine.TryFindPath(Center(1), Center(2), Center(5), Center(2), out var path, out string err);
        bool clear = ok && path != null && FinePathClear(fine, Center(1), Center(2), path);
        Check(zeroCellBlocked && ok && clear,
            "整图物理网格封住地图外区域并绕开障碍",
            $"zeroBlocked={zeroCellBlocked} ok={ok} clear={clear} err={err}");
    }

    private static void FullMapFineGridRoutesAcrossPhysicalGap()
    {
        var coarse = AiGrid.FromMap(Map(6, 5), 0f, 0f);
        var fine = AiFineGrid.ForCoarseMap(coarse, 32f);
        float wallX = 3f * AiGrid.CellSize;
        const float gapBottom = 420f;
        const float gapTop = 520f;
        fine.BlockRect(wallX, 0f, wallX + 64f, gapBottom);
        fine.BlockRect(wallX, gapTop, wallX + 64f, fine.MaxY);
        float startX = 1.5f * AiGrid.CellSize;
        float goalX = 4.5f * AiGrid.CellSize;
        float startY = 1.5f * AiGrid.CellSize;
        bool ok = fine.TryFindPath(startX, startY, goalX, startY, 3, true, out var path, out string err);
        bool clear = ok && path != null && FinePathClear(fine, startX, startY, path);
        bool throughGap = clear && FinePathCrossesVerticalGap(startX, startY, path, wallX, gapBottom, gapTop);
        Check(ok && clear && throughGap,
            "整图物理网格一次规划跨房间门洞路线",
            $"ok={ok} clear={clear} gap={throughGap} count={path?.Count} err={err}");
    }

    private static void FullMapSweptObstacleBlocksCornerClip()
    {
        var coarse = AiGrid.FromMap(Map(41, 47), 4f, 5f);
        var fine = AiFineGrid.ForCoarseMap(coarse, 16f);
        // SchoolMain/GymStorage/Vault4f: 170×250，中心(5034,7308)；角色盒 85×42，安全边 4，格子 16。
        const float halfSweptX = 42.5f + 8f + 2f;
        const float halfSweptY = 21f + 8f + 2f;
        fine.BlockRect(5034f - 85f - halfSweptX, 7308f - 125f - halfSweptY,
            5034f + 85f + halfSweptX, 7308f + 125f + halfSweptY);
        var start = new AiPoint(5520f, 7351f);
        var target = new AiPoint(5016f, 7484f);
        bool straightBlocked = !fine.SegmentClear(start, target);
        bool ok = fine.TryFindPath(start.X, start.Y, target.X, target.Y, 4, true, out var path, out string err);
        bool clear = ok && path != null && FinePathClear(fine, start.X, start.Y, path);
        Check(straightBlocked && ok && clear,
            "保守格覆盖阻止角色斜向擦过家具角点",
            $"straightBlocked={straightBlocked} ok={ok} clear={clear} count={path?.Count} err={err}");
    }

    private static void FineGridBetweenExplicitCells()
    {
        var coarse = AiGrid.FromMap(Map(8, 5), 0f, 0f);
        var fine = AiFineGrid.ForCoarseMap(coarse, 16f);
        float wallX = 4f * AiGrid.CellSize;
        fine.BlockRect(wallX, 0f, wallX + 48f, fine.MaxY);
        fine.WorldToCell(2.5f * AiGrid.CellSize, 2.5f * AiGrid.CellSize, out int sx, out int sy);
        fine.WorldToCell(6.5f * AiGrid.CellSize, 2.5f * AiGrid.CellSize, out int gx, out int gy);
        bool blocked = !fine.TryFindCells(sx, sy, gx, gy, out _, out string blockedErr);
        var open = AiFineGrid.ForCoarseMap(coarse, 16f);
        bool ok = open.TryFindCells(sx, sy, gx, gy, out var cells, out string err);
        Check(blocked && ok && cells != null && cells.Count > 0,
            "显式起终点格寻路可复用连续净空搜索",
            $"blocked={blocked} ok={ok} count={cells?.Count} blockedErr={blockedErr} err={err}");
    }

    private static bool FinePathClear(AiFineGrid grid, float startX, float startY, List<AiPoint> path)
    {
        AiPoint previous = new AiPoint(startX, startY);
        for (int i = 0; i < path.Count; i++)
        {
            AiPoint next = path[i];
            float dx = next.X - previous.X;
            float dy = next.Y - previous.Y;
            float distance = (float)Math.Sqrt(dx * dx + dy * dy);
            int steps = Math.Max(1, (int)Math.Ceiling(distance / 8f));
            for (int step = 0; step <= steps; step++)
            {
                float t = step / (float)steps;
                if (!grid.WorldToCell(previous.X + dx * t, previous.Y + dy * t, out int cx, out int cy) ||
                    grid.IsBlocked(cx, cy))
                    return false;
            }
            previous = next;
        }
        return true;
    }

    private static bool FinePathCrossesGap(float startX, float startY, List<AiPoint> path,
        float wallY, float gapLeft, float gapRight)
    {
        AiPoint previous = new AiPoint(startX, startY);
        for (int i = 0; i < path.Count; i++)
        {
            AiPoint next = path[i];
            float dx = next.X - previous.X;
            float dy = next.Y - previous.Y;
            float distance = (float)Math.Sqrt(dx * dx + dy * dy);
            int steps = Math.Max(1, (int)Math.Ceiling(distance / 4f));
            for (int step = 0; step <= steps; step++)
            {
                float t = step / (float)steps;
                float x = previous.X + dx * t;
                float y = previous.Y + dy * t;
                if (y >= wallY && y <= wallY + 64f && x >= gapLeft && x <= gapRight) return true;
            }
            previous = next;
        }
        return false;
    }

    private static bool FinePathCrossesVerticalGap(float startX, float startY, List<AiPoint> path,
        float wallX, float gapBottom, float gapTop)
    {
        AiPoint previous = new AiPoint(startX, startY);
        for (int i = 0; i < path.Count; i++)
        {
            AiPoint next = path[i];
            float dx = next.X - previous.X;
            float dy = next.Y - previous.Y;
            float distance = (float)Math.Sqrt(dx * dx + dy * dy);
            int steps = Math.Max(1, (int)Math.Ceiling(distance / 4f));
            for (int step = 0; step <= steps; step++)
            {
                float t = step / (float)steps;
                float x = previous.X + dx * t;
                float y = previous.Y + dy * t;
                if (x >= wallX && x <= wallX + 64f && y >= gapBottom && y <= gapTop) return true;
            }
            previous = next;
        }
        return false;
    }

    private static bool Near(float a, float b) => Math.Abs(a - b) < 0.01f;
}
