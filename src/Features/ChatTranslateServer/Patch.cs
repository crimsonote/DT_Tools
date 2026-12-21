// 作用：在房主侧普通聊天广播前后挂载服务端翻译与投递；不声明配置，也不改写原文。
using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Threading;
using DT_Tools.Core;
using DT_Tools.Game.ChatTranslate;
using HarmonyLib;
using Protocol;

namespace DT_Tools.Features.ChatTranslateServer
{
    /// <summary>
    /// 服务端聊天翻译：在 <c>Server.Game.HostPacketHandler.RelayNormalChat</c> 上按 <c>ServerMode</c> 追加译文。
    /// </summary>
    /// <remarks>
    /// Append：Postfix 在原版广播之后补发译文，不吞包。
    /// Delayed：Prefix 先入队再吞掉原广播（入队失败则放行），由主线程看门狗按序号投递原文与译文。
    /// 翻译都在专用后台线程执行；回发经 <see cref="CoroutineHost.Post"/> 或看门狗回主线程。
    /// 目标方法是私有静态方法，签名依据 0.2.3 反编译源码 Server.Game/HostPacketHandler.cs:687-700。
    /// </remarks>
    [HarmonyPatch(
        typeof(Server.Game.HostPacketHandler),
        "RelayNormalChat",
        new[] { typeof(Server.Game.GameRoom), typeof(Server.Game.Player), typeof(string) })]
    internal static class ChatTranslateServerPatch
    {
        private const int QueueCapacity = 64;
        private const int LogIntervalSeconds = 30;
        private const string DefaultTagColor = "#80D8FF";

        private static readonly BlockingCollection<TranslationJob> Queue =
            new BlockingCollection<TranslationJob>(QueueCapacity);

        private static readonly object WorkerGate = new object();
        private static readonly object DropLogGate = new object();
        private static readonly object BreakerGate = new object();
        private static readonly object DelayedGate = new object();

        private static volatile Thread _worker;
        private static DateTime _lastDropLogAt = DateTime.MinValue;
        private static DateTime _lastGroupLogAt = DateTime.MinValue;

        private static int _consecutiveFailures;
        private static DateTime _cooldownUntil = DateTime.MinValue;

        // Delayed 状态只在主线程读写；worker 的结果写入都在 DelayedGate 内。
        private static readonly Dictionary<int, TranslationJob> Pending =
            new Dictionary<int, TranslationJob>();
        private static int _nextSeq;
        private static int _nextToDeliver;
        private static bool _watchdogRunning;

        private sealed class TranslationGroup
        {
            public string Target;
            public List<int> Recipients = new List<int>();
        }

        private sealed class TranslationJob
        {
            public bool Delayed;
            public int Seq = -1;
            public Server.Game.GameRoom Room;
            public int SenderId;
            public bool IsDead;
            public string Text;
            public string Source;
            public List<TranslationGroup> Groups;
            public DateTime DeadlineUtc;
            public bool Finished;
            public readonly Dictionary<string, string> Translations =
                new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        }

        private static bool BreakerOpen
        {
            get
            {
                lock (BreakerGate)
                    return DateTime.UtcNow < _cooldownUntil;
            }
        }

        /// <summary>
        /// 目标方法缺失时只跳过服务端补丁；否则一个补丁失败会让整个 ChatTranslateServer 功能不挂载。
        /// </summary>
        [HarmonyPrepare]
        private static bool Prepare()
        {
            bool found = AccessTools.Method(
                typeof(Server.Game.HostPacketHandler),
                "RelayNormalChat",
                new[] { typeof(Server.Game.GameRoom), typeof(Server.Game.Player), typeof(string) }) != null;
            if (!found)
                Log.Warn<ChatTranslateServerFeature>("未找到 HostPacketHandler.RelayNormalChat，服务端聊天翻译已跳过。");
            return found;
        }

