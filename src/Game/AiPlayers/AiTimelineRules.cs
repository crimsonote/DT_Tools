// 作用：为单个 AI 按客户端 TimelineManager/TimelineMirror 规则计算合法时间线槽位、丢失帧与可拍帧；不读取 Unity 或服务端状态。
using System;
using System.Collections.Generic;
using System.Linq;

namespace DT_Tools.Game.AiPlayers
{
    /// <summary>时间线帧的规则输入；AttackTime 只来自该 AI 收到的 S_TIMELINE_FRAME，仅供内部隐藏窗计算。</summary>
    public sealed class AiTimelineFrameMeta
    {
        public int Time { get; set; }
        public bool IsKill { get; set; }
        public int AttackTime { get; set; }
    }

    /// <summary>该 AI 收到的 S_CORPSE_META 公开字段（DeadTime/IsReport）。</summary>
    public sealed class AiTimelineCorpseMeta
    {
        public int DeadTime { get; set; }
        public int VictimId { get; set; }
        public bool IsReport { get; set; }
    }

    /// <summary>
    /// 严格复刻 0.2.4 客户端 TimelineManager.Rebuild + Server.Game/TimelineMirror
    /// （TryGetHiddenWindow/TryGetKillNeighbors/Pick/10 秒对齐网格）的结果。
    /// </summary>
    public sealed class AiTimelineRules
    {
        public const int SlotStep = 10;

        private readonly Dictionary<int, AiTimelineFrameMeta> _frames;
        private readonly List<int> _keys;
        private readonly int _offset;
        private readonly List<int> _slots = new List<int>();
        private readonly List<int> _killSlots = new List<int>();
        private readonly HashSet<int> _slotSet = new HashSet<int>();
        private readonly HashSet<int> _lost = new HashSet<int>();
        private readonly HashSet<int> _hidden = new HashSet<int>();
        private readonly HashSet<int> _removed = new HashSet<int>();
        private readonly Dictionary<int, int> _lostOfKill = new Dictionary<int, int>();

        private AiTimelineRules(int offset, Dictionary<int, AiTimelineFrameMeta> frames)
        {
            _offset = offset;
            _frames = frames;
            _keys = frames.Keys.OrderBy(k => k).ToList();
        }

        public IReadOnlyList<int> Slots => _slots;
        public IReadOnlyList<int> KillSlots => _killSlots;
        public bool IsLostSlot(int time) => _lost.Contains(time);
        public bool IsHiddenSlot(int time) => _hidden.Contains(time);
        public bool IsRemovedSlot(int time) => _removed.Contains(time);
        public bool ContainsSlot(int time) => _slotSet.Contains(time);
        public bool IsKillSlot(int time) => _frames.TryGetValue(time, out var frame) && frame.IsKill;

        /// <summary>槽位存在、未被隐藏也未丢失，可作为过去视抓拍目标。</summary>
        public bool IsShootable(int time) => _slotSet.Contains(time) && !_lost.Contains(time);

        public static AiTimelineRules Compute(
            int offset,
            bool obscureUnfoundClue,
            IEnumerable<AiTimelineFrameMeta> frames,
            IEnumerable<AiTimelineCorpseMeta> corpses)
        {
            var frameMap = new Dictionary<int, AiTimelineFrameMeta>();
            if (frames != null)
            {
                foreach (var frame in frames)
                {
                    if (frame != null) frameMap[frame.Time] = frame;
                }
            }
            var rules = new AiTimelineRules(offset, frameMap);
            if (corpses != null)
            {
                foreach (var corpse in corpses)
                {
                    if (corpse == null) continue;
                    bool clear = corpse.IsReport || !obscureUnfoundClue;
                    if (!clear && rules.TryGetHiddenWindow(corpse.DeadTime, corpse.VictimId, out int hiddenSlot))
                    {
                        rules._hidden.Add(corpse.DeadTime);
                        rules._hidden.Add(hiddenSlot);
                        rules._lostOfKill[corpse.DeadTime] = hiddenSlot;
                    }
                    else if (clear && rules.TryGetKillNeighbors(corpse.DeadTime, out int prev, out int next))
                    {
                        rules._removed.Add(prev);
                        rules._removed.Add(next);
                    }
                }
            }
            foreach (int key in rules._keys)
            {
                if (!rules._hidden.Contains(key))
                {
                    if (!rules._removed.Contains(key) || rules.IsKillSlot(key))
                    {
                        rules._slots.Add(key);
                    }
                }
                else if (rules.IsRegular(key))
                {
                    rules._slots.Add(key);
                    rules._lost.Add(key);
                }
            }
            foreach (int key in rules._keys)
            {
                if (!rules.IsKillSlot(key)) continue;
                if (!rules._hidden.Contains(key))
                {
                    rules._killSlots.Add(key);
                }
                else if (rules._lostOfKill.TryGetValue(key, out int lostSlot) && rules._lost.Contains(lostSlot))
                {
                    rules._killSlots.Add(lostSlot);
                }
            }
            foreach (int slot in rules._slots) rules._slotSet.Add(slot);
            return rules;
        }

        private bool TryGetHiddenWindow(int deadTime, int victimId, out int hidden)
        {
            hidden = 0;
            if (_offset < 0 || !_frames.TryGetValue(deadTime, out var frame) || !frame.IsKill) return false;
            int num = SlotStep;
            int first = FirstRegularTime();
            int last = LastRegularTime();
            int floor = deadTime - Mod(deadTime - _offset, num);
            int ceil = floor == deadTime ? deadTime : floor + num;
            var options = new List<int>(2);
            AddOption(options, floor, first, last);
            bool attackedBeforeFloor = frame.AttackTime > 0 && frame.AttackTime <= floor;
            if (ceil != floor && (!attackedBeforeFloor || options.Count == 0))
            {
                AddOption(options, ceil, first, last);
            }
            if (options.Count == 0) return false;
            hidden = options[Pick(deadTime, victimId, 0, options.Count)];
            return true;
        }

        private bool TryGetKillNeighbors(int deadTime, out int prev, out int next)
        {
            prev = 0;
            next = 0;
            if (_offset < 0 || !_frames.TryGetValue(deadTime, out var frame) || !frame.IsKill) return false;
            prev = deadTime - Mod(deadTime - _offset, SlotStep);
            next = prev + SlotStep;
            return prev != deadTime;
        }

        private bool IsRegular(int time) => _offset >= 0 && Mod(time - _offset, SlotStep) == 0;

        private int FirstRegularTime()
        {
            foreach (int key in _keys)
            {
                if (Mod(key - _offset, SlotStep) == 0) return key;
            }
            return int.MinValue;
        }

        private int LastRegularTime()
        {
            int result = int.MinValue;
            foreach (int key in _keys)
            {
                if (Mod(key - _offset, SlotStep) == 0) result = key;
            }
            return result;
        }

        private static void AddOption(List<int> options, int hidden, int first, int last)
        {
            if (hidden >= first && hidden <= last) options.Add(hidden);
        }

        private static int Pick(int deadTime, int victimId, int salt, int count)
        {
            int num = unchecked((deadTime * 73856093) ^ (victimId * 19349663) ^ (salt * 83492791));
            int shifted = (int)((uint)num >> 13);
            int num2 = unchecked((num ^ shifted) * 1540483477);
            uint result = unchecked((uint)(num2 ^ (int)((uint)num2 >> 15)));
            return (int)(result % (uint)count);
        }

        private static int Mod(int value, int n) => (value % n + n) % n;
    }
}
