// 作用：从游戏对象读取平板所需数据并组装快照；不负责界面渲染。
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Reflection;
using Data;
using Google.Protobuf;
using HarmonyLib;
using Protocol;

namespace DT_Tools.Game.WebTablet
{
    public static class WebTabletBridge
    {
        private const int BlackClueId = 66613;

        private const float PhotoRefillPerMs = 0.2f / 1000f;

        private static readonly MethodInfo ConsumePhotoBudgetMethod = AccessTools.Method(typeof(PhotoManager), "ConsumeBudget");

        public static void RecordNormalChat(int playerId, string message, bool isDeadByHost)
        {
            Player player = Managers.Player?.GetPlayerCache(playerId);
            bool dead = isDeadByHost || (Managers.Player != null && Managers.Player.KnownDeadIds.Contains(playerId));
            WebTabletStore.AddLine(new WebTabletLine
            {
                Kind = WebTabletKind.Chat,
                Time = NowStamp(),
                PlayerId = playerId,
                Name = NameOf(player),
                Avatar = WebTabletAvatar.OfPlayer(player),
                IsMine = IsMine(playerId),
                IsDead = dead,
                Text = message ?? "",
            });
        }

        /// <summary>
        /// 记录一条“玩家加入/离开房间”系统通知。
        /// </summary>
        /// <remarks>
        /// 只在大厅阶段记录：对局中的 S_SPAWN/S_DESPAWN 是角色生成/消失，不是进出房间。
        /// 离开必须在 Harmony Prefix 调用（原方法会先 Despawn，Postfix 时玩家缓存已被删掉）。
        /// </remarks>
        /// <param name="playerId">玩家编号。</param>
        /// <param name="joined">true 为加入，false 为离开。</param>
        public static void RecordJoinLeave(int playerId, bool joined)
        {
            if (Managers.Game == null || Managers.Game.State != EGameState.Lobby)
                return;
            if (Managers.Player != null && Managers.Player.MyPlayerID == playerId)
                return;

            Player player = Managers.Player?.GetPlayerCache(playerId);
            string name = NameOf(player);
            WebTabletStore.AddLine(new WebTabletLine
            {
                Kind = WebTabletKind.System,
                Time = NowStamp(),
                PlayerId = playerId,
                Name = name,
                Avatar = WebTabletAvatar.OfPlayer(player),
                IsMine = false,
                IsDead = false,
                Text = joined ? $"{name} 加入了房间" : $"{name} 离开了房间",
            }, $"JL:{(joined ? "J" : "L")}:{playerId}:{NowStamp()}");
        }

        /// <summary>
        /// 记录一条表情（S_USE_EMOTION，服务端广播回客户端后由补丁调用）。
        /// </summary>
        /// <param name="playerId">发送者编号。</param>
        /// <param name="emoticonId">表情编号，对应游戏内 Emotion_&lt;id&gt; 资源。</param>
        public static void RecordEmoticon(int playerId, int emoticonId)
        {
            Player player = Managers.Player?.GetPlayerCache(playerId);
            WebTabletStore.AddLine(new WebTabletLine
            {
                Kind = WebTabletKind.Emoticon,
                Time = NowStamp(),
                PlayerId = playerId,
                Name = NameOf(player),
                Avatar = WebTabletAvatar.OfPlayer(player),
                IsMine = IsMine(playerId),
                IsDead = Managers.Player != null && Managers.Player.KnownDeadIds.Contains(playerId),
                EmoticonId = emoticonId,
            });
        }

        /// <summary>
        /// 本机已装备的表情（槽位 1–8），供 WebUI 表情栏使用。
        /// </summary>
        /// <returns>按槽位升序的表情列表；库存未就绪时为空列表。</returns>
        public static List<WebTabletEmote> EquippedEmotes()
        {
            var list = new List<WebTabletEmote>();
            var inventory = Managers.Inventory;
            if (inventory == null)
                return list;

            IReadOnlyList<int> ids = inventory.EquippedEmoticonIds;
            for (int i = 0; i < ids.Count && i < 8; i++)
            {
                if (ids[i] > 0)
                    list.Add(new WebTabletEmote { Id = ids[i], Slot = i + 1 });
            }
            return list;
        }