        /// <summary>
        /// Delayed：先成功入队，再吞掉原广播；其余情况放行。
        /// </summary>
        /// <param name="__state">true 表示本补丁已接管，Postfix 不再补发。</param>
        [HarmonyPrefix]
        private static bool Prefix(
            Server.Game.GameRoom room,
            Server.Game.Player sender,
            string text,
            out bool __state)
        {
            if (!Engine.Enabled<ChatTranslateServerFeature>())
            {
                __state = false;
                return true;
            }

            __state = false;
            if (ChatTranslateServerFeature.ServerMode != ServerChatMode.Delayed)
                return true;

            try
            {
                if (BreakerOpen)
                    return true;
                if (!TryBuildJob(room, sender, text, out TranslationJob job))
                    return true;

                job.Delayed = true;
                job.DeadlineUtc = DateTime.UtcNow.AddMilliseconds(
                    Math.Max(500, ChatTranslateServerFeature.JobTimeoutMs));

                EnsureWatchdog();
                if (!Queue.TryAdd(job))
                {
                    // 队列按消息计数；满时该条不延迟，原广播立即发出。
                    LogThrottled(ref _lastDropLogAt, "服务端翻译队列已满，本条按原文立即发出。");
                    return true;
                }

                lock (DelayedGate)
                {
                    job.Seq = _nextSeq++;
                    Pending[job.Seq] = job;
                }

                __state = true;
                return false;
            }
            catch (Exception ex)
            {
                Log.Warn<ChatTranslateServerFeature>(ex, "Delayed 翻译入队失败，已放行原文");
                return true;
            }
        }

        /// <summary>
        /// Append：原版广播完成后，按收件人语言分组入队翻译。
        /// </summary>
        [HarmonyPostfix]
        private static void Postfix(
            Server.Game.GameRoom room,
            Server.Game.Player sender,
            string text,
            bool __state)
        {
            if (!Engine.Enabled<ChatTranslateServerFeature>()) return;
            if (__state) return;
            if (ChatTranslateServerFeature.ServerMode != ServerChatMode.Append) return;

            try
            {
                if (BreakerOpen)
                    return;
                if (!TryBuildJob(room, sender, text, out TranslationJob job))
                    return;
                Enqueue(job);
            }
            catch (Exception ex)
            {
                Log.Warn<ChatTranslateServerFeature>(ex, "服务端聊天翻译入队失败");
            }
        }

        /// <summary>
        /// 构造一条翻译任务：解析发送者与收件人语言，按目标语言分组并截到组数上限。
        /// </summary>
        /// <remarks>
        /// 语言解析：显式登记 → 房间语言 → 房主本机语言；都取不到返回 null，只发原文。
        /// 有意不读 <c>[Language] DefaultLanguage</c>：本任务的口径是「房间与房主都取不到就只发原文」。
        /// </remarks>
        private static bool TryBuildJob(
            Server.Game.GameRoom room,
            Server.Game.Player sender,
            string text,
            out TranslationJob job)
        {
            job = null;
            if (room == null || sender?.PublicInfo == null || string.IsNullOrWhiteSpace(text))
                return false;

            // 与原版 RelayNormalChat 的广播条件一致：只有这几个阶段真的广播了原消息（0.2.3 Server.Game/HostPacketHandler.cs:687-699）。
            if (room.State != EGameState.Lobby && room.State != EGameState.PickCharacter
                && room.State != EGameState.Trial && room.State != EGameState.TotalResult)
                return false;

            if (StartsWithCommand(text))
                return false;

            if (room.Players == null)
                return false;

            // 每条消息只取一次兜底语言：房间语言 → 房主本机语言；都取不到时为 null。
            string fallback = LanguageRegistry.RoomLanguage;
            if (string.IsNullOrEmpty(fallback))
                fallback = LanguageRegistry.HostLanguage;

            int senderId = sender.PublicInfo.PlayerId;
            string source = ResolveLanguage(senderId, fallback);
            if (string.IsNullOrEmpty(source))
                return false;

            List<TranslationGroup> groups = null;
            foreach (Server.Game.Player player in room.Players)
            {
                if (player?.Session == null || player.PublicInfo == null)
                    continue;

                int playerId = player.PublicInfo.PlayerId;
                string target = ResolveLanguage(playerId, fallback);
                if (string.IsNullOrEmpty(target)
                    || string.Equals(target, source, StringComparison.OrdinalIgnoreCase))
                    continue;

                TranslationGroup group = null;
                if (groups != null)
                {
                    foreach (TranslationGroup item in groups)
                    {
                        if (string.Equals(item.Target, target, StringComparison.OrdinalIgnoreCase))
                        {
                            group = item;
                            break;
                        }
                    }
                }
                if (group == null)
                {
                    group = new TranslationGroup { Target = target };
                    (groups ??= new List<TranslationGroup>()).Add(group);
                }
                group.Recipients.Add(playerId);
            }

            if (groups == null)
                return false;

            int maxGroups = Math.Max(1, ChatTranslateServerFeature.MaxGroupsPerMessage);
            if (groups.Count > maxGroups)
            {
                LogThrottled(ref _lastGroupLogAt, $"单条消息有 {groups.Count} 个语言组，超过上限 {maxGroups}：超出部分只收原文。");
                groups.RemoveRange(maxGroups, groups.Count - maxGroups);
            }

            job = new TranslationJob
            {
                Room = room,
                SenderId = senderId,
                IsDead = !sender.IsAlive,
                Text = text,
                Source = source,
                Groups = groups,
            };
            return true;
        }

