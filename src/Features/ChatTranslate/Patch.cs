// 作用：为游戏内聊天翻译挂载补丁拦截；不负责配置声明与状态存储。
using System;
using System.Collections.Concurrent;
using System.Threading;
using DT_Tools.Core;
using DT_Tools.Game.ChatTranslate;
using HarmonyLib;

namespace DT_Tools.Features.ChatTranslate
{
    internal static class Patches
    {
        private const int ReceiveQueueCapacity = 32;
        private const int DropLogIntervalSeconds = 30;
        private const string DefaultTagColor = "#80D8FF";

        private static readonly BlockingCollection<ReceiveJob> ReceiveQueue =
            new BlockingCollection<ReceiveJob>(ReceiveQueueCapacity);

        private static readonly object WorkerGate = new object();
        private static readonly object DropLogGate = new object();

        private static volatile Thread _worker;

        // 只在主线程读写：合成消息入队期间置位，挡住本补丁的 Postfix 重入。
        private static bool _synthetic;

        private static DateTime _lastDropLogAt = DateTime.MinValue;

        private sealed class ReceiveJob
        {
            public int PlayerId;
            public string Message;
            public bool IsDeadByHost;
        }

        [HarmonyPatch(typeof(VoiceManager), nameof(VoiceManager.EnqueueNormalChat))]
        internal static class ChatTranslateReceivePatch
        {
            private static void Postfix(int playerId, string message, bool isDeadByHost)
            {
                if (!Engine.Enabled<ChatTranslateFeature>())
                {
                    return;
                }

                try
                {
                    // 合成消息由 DisplayTranslation 入队，不能再进本 Postfix。
                    if (_synthetic || string.IsNullOrEmpty(message))
                    {
                        return;
                    }

                    // 模组协议串以零宽空格开头（SitSyncWire、EmoteActions 等），不是给人看的聊天。
                    if (message[0] == '\u200B')
                    {
                        return;
                    }

                    // 自己的消息由服务端回显，界面已显示原文，不再本地翻译。
                    if (Managers.Player != null && playerId == Managers.Player.MyPlayerID)
                    {
                        return;
                    }

                    if (IsChinese(message))
                    {
                        return;
                    }

                    EnqueueReceive(playerId, message, isDeadByHost);
                }
                catch (Exception ex)
                {
                    Log.Warn<ChatTranslateFeature>(ex, "接收翻译处理异常");
                }
            }
        }

        private static void EnqueueReceive(int playerId, string message, bool isDeadByHost)
        {
            EnsureWorker();
            if (ReceiveQueue.TryAdd(new ReceiveJob
                {
                    PlayerId = playerId,
                    Message = message,
                    IsDeadByHost = isDeadByHost,
                }))
            {
                return;
            }
            LogReceiveDrop();
        }

        private static void EnsureWorker()
        {
            if (_worker != null)
            {
                return;
            }

            lock (WorkerGate)
            {
                if (_worker != null)
                {
                    return;
                }

                _worker = new Thread(ReceiveWorkerLoop)
                {
                    IsBackground = true,
                    Name = "DT_ChatTranslate",
                };
                _worker.Start();
            }
        }

        private static void ReceiveWorkerLoop()
        {
            foreach (ReceiveJob job in ReceiveQueue.GetConsumingEnumerable())
            {
                try
                {
                    string translated = TranslateTo(job.Message, ChatTranslateFeature.TargetLang);
                    if (string.IsNullOrEmpty(translated)
                        || string.Equals(translated, job.Message, StringComparison.Ordinal))
                    {
                        continue;
                    }

                    ReceiveJob captured = job;
                    CoroutineHost.Post(() => DisplayTranslation(captured.PlayerId, translated, captured.IsDeadByHost));
                }
                catch (Exception ex)
                {
                    Log.Warn<ChatTranslateFeature>(ex, "接收翻译线程异常");
                }
            }
        }

        /// <summary>
        /// 回到主线程，把译文作为第二条本地消息入队；期间用重入标记挡住本补丁。
        /// </summary>
        private static void DisplayTranslation(int playerId, string translated, bool isDeadByHost)
        {
            try
            {
                if (!Engine.Enabled<ChatTranslateFeature>())
                {
                    return;
                }

                _synthetic = true;
                try
                {
                    Managers.Voice?.EnqueueNormalChat(playerId, BuildTranslationMessage(translated), isDeadByHost);
                }
                finally
                {
                    _synthetic = false;
                }
            }
            catch (Exception ex)
            {
                Log.Warn<ChatTranslateFeature>(ex, "接收翻译显示失败");
            }
        }