        /// <summary>
        /// 发送一个表情（C_USE_EMOTION）。
        /// </summary>
        /// <remarks>
        /// 阶段与存活判定对齐 0.1.18c UI_EmotionSubItem.CanUseEmotion（大厅/生存/侦探，裁判仅讨论）。
        /// 服务端 Handle_C_USE_EMOTION 只校验 State != Possess，不校验拥有与装备。
        /// </remarks>
        /// <param name="emoticonId">表情编号。</param>
        /// <returns>null 表示已发出；否则为拒绝原因。</returns>
        public static string SendEmoticon(int emoticonId)
        {
            if (emoticonId <= 0)
                return "表情无效";
            if (Managers.Game == null || !Managers.Game.IsAlive)
                return "当前不能发送表情";
            if (Managers.Game.IsSpectator)
                return "观战中不能发送表情";
            if (Managers.Player?.MyPlayer != null && Managers.Player.MyPlayer.State == EPlayerState.Possess)
                return "当前不能发送表情";

            EGameState state = CurrentState();
            if (state != EGameState.Lobby && state != EGameState.Survive &&
                state != EGameState.Detective && state != EGameState.Trial)
                return "当前阶段不能发送表情";

            if (state == EGameState.Trial)
            {
                var trial = (Managers.UI?.SceneUI as UI_GameScene)?.TrialUI;
                if (trial == null || trial.State != ETrialState.Discuss)
                    return "只能在讨论阶段发送表情";
            }

            var sink = Managers.Network?.GameServer;
            if (sink == null)
                return "未连接到游戏服务器";

            sink.Send(new C_USE_EMOTION { EmoticonId = emoticonId });

            // 服务端非裁判阶段只发给 SharedPlayers（不含发送者），原版 UI 发送后会本地显示；
            // WebUI 发送必须补这一下，否则自己既看不到气泡，平板也记不到这条。
            if (state != EGameState.Trial && Managers.Player?.MyPlayer != null)
                Managers.Player.MyPlayer.UseEmotion(emoticonId);

            return null;
        }

        /// <summary>
        /// 记录一条命题气泡（UI_GameTablet.AddPropositionMessage）。同一命题只入库一次。
        /// </summary>
        /// <param name="playerId">提交命题的玩家编号。</param>
        /// <param name="name">游戏传入的显示名，为空时回退到玩家缓存。</param>
        /// <param name="sentence">游戏生成的命题句，含富文本标签。</param>
        /// <param name="info">命题对应的线索信息。</param>
        public static void RecordProposition(int playerId, string name, string sentence, PropositionInfo info)
        {
            Player player = Managers.Player?.GetPlayerCache(playerId);
            WebTabletStore.AddLine(new WebTabletLine
            {
                Kind = WebTabletKind.Proposition,
                Time = NowStamp(),
                PlayerId = playerId,
                Name = string.IsNullOrEmpty(name) ? NameOf(player) : name,
                Avatar = WebTabletAvatar.OfPlayer(player),
                IsMine = IsMine(playerId),
                IsDead = false,
                Text = WebTabletText.StripRichText(sentence),
            }, $"P:{playerId}:{info.PlayerId}:{info.RoomId}:{info.Time}");
        }

        public static void RecordProposition(int playerId, PropositionInfo info)
        {
            Player player = Managers.Player?.GetPlayerCache(playerId);
            RecordProposition(playerId, NameOf(player), PropositionSentence(playerId, info), info);
        }

        public static void RecordClue(int ownerId, PropositionInfo info, bool isProposition)
        {
            Player owner = Managers.Player?.GetPlayerCache(ownerId);
            string sentence = isProposition ? PropositionSentence(ownerId, info) : null;
            WebTabletStore.AddClue(new WebTabletClue
            {
                Key = $"{(isProposition ? "P" : "C")}:{ownerId}:{info.PlayerId}:{info.RoomId}:{info.Time}",
                IsProposition = isProposition,
                IsMine = IsMine(ownerId),
                OwnerId = ownerId,
                OwnerName = NameOf(owner),
                OwnerAvatar = WebTabletAvatar.OfPlayer(owner),
                Who = WhoText(info.PlayerId),
                WhoAvatar = WhoAvatar(info.PlayerId),
                Where = WhereText(info.RoomId),
                When = WhenText(info.Time),
                Sentence = sentence,
                Destroyed = info.Destroyed,
                Time = info.Time,
                TargetId = info.PlayerId,
                RoomId = info.RoomId,
            });
        }

        public static void RecordPhoto(PhotoManager.PhotoShot shot)
        {
            if (shot == null || shot.Jpeg == null || shot.Jpeg.Length == 0) return;
            Player player = Managers.Player?.GetPlayerCache(shot.PlayerId);
            int key = WebTabletStore.AddPhoto(shot.Jpeg);
            // 服务端会带 Data 广播一次、再空 Data 补发一次，用主机照片 ID 去重。
            string dedupe = shot.HostPhotoId != 0 ? $"F:{shot.PlayerId}:{shot.HostPhotoId}" : $"K:{shot.Key}";
            WebTabletStore.AddLine(new WebTabletLine
            {
                Kind = WebTabletKind.Photo,
                Time = NowStamp(),
                PlayerId = shot.PlayerId,
                Name = NameOf(player),
                Avatar = WebTabletAvatar.OfPlayer(player),
                IsMine = IsMine(shot.PlayerId),
                IsDead = shot.IsDead,
                PhotoKey = key,
            }, dedupe);
        }