        private static string ResolveLanguage(int playerId, string fallback)
        {
            string code = LanguageRegistry.Get(playerId);
            return string.IsNullOrEmpty(code) ? fallback : code;
        }

        private static bool StartsWithCommand(string text)
        {
            for (int i = 0; i < text.Length; i++)
            {
                if (char.IsWhiteSpace(text[i]))
                    continue;
                return text[i] == '/' || text[i] == '!';
            }
            return false;
        }

        private static TranslateSettings Settings(TranslationJob job)
        {
            var settings = new TranslateSettings
            {
                AppId = ChatTranslateServerFeature.BaiduAppId,
                SecretKey = ChatTranslateServerFeature.BaiduSecretKey,
                WebApiFallback = ChatTranslateServerFeature.WebApiFallback,
                TimeoutMs = ChatTranslateServerFeature.RequestTimeoutMs,
                CacheCapacity = ChatTranslateServerFeature.CacheCapacity,
                LogTag = "ChatTranslateServer",
            };
            if (job != null && job.Delayed)
                settings.DeadlineUtc = job.DeadlineUtc;
            return settings;
        }

        // 不能叫 Prefix：Harmony 会按约定把它当成补丁方法，而它返回 string。
        private static string TagPrefix()
            => $"<color={Translator.NormalizeColor(ChatTranslateServerFeature.TranslationTagColor, DefaultTagColor)}>[译]</color>";

        private static void Enqueue(TranslationJob job)
        {
            EnsureWorker();
            if (!Queue.TryAdd(job))
            {
                // 原版广播已经发出，丢掉译文就是回退原文；不做无界冲刷。
                LogThrottled(ref _lastDropLogAt, "服务端翻译队列已满，本条的译文已丢弃（原文照常）。");
            }
        }

        private static void EnsureWorker()
        {
            if (_worker != null)
                return;

            lock (WorkerGate)
            {
                if (_worker != null)
                    return;

                _worker = new Thread(WorkerLoop)
                {
                    IsBackground = true,
                    Name = "DT_ChatTranslateServer",
                };
                _worker.Start();
            }
        }

        private static void WorkerLoop()
        {
            foreach (TranslationJob job in Queue.GetConsumingEnumerable())
            {
                try
                {
                    Process(job);
                }
                catch (Exception ex)
                {
                    Log.Warn<ChatTranslateServerFeature>(ex, "服务端聊天翻译线程异常");
                    if (job.Delayed)
                    {
                        lock (DelayedGate)
                            job.Finished = true;
                    }
                }
            }
        }

        private static void Process(TranslationJob job)
        {
            if (BreakerOpen)
            {
                if (job.Delayed)
                {
                    lock (DelayedGate)
                        job.Finished = true;
                }
                return;
            }

            foreach (TranslationGroup group in job.Groups)
            {
                if (job.Delayed && DateTime.UtcNow >= job.DeadlineUtc)
                    break;
                if (BreakerOpen)
                    break;

                string translated = Translator.Translate(
                    job.Text,
                    job.Source,
                    group.Target,
                    ChatTranslateServerFeature.ServerMaxSegmentLength,
                    Settings(job));
                RecordTranslation(!string.IsNullOrEmpty(translated));
                if (string.IsNullOrEmpty(translated)
                    || string.Equals(translated, job.Text, StringComparison.Ordinal))
                    continue;

                if (!job.Delayed)
                {
                    TranslationJob captured = job;
                    int[] recipients = group.Recipients.ToArray();
                    string body = translated;
                    CoroutineHost.Post(() => DeliverTranslation(captured, recipients, body));
                }
                else
                {
                    lock (DelayedGate)
                        job.Translations[group.Target] = translated;
                }
            }

            if (job.Delayed)
            {
                lock (DelayedGate)
                    job.Finished = true;
            }
        }

