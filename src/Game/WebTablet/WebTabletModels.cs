// 作用：定义平板快照的数据模型；不包含读取与渲染逻辑。
using System.Collections.Generic;

namespace DT_Tools.Game.WebTablet
{
    public static class WebTabletKind
    {
        public const string Chat = "chat";
        public const string Proposition = "proposition";
        public const string Photo = "photo";
        public const string State = "state";
        /// <summary>系统通知（玩家加入/离开房间）。</summary>
        public const string System = "system";
        /// <summary>表情（玩家发送的表情包）。</summary>
        public const string Emoticon = "emoticon";
    }

    public sealed class WebTabletLine
    {
        public long Seq;
        public int Round;
        public string Kind;
        public string Time;
        public int PlayerId;
        public string Name;
        public string Avatar;
        public bool IsMine;
        public bool IsDead;
        public string Text;
        public int PhotoKey;
        /// <summary>表情条目的表情编号（Kind == Emoticon 时有效）。</summary>
        public int EmoticonId;
    }

    /// <summary>
    /// 一个可用表情：编号与游戏内槽位。
    /// </summary>
    public sealed class WebTabletEmote
    {
        /// <summary>表情编号，对应游戏 Emotion_&lt;id&gt; 资源。</summary>
        public int Id;
        /// <summary>装备槽位（1–8）。</summary>
        public int Slot;
    }

    public sealed class WebTabletClue
    {
        public string Key;
        public bool IsProposition;
        public bool IsMine;
        public int OwnerId;
        public string OwnerName;
        public string OwnerAvatar;
        public string Who;
        public string WhoAvatar;
        public string Where;
        public string When;
        public string Sentence;
        public bool Destroyed;
        public int Time;
        public int Round;
        public int TargetId;
        public int RoomId;
    }

    public sealed class WebTabletSnapshot
    {
        public int Epoch;
        public long Seq;
        public string StateCode;
        public string StateLabel;
        public List<WebTabletLine> Lines;
        public List<WebTabletClue> Clues;
    }
}