        public static void RecordStateChange(EGameState state)
            => WebTabletStore.SetState(state.ToString(), StateLabel(state), NowStamp());

        public static void SyncState() => RecordStateChange(CurrentState());

        public static string SendChat(string text)
        {
            EGameState state = CurrentState();
            string block = WebTabletText.TypeBlockReason(state.ToString(), StateLabel(state));
            if (block != null) return block;
            if (Managers.Voice == null) return "语音系统尚未就绪";
            Managers.Voice.SendChatMessage(text);
            return null;
        }

        public static string SendPhoto(byte[] jpeg)
        {
            if (CurrentState() != EGameState.Trial) return "只有学级裁判阶段可以发送照片";
            if (Managers.Game != null && Managers.Game.IsSpectator) return "观战中不能发送照片";
            var trial = (Managers.UI?.SceneUI as UI_GameScene)?.TrialUI;
            if (trial == null || trial.State != ETrialState.Discuss) return "只能在讨论阶段发送照片";
            int cooldown = WebTabletStore.PhotoCooldownMs();
            if (cooldown > 0) return $"照片冷却中，{(cooldown + 999) / 1000} 秒后可再发";
            var sink = Managers.Network?.GameServer;
            if (sink == null) return "未连接到游戏服务器";
            sink.Send(new C_CHAT_PHOTO
            {
                SlotIndex = -1,
                Data = ByteString.CopyFrom(jpeg),
            });
            ConsumePhotoBudget();
            return null;
        }

        public static void RecordPhotoBudget(PhotoManager photo)
        {
            if (photo == null) return;
            var traverse = Traverse.Create(photo);
            float tokens = traverse.Field("_budgetTokens").GetValue<float>();
            int tickMs = traverse.Field("_budgetTickMs").GetValue<int>();
            float missing = Math.Max(0f, 1f - tokens);
            int waitMs = (int)Math.Ceiling(missing / PhotoRefillPerMs);
            WebTabletStore.SetPhotoReadyTick(unchecked(tickMs + waitMs));
        }

        private static void ConsumePhotoBudget()
        {
            if (ConsumePhotoBudgetMethod == null || Managers.Photo == null) return;
            ConsumePhotoBudgetMethod.Invoke(Managers.Photo, null);
        }

        public static string StateLabel(EGameState state)
        {
            switch (state)
            {
                case EGameState.Lobby: return "大厅";
                case EGameState.PickCharacter: return "选人";
                case EGameState.Survive: return "生存阶段";
                case EGameState.Detective: return "侦探阶段";
                case EGameState.Trial: return "学级裁判";
                case EGameState.TotalResult: return "结算";
                default: return "";
            }
        }

        private static EGameState CurrentState()
            => Managers.Game != null ? Managers.Game.State : EGameState.NoneState;

        private static bool IsMine(int playerId)
            => Managers.Player != null && playerId == Managers.Player.MyPlayerID;

        private static string NameOf(Player player)
            => player != null ? player.DisplayName : Managers.GetText("WhoSomeone");

        private static string NowStamp()
            => DateTime.Now.ToString("HH:mm:ss", CultureInfo.InvariantCulture);

        private static string WhoText(int playerId)
        {
            if (Define.IsRoleClueId(playerId)) return Managers.GetText("WhoMastermind");
            if (playerId == BlackClueId) return Managers.GetText("WhoBlack");
            Player player = Managers.Player?.GetPlayerCache(playerId);
            return player != null ? player.DisplayName : Managers.GetText("WhoSomeone");
        }

        private static string WhoAvatar(int playerId)
        {
            if (playerId == 0) return "Someone";
            if (Define.IsRoleClueId(playerId)) return "Mastermind";
            if (playerId == BlackClueId) return "Black";
            return WebTabletAvatar.OfPlayer(Managers.Player?.GetPlayerCache(playerId));
        }

        private static string WhereText(int roomId)
        {
            if (!Managers.Data.RoomDic.TryGetValue(roomId, out RoomData room)) return "";
            return Managers.GetText(Enum.GetName(typeof(ERoomType), room.Type));
        }

        public static string WhenText(int time)
        {
            int hour = time / 60;
            int minute = time % 60;
            string meridiem = hour < 12 ? "am" : "pm";
            if (hour > 12) hour -= 12;
            return $"{hour:00}:{minute:00} {meridiem}";
        }

        private static string PropositionSentence(int ownerId, PropositionInfo info)
        {
            try
            {
                var clue = new ClueManager.Clue { IsStatement = true, OwnerId = ownerId, Info = info };
                return WebTabletText.StripRichText(Util.FormatProposition(clue));
            }
            catch (Exception ex)
            {
                Log.Warn("WebTablet", ex, "命题句生成失败，改用空句");
                return "";
            }
        }
    }
}
