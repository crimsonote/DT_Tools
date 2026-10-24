using System;
using System.Collections.Generic;

namespace DT_Tools.Game.WebTablet
{
    /// <summary>
    /// 平板电脑的内存存储：聊天流、线索表、照片缓存与当前阶段。
    /// </summary>
    /// <remarks>
    /// 写入发生在 Unity 主线程（Harmony 补丁），读取发生在 HTTP 线程，所有成员都经 _sync 加锁。
    /// 条目创建后不可变，快照只复制列表引用。本类不依赖 Unity，便于纯逻辑测试。
    /// 阶段切换只在 SetState 中去重：同一阶段重复上报不产生标记。
    /// </remarks>
    public static class WebTabletStore
    {
        /// <summary>聊天流保留的最大条数（0 = 不裁剪），由功能配置热更新。</summary>
        private static int _maxLines = 1000;
        /// <summary>线索表保留的最大条数。</summary>
        public const int MaxClues = 500;
        /// <summary>照片缓存的最大张数。每张不超过 WebTabletText.MaxPhotoBytes。</summary>
        public const int MaxPhotos = 30;
        private const int MaxDedupeKeys = 5000;

        private static readonly object _sync = new object();
        private static readonly List<WebTabletLine> _lines = new List<WebTabletLine>();
        private static readonly List<WebTabletClue> _clues = new List<WebTabletClue>();
        private static readonly HashSet<string> _keys = new HashSet<string>();
        private static readonly Dictionary<int, byte[]> _photos = new Dictionary<int, byte[]>();
        private static readonly Queue<int> _photoOrder = new Queue<int>();
        private static long _seq;
        private static int _photoSeq;
        private static int _epoch = 1;
        private static string _stateCode = "";
        private static string _stateLabel = "";
        private static int _photoReadyTick;
        private static int _round = 1;

        /// <summary>聊天流是否有未落盘的改动，由 WebTabletHistory 轮询消费。</summary>
        private static bool _dirty;

        /// <summary>当前局号（由阶段切换递增，持久化后恢复）。</summary>
        public static int Round => _round;

        /// <summary>下一个条目将使用的序号减一（持久化后恢复）。</summary>
        public static long MaxSeq => _seq;

        /// <summary>聊天流是否有未保存的改动。</summary>
        public static bool Dirty => _dirty;

        /// <summary>标记聊天流已落盘。</summary>
        public static void MarkClean() => _dirty = false;

        /// <summary>当前聊天流上限（0 = 不裁剪）。</summary>
        public static int MaxLines => _maxLines;

        /// <summary>
        /// 设置聊天流上限；0 表示不限制。只影响之后的入库，已存在的旧记录不会被主动删除。
        /// </summary>
        /// <param name="value">上限条数；负数按 0 处理。</param>
        public static void SetMaxLines(int value)
            => _maxLines = value < 0 ? 0 : value;

        /// <summary>
        /// 追加一条聊天条目。传入 dedupeKey 时，同一键只会入库一次（用于命题气泡可能被重复上报的情况）。
        /// 去重键带上局号：游戏内时间每局从零开始，不同局可能出现相同的键。
        /// </summary>
        /// <param name="line">要追加的条目；Seq 由本方法分配。</param>
        /// <param name="dedupeKey">去重键，可为 null 表示不去重。</param>
        public static void AddLine(WebTabletLine line, string dedupeKey = null)
        {
            lock (_sync)
            {
                if (dedupeKey != null && !TryAddKey($"line:{_round}:{dedupeKey}")) return;
                line.Round = _round;
                line.Seq = ++_seq;
                _lines.Add(line);
                _dirty = true;
                while (_maxLines > 0 && _lines.Count > _maxLines) _lines.RemoveAt(0);
            }
        }

        /// <summary>
        /// 追加一条线索，并记入当前局。同一局内同一 Key 只入库一次；不同局允许相同的 Key。
        /// </summary>
        /// <param name="clue">线索条目，Key 必须已填写；Round 由本方法写入。</param>
        /// <returns>true 表示新入库；false 表示本局内已存在被忽略。</returns>
        public static bool AddClue(WebTabletClue clue)
        {
            lock (_sync)
            {
                clue.Round = _round;
                if (!TryAddKey($"clue:{_round}:{clue.Key}")) return false;
                _clues.Add(clue);
                while (_clues.Count > MaxClues) _clues.RemoveAt(0);
                return true;
            }
        }

