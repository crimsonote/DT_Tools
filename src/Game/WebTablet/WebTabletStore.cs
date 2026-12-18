// 作用：缓存并持久化平板快照；不读取游戏对象。
using System;
using System.Collections.Generic;

namespace DT_Tools.Game.WebTablet
{
    public static class WebTabletStore
    {
        /// <summary>聊天流保留的最大条数（0 = 不裁剪），由功能配置热更新。</summary>
        private static int _maxLines = 1000;
        /// <summary>线索表保留的最大条数。</summary>
        public const int MaxClues = 500;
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

        public static byte[] GetPhoto(int key)
        {
            lock (_sync)
            {
                return _photos.TryGetValue(key, out byte[] data) ? data : null;
            }
        }

        public static void SetState(string code, string label, string time)
        {
            lock (_sync)
            {
                if (code == _stateCode) return;
                _stateCode = code ?? "";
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

        public static void ClearChat()
        {
            lock (_sync)
            {
                ClearChatLocked();
                _epoch++;
            }
        }

        public static void ClearClues()
        {
            lock (_sync)
            {
                ClearCluesLocked();
            }
        }

        public static void Clear()
        {
            lock (_sync)
            {
                ClearChatLocked();
                ClearCluesLocked();
                _epoch++;
            }
        }

        public static void SetPhotoReadyTick(int readyTick)
        {
            lock (_sync)
            {
                _photoReadyTick = readyTick;
            }
        }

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