        private static void LogReceiveDrop()
        {
            DateTime now = DateTime.UtcNow;
            lock (DropLogGate)
            {
                if ((now - _lastDropLogAt).TotalSeconds < DropLogIntervalSeconds)
                {
                    return;
                }
                _lastDropLogAt = now;
            }
            Log.Warn<ChatTranslateFeature>("接收翻译队列已满，丢弃一条译文。");
        }

        [HarmonyPatch(typeof(VoiceManager), nameof(VoiceManager.SendChatMessage))]
        internal static class ChatTranslateSendPatch
        {
            private static void Prefix(ref string message)
            {
                if (!Engine.Enabled<ChatTranslateFeature>())
                {
                    return;
                }

                try
                {
                    if (!ChatTranslateFeature.TranslateOutgoing)
                    {
                        return;
                    }

                    if (string.IsNullOrEmpty(message))
                    {
                        return;
                    }

                    if (message[0] == '\u200B')
                    {
                        return;
                    }

                    // / 与 ! 开头（允许前导空白）是命令，不翻译。
                    string trimmed = message.TrimStart();
                    if (trimmed.Length > 0 && (trimmed[0] == '/' || trimmed[0] == '!'))
                    {
                        return;
                    }

                    if (!IsChinese(message))
                    {
                        return;
                    }

                    string translated = TranslateTo(message, ChatTranslateFeature.OutgoingLang);
                    if (!string.IsNullOrEmpty(translated) && !string.Equals(translated, message, StringComparison.Ordinal))
                    {
                        Log.Info<ChatTranslateFeature>($"发送翻译：{message} → {translated}");
                        message = translated;
                    }
                }
                catch (Exception ex)
                {
                    Log.Warn<ChatTranslateFeature>(ex, "发送翻译处理异常");
                }
            }
        }

        private static string TranslateTo(string text, string targetLang)
        {
            var settings = new TranslateSettings
            {
                AppId = ChatTranslateFeature.BaiduAppId,
                SecretKey = ChatTranslateFeature.BaiduSecretKey,
                WebApiFallback = ChatTranslateFeature.WebApiFallback,
                TimeoutMs = ChatTranslateFeature.RequestTimeoutMs,
                CacheCapacity = ChatTranslateFeature.CacheCapacity,
                LogTag = "ChatTranslate",
            };

            bool hasKey = !string.IsNullOrEmpty(settings.AppId) && !string.IsNullOrEmpty(settings.SecretKey);
            string source = hasKey
                ? ChatTranslateFeature.SourceLang
                : (IsChinese(text) ? "zh" : DetectLang(text));

            return Translator.Translate(text, source, targetLang, 0, settings, allowAutoSource: hasKey);
        }

        private static string BuildTranslationMessage(string translated)
        {
            string color = Translator.NormalizeColor(ChatTranslateFeature.TranslationTagColor, DefaultTagColor);
            return $"<color={color}>[翻译版]</color>{translated}";
        }

        private static bool IsChinese(string s)
        {
            int han = 0;
            int total = 0;
            foreach (char c in s)
            {
                if (c >= '\u3040' && c <= '\u30ff')
                {
                    return false;
                }
                if (c >= '\uac00' && c <= '\ud7af')
                {
                    return false;
                }
                if (c < '\u0080')
                {
                    continue;
                }
                total++;
                if (c >= '\u4e00' && c <= '\u9fff')
                {
                    han++;
                }
            }
            return total > 0 && (double)han / total > 0.4;
        }

        private static string DetectLang(string s)
        {
            foreach (char c in s)
            {
                if (c >= '\u3040' && c <= '\u30ff')
                {
                    return "jp";
                }
                if (c >= '\uac00' && c <= '\ud7af')
                {
                    return "kor";
                }
                if (c >= '\u0400' && c <= '\u04ff')
                {
                    return "ru";
                }
                if (c >= '\u0600' && c <= '\u06ff')
                {
                    return "ara";
                }
                if (c >= '\u0e00' && c <= '\u0e7f')
                {
                    return "th";
                }
                if (c >= '\u0590' && c <= '\u05ff')
                {
                    return "he";
                }
                if (c >= '\u0370' && c <= '\u03ff')
                {
                    return "el";
                }
            }
            return "en";
        }
    }
}