        /// <summary>
        /// 保存一张照片，返回其存储键。超过 MaxPhotos 时淘汰最早的一张。
        /// </summary>
        /// <param name="jpeg">JPEG 字节，调用方保证非空。</param>
        /// <returns>照片存储键，供 GetPhoto 与条目的 PhotoKey 使用。</returns>
        public static int AddPhoto(byte[] jpeg)
        {
            lock (_sync)
            {
                int key = ++_photoSeq;
                _photos[key] = jpeg;
                _photoOrder.Enqueue(key);
                while (_photoOrder.Count > MaxPhotos) _photos.Remove(_photoOrder.Dequeue());
                return key;
            }
        }

        /// <summary>
        /// 按存储键取照片字节。
        /// </summary>
        /// <param name="key">AddPhoto 返回的键。</param>
        /// <returns>照片字节；已被淘汰或不存在时返回 null。</returns>
        public static byte[] GetPhoto(int key)
        {
            lock (_sync)
            {
                return _photos.TryGetValue(key, out byte[] data) ? data : null;
            }
        }

        /// <summary>
        /// 记录阶段。同一 code 重复上报直接忽略；label 为空（如 NoneState）时只更新代码不产生标记。
        /// </summary>
        /// <param name="code">EGameState 枚举名。</param>
        /// <param name="label">阶段中文名，用于标记文本「进入「label」」。</param>
        /// <param name="time">标记的本机时间，HH:mm:ss。</param>
        public static void SetState(string code, string label, string time)
        {
            lock (_sync)
            {
                if (code == _stateCode) return;
                _stateCode = code ?? "";
                // 回到大厅即一局结束（与游戏 GameManagerEX.StartLobby 清空线索的时机一致）：之后的线索归入新的一局
                if (_stateCode == "Lobby") _round++;
                _stateLabel = label ?? "";
                if (_stateLabel.Length == 0) return;
                AddLine(new WebTabletLine
                {
                    Kind = WebTabletKind.State,
                    Time = time,
                    Text = $"进入「{_stateLabel}」",
                });
            }
        }

        /// <summary>
        /// 清空聊天流与照片，并递增 Epoch（前端据此丢弃本地聊天列表）。线索与阶段保留。
        /// </summary>
        public static void ClearChat()
        {
            lock (_sync)
            {
                ClearChatLocked();
                _epoch++;
            }
        }

        /// <summary>
        /// 清空线索表。聊天与阶段保留，Epoch 不变。
        /// </summary>
        public static void ClearClues()
        {
            lock (_sync)
            {
                ClearCluesLocked();
            }
        }

        /// <summary>
        /// 清空聊天、线索与照片，并递增 Epoch。阶段信息保留，避免清理后重复出现当前阶段标记。
        /// </summary>
        public static void Clear()
        {
            lock (_sync)
            {
                ClearChatLocked();
                ClearCluesLocked();
                _epoch++;
            }
        }

        /// <summary>
        /// 记录照片冷却的截止时刻（Environment.TickCount 基准）。由主线程在照片预算被消耗后写入。
        /// </summary>
        /// <param name="readyTick">冷却结束的 TickCount。</param>
        public static void SetPhotoReadyTick(int readyTick)
        {
            lock (_sync)
            {
                _photoReadyTick = readyTick;
            }
        }

        /// <summary>
        /// 距离下一次可发照片还需的毫秒数，0 表示可以发送。
        /// </summary>
        /// <returns>剩余冷却毫秒数，已结束时为 0。</returns>
        public static int PhotoCooldownMs()
        {
            lock (_sync)
            {
                int left = unchecked(_photoReadyTick - Environment.TickCount);
                return left > 0 ? left : 0;
            }
        }

        /// <summary>
        /// 用持久化的历史替换聊天流（启动时加载）。照片条目没有可恢复的字节，直接丢弃。
        /// </summary>
        /// <param name="lines">历史条目，可为 null。</param>
        /// <param name="seq">历史最大序号，恢复后新条目从这里继续递增。</param>
        /// <param name="round">历史局号。</param>
        public static void LoadHistory(List<WebTabletLine> lines, long seq, int round)
        {
            lock (_sync)
            {
                _lines.Clear();
                _keys.RemoveWhere(k => k.StartsWith("line:", StringComparison.Ordinal));
                if (lines != null)
                {
                    for (int i = 0; i < lines.Count; i++)
                    {
                        var line = lines[i];
                        if (line == null || line.Kind == WebTabletKind.Photo)
                            continue;   // 照片字节不落盘，无法恢复
                        _lines.Add(line);
                    }
                }

                while (_maxLines > 0 && _lines.Count > _maxLines) _lines.RemoveAt(0);

                long lastSeq = _lines.Count > 0 ? _lines[_lines.Count - 1].Seq : 0;
                _seq = Math.Max(seq, lastSeq);
                _round = Math.Max(1, round);
                _epoch++;
                _dirty = false;
            }
        }