        /// <summary>
        /// 回到主线程，把一种语言的译文发给对应收件人；收件人按 id 重新解析。
        /// </summary>
        private static void DeliverTranslation(TranslationJob job, int[] recipients, string translated)
        {
            try
            {
                if (!Engine.Enabled<ChatTranslateServerFeature>())
                    return;
                if (job.Room == null || Server.Game.GameRoom.Instance != job.Room || job.Room.Players == null)
                    return;

                string body = TagPrefix() + translated;
                var targets = new HashSet<int>(recipients);
                foreach (Server.Game.Player player in job.Room.Players)
                {
                    if (player?.Session == null || player.PublicInfo == null)
                        continue;
                    if (!targets.Contains(player.PublicInfo.PlayerId))
                        continue;

                    player.Session.Send(new S_CHAT_MESSAGE
                    {
                        Type = EChatType.NormalChat,
                        PlayerId = job.SenderId,
                        IsDead = job.IsDead,
                        Text = body,
                    });
                }
            }
            catch (Exception ex)
            {
                Log.Warn<ChatTranslateServerFeature>(ex, "服务端翻译回发失败");
            }
        }

        /// <summary>
        /// 按序号投递 Delayed 结果；原文复用 <see cref="Server.Game.GameRoom.Broadcast"/>，
        /// 不手写收件人规则。
        /// </summary>
        private static void DeliverDelayed(TranslationJob job)
        {
            try
            {
                if (!Engine.Enabled<ChatTranslateServerFeature>())
                    return;
                if (job.Room == null || Server.Game.GameRoom.Instance != job.Room)
                    return;

                // 包字段与原版一致（0.2.3 Server.Game/HostPacketHandler.cs:691-697）；
                // 收件人语义由 GameRoom.Broadcast → Replicator.All 给出（0.2.3 Server.Game/GameRoom.cs:2664-2667）。
                job.Room.Broadcast(new S_CHAT_MESSAGE
                {
                    Type = EChatType.NormalChat,
                    Text = job.Text,
                    PlayerId = job.SenderId,
                    IsDead = job.IsDead,
                });

                Dictionary<string, string> translations;
                lock (DelayedGate)
                    translations = new Dictionary<string, string>(job.Translations, StringComparer.OrdinalIgnoreCase);

                foreach (TranslationGroup group in job.Groups)
                {
                    if (translations.TryGetValue(group.Target, out string translated)
                        && !string.IsNullOrEmpty(translated))
                        DeliverTranslation(job, group.Recipients.ToArray(), translated);
                }
            }
            catch (Exception ex)
            {
                Log.Warn<ChatTranslateServerFeature>(ex, "Delayed 翻译投递失败");
            }
        }

        private static void EnsureWatchdog()
        {
            if (_watchdogRunning)
                return;

            _watchdogRunning = true;
            try
            {
                CoroutineHost.Start(WatchdogLoop());
            }
            catch
            {
                _watchdogRunning = false;
                throw;
            }
        }

        private static IEnumerator WatchdogLoop()
        {
            while (true)
            {
                yield return null;
                FlushDeliverable();
                lock (DelayedGate)
                {
                    if (Pending.Count == 0)
                    {
                        _watchdogRunning = false;
                        yield break;
                    }
                }
            }
        }

        /// <summary>
        /// 只从 <c>_nextToDeliver</c> 前进：队首完成或超时才投递，迟到结果因任务已移除而被丢弃。
        /// </summary>
        private static void FlushDeliverable()
        {
            while (true)
            {
                TranslationJob job;
                lock (DelayedGate)
                {
                    if (!Pending.TryGetValue(_nextToDeliver, out job))
                        return;

                    bool timedOut = !job.Finished && DateTime.UtcNow >= job.DeadlineUtc;
                    if (!job.Finished && !timedOut)
                        return;

                    Pending.Remove(_nextToDeliver);
                    _nextToDeliver++;
                }
                DeliverDelayed(job);
            }
        }

        private static void RecordTranslation(bool success)
        {
            bool opened = false;
            int cooldown = 0;
            lock (BreakerGate)
            {
                if (success)
                {
                    _consecutiveFailures = 0;
                }
                else
                {
                    _consecutiveFailures++;
                    if (_consecutiveFailures >= Math.Max(1, ChatTranslateServerFeature.FailThreshold))
                    {
                        _consecutiveFailures = 0;
                        cooldown = Math.Max(1, ChatTranslateServerFeature.CooldownSeconds);
                        _cooldownUntil = DateTime.UtcNow.AddSeconds(cooldown);
                        opened = true;
                    }
                }
            }
            if (opened)
                Log.Warn<ChatTranslateServerFeature>($"翻译连续失败，冷却 {cooldown} 秒：期间只发原文。");
        }

        private static void LogThrottled(ref DateTime lastAt, string message)
        {
            DateTime now = DateTime.UtcNow;
            lock (DropLogGate)
            {
                if ((now - lastAt).TotalSeconds < LogIntervalSeconds)
                    return;
                lastAt = now;
            }
            Log.Warn<ChatTranslateServerFeature>(message);
        }
    }
}