        /// <summary>
        /// 取最后 <paramref name="tail"/> 条的快照（首次加载用：不必把全部历史推给前端）。
        /// </summary>
        /// <param name="tail">要取的条数；小于等于 0 时返回空列表。</param>
        /// <returns>快照对象，列表为副本，可在锁外使用。</returns>
        public static WebTabletSnapshot SnapshotTail(int tail)
        {
            lock (_sync)
            {
                var lines = new List<WebTabletLine>();
                int count = Math.Max(0, tail);
                int start = Math.Max(0, _lines.Count - count);
                for (int i = start; i < _lines.Count; i++)
                    lines.Add(_lines[i]);

                return new WebTabletSnapshot
                {
                    Epoch = _epoch,
                    Seq = _seq,
                    StateCode = _stateCode,
                    StateLabel = _stateLabel,
                    Lines = lines,
                    Clues = new List<WebTabletClue>(_clues),
                };
            }
        }

        /// <summary>
        /// 取序号小于 <paramref name="before"/> 的最后 <paramref name="limit"/> 条（界面往上翻用）。
        /// </summary>
        /// <param name="before">当前已加载的最早序号。</param>
        /// <param name="limit">最多返回条数。</param>
        /// <returns>按序号升序的条目副本；没有更早的条目时为空列表。</returns>
        public static List<WebTabletLine> SnapshotBefore(long before, int limit)
        {
            lock (_sync)
            {
                var result = new List<WebTabletLine>();
                if (limit <= 0)
                    return result;

                for (int i = _lines.Count - 1; i >= 0 && result.Count < limit; i--)
                {
                    if (_lines[i].Seq < before)
                        result.Add(_lines[i]);
                }

                result.Reverse();
                return result;
            }
        }

        /// <summary>
        /// 把更早的历史前插到显示区（界面往上翻）。不改变序号与局号。
        /// </summary>
        /// <param name="older">按序号升序的旧条目。</param>
        public static void PrependOlder(List<WebTabletLine> older)
        {
            lock (_sync)
            {
                if (older == null || older.Count == 0)
                    return;

                _lines.InsertRange(0, older);
                while (_maxLines > 0 && _lines.Count > _maxLines) _lines.RemoveAt(0);
                _dirty = true;
            }
        }

        /// <summary>
        /// 功能关闭时调用：清空全部内容，并忘记阶段，下次启用时由 WebTabletBridge.SyncState 重新同步。
        /// </summary>
        public static void Reset()
        {
            lock (_sync)
            {
                Clear();
                _stateCode = "";
                _stateLabel = "";
                _photoReadyTick = 0;
                _round = 1;
                _dirty = false;
            }
        }

        /// <summary>
        /// 取快照：版本号、当前阶段、序号大于 since 的聊天条目，以及全部线索。
        /// </summary>
        /// <param name="since">调用方已收到的最大序号；0 表示全量。</param>
        /// <returns>快照对象，列表为副本，可在锁外使用。</returns>
        public static WebTabletSnapshot Snapshot(long since)
        {
            lock (_sync)
            {
                var lines = new List<WebTabletLine>();
                for (int i = _lines.Count - 1; i >= 0 && _lines[i].Seq > since; i--)
                    lines.Add(_lines[i]);
                lines.Reverse();
                return new WebTabletSnapshot
                {
                    Epoch = _epoch,
                    Seq = _seq,
                    StateCode = _stateCode,
                    StateLabel = _stateLabel,
                    Lines = lines,
                    Clues = new List<WebTabletClue>(_clues),
                };
            }
        }

        private static void ClearChatLocked()
        {
            _lines.Clear();
            _photos.Clear();
            _photoOrder.Clear();
            _keys.RemoveWhere(k => k.StartsWith("line:", StringComparison.Ordinal));
            _dirty = true;
        }

        private static void ClearCluesLocked()
        {
            _clues.Clear();
            _keys.RemoveWhere(k => k.StartsWith("clue:", StringComparison.Ordinal));
        }

        private static bool TryAddKey(string key)
        {
            if (_keys.Count >= MaxDedupeKeys) _keys.Clear();
            return _keys.Add(key);
        }
    }
}
