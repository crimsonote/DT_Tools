// 作用：定义 AI 玩家中间层的协议 DTO 与事件名；不依赖 Unity，不包含游戏状态读取。
using System.Collections.Generic;
using Newtonsoft.Json.Linq;

namespace DT_Tools.Game.AiPlayers
{
    /// <summary>AI 玩家协议版本与字段常量。</summary>
    public static class AiProtocol
    {
        public const int Version = 2;

        public const string EvPhase = "phase";
        public const string EvTime = "time";
        public const string EvTrialState = "trialState";
        public const string EvPlayerJoined = "playerJoined";
        public const string EvPlayerLeft = "playerLeft";
        public const string EvRoster = "roster";
        public const string EvSpawn = "spawn";
        public const string EvDespawn = "despawn";
        public const string EvMove = "move";
        public const string EvPlayerModify = "playerModify";
        public const string EvSelfModify = "selfModify";
        public const string EvDead = "dead";
        public const string EvNotifyDead = "notifyDead";
        public const string EvNotifyBlack = "notifyBlack";
        public const string EvDeviceSpawn = "deviceSpawn";
        public const string EvDeviceModify = "deviceModify";
        public const string EvDeviceRemove = "deviceRemove";
        public const string EvClueAdd = "clueAdd";
        public const string EvClueRemove = "clueRemove";
        public const string EvMyClues = "myClues";
        public const string EvClearClues = "clearClues";
        public const string EvChat = "chat";
        public const string EvPhoto = "photo";
        public const string EvProposition = "proposition";
        public const string EvVote = "vote";
        public const string EvVoteResult = "voteResult";
        public const string EvTrialResult = "trialResult";
        public const string EvEmote = "emote";
        public const string EvCorpseMeta = "corpseMeta";
        public const string EvScanCorpse = "scanCorpse";
        public const string EvScanDevice = "scanDevice";
        public const string EvSabotage = "sabotage";
        public const string EvMission = "mission";
        public const string EvCooltime = "cooltime";
        public const string EvEraseState = "eraseState";
        public const string EvTimeline = "timeline";
        public const string EvTimelineErase = "timelineErase";
        public const string EvSystem = "system";
        public const string EvIntent = "intent";
        public const string EvArea = "area";
        public const string EvItem = "item";
        public const string EvClueSignal = "clueSignal";
        public const string EvPinMove = "pinMove";
        public const string EvTimelineReady = "timelineReady";
        public const string EvReplayFootstep = "replayFootstep";
        public const string EvLocalPhoto = "localPhoto";
        public const string EvLocalPhotoSubmitted = "localPhotoSubmitted";
        public const string EvPick = "pick";
    }

    /// <summary>一条按全局序号递增的观察事件。</summary>
    public sealed class AiEvent
    {
        public long Seq { get; set; }
        public string AiId { get; set; }
        public string T { get; set; }
        public object Data { get; set; }
    }

    /// <summary>外部下发的意图。Data 保持为 JObject，由执行器按白名单解释。</summary>
    public sealed class AiIntent
    {
        public string Id { get; set; }
        public string AiId { get; set; }
        public string T { get; set; }
        public JObject Data { get; set; }
    }

    /// <summary>二维坐标的协议值。</summary>
    public sealed class AiPoint
    {
        public float X { get; set; }
        public float Y { get; set; }

        public AiPoint() { }
        public AiPoint(float x, float y) { X = x; Y = y; }
    }

    /// <summary>AI 自己的公开与私有可见状态。</summary>
    public sealed class AiSelfInfo
    {
        public int PlayerId { get; set; }
        public string Name { get; set; }
        public string Color { get; set; } = "White";
        public int CharacterId { get; set; }
        public bool Alive { get; set; } = true;
        public bool Ready { get; set; }
        public bool Ghost { get; set; }
        public bool IsSpectator { get; set; }
        public bool CanUseItem { get; set; }
        public bool CanAttack { get; set; }
        public bool CanUseSkill { get; set; }
        public int SkillState { get; set; }
        public float Speed { get; set; } = 560f;
        public AiPoint Pos { get; set; }
        public int HandItemId { get; set; } = -1;
        public string State { get; set; } = "Idle";
        public int RemainKill { get; set; }
        public int EraseStack { get; set; }
        public int EraseSlotLimit { get; set; }
        public int EraseCooltime { get; set; }
        public bool CanDestroyEvidence { get; set; } = true;
        public int DestroyEvidenceCooltime { get; set; }
        public int WeaponCooltime { get; set; }
        public int SkillCooltime { get; set; }
        public string Team { get; set; } = "white";
    }

    /// <summary>AI 可见的其他玩家公开状态。</summary>
    public sealed class AiPlayerInfo
    {
        public int PlayerId { get; set; }
        public string Name { get; set; }
        public int CharacterId { get; set; }
        public bool Alive { get; set; } = true;
        public bool Ghost { get; set; }
        public bool IsSpectator { get; set; }
        public bool IsDummy { get; set; }
        public bool Visible { get; set; }
        public AiPoint Pos { get; set; }
        public string State { get; set; } = "Idle";
        public int HandItemId { get; set; } = -1;
        public bool LookLeft { get; set; }
    }

    /// <summary>设备/场景物件的公开信息与当前线索。</summary>
    public sealed class AiDeviceInfo
    {
        public int DeviceId { get; set; }
        public int DeviceType { get; set; }
        public int SubType { get; set; }
        public string Type { get; set; }
        public string Kind { get; set; }
        public AiPoint Pos { get; set; }
        public List<AiPoint> ApproachPoints { get; set; } = new List<AiPoint>();
        public int RoomId { get; set; }
        public int MissionType { get; set; }
        public int Bubble { get; set; }
        public List<int> StateList { get; set; } = new List<int>();
        public bool IsInfected { get; set; }
        public bool Broken { get; set; }
        public bool Working { get; set; }
        public bool Claimed { get; set; }
        public int? Owner { get; set; }
        public string State { get; set; }
    }

    /// <summary>一条线索（0.2.4 的 PropositionInfo：谁/何时/哪台设备/哪个房间）。</summary>
    public sealed class AiClueInfo
    {
        public int DeviceId { get; set; }
        public string DeviceType { get; set; }
        public int PlayerId { get; set; }
        public int Time { get; set; }
        public int RoomId { get; set; }
        public bool Destroyed { get; set; }
        public bool IsMine { get; set; }
        public string ClueId { get; set; }
        public string Kind { get; set; }
        public AiPoint Pos { get; set; }
        public int VictimId { get; set; }
        public bool Discovered { get; set; }
        public bool Reported { get; set; }
        public bool Destroyable { get; set; }
    }

    /// <summary>黑方队伍认知：只来自 AI 存活期间合法收到的 S_NOTIFY_BLACK。</summary>
    public sealed class AiTeamInfo
    {
        public bool IsBlackTeam { get; set; }
        public bool IsMastermind { get; set; }
        public int MastermindId { get; set; }
        public string Role { get; set; }
        public int? PartnerId { get; set; }
        public string PartnerRole { get; set; }
        public List<int> BlackIds { get; set; } = new List<int>();
        public List<int> Members { get; set; } = new List<int>();
        public List<int> NotifiedIds { get; set; } = new List<int>();
    }

    /// <summary>AI 在会议中的公开状态（不包含服务端真值）。</summary>
    public sealed class AiTrialInfo
    {
        public int Round { get; set; } = 1;
        public string State { get; set; }
        public bool CanVote { get; set; }
        public bool Voted { get; set; }
        public int VotedTargetId { get; set; }
    }

    /// <summary>尸体公开状态；死亡时刻只来自扫描窗口，绝不取 S_CORPSE_META 的真值。</summary>
    public sealed class AiCorpseInfo
    {
        public int CorpseId { get; set; }
        public int PlayerId { get; set; }
        public int VictimId { get; set; }
        public string Name { get; set; }
        public AiPoint Pos { get; set; }
        public int RoomId { get; set; }
        public bool Discovered { get; set; }
        public bool Reported { get; set; }
        public int? DeadTime { get; set; }
        public bool DeadTimeKnown { get; set; }
        public List<int> DeadTimeRange { get; set; }
    }

    /// <summary>时间线中匿名化的剪影帧计数（所有被跟踪的参与者共享）。</summary>
    public sealed class AiTimelineSummary
    {
        public int Time { get; set; }
        /// <summary>该槽位为丢失帧（录音损坏）：不可选作过去视抓拍，也不暴露被隐藏帧的内容。</summary>
        public bool Lost { get; set; }
        public bool IsKill { get; set; }
        public bool Dark { get; set; }
        public int FigureCount { get; set; }
        public int ErasedCount { get; set; }
    }

    /// <summary>侦探阶段回放的随身血脚印（位置与朝向角度）。</summary>
    public sealed class AiFootstepInfo
    {
        public AiPoint Pos { get; set; }
        public float Angle { get; set; }
    }

    /// <summary>一台 AI 的完整快照。</summary>
    public sealed class AiStateEntry
    {
        public string AiId { get; set; }
        public string Name { get; set; }
        public bool Paused { get; set; }
        public AiSelfInfo Self { get; set; }
        public AiTeamInfo Team { get; set; }
        public AiTrialInfo Trial { get; set; }
        public int RoomId { get; set; }
        public bool? IsLight { get; set; }
        public List<AiPlayerInfo> Players { get; set; } = new List<AiPlayerInfo>();
        public List<AiClueInfo> Clues { get; set; } = new List<AiClueInfo>();
        public List<AiDeviceInfo> Devices { get; set; } = new List<AiDeviceInfo>();
        public List<AiCorpseInfo> Corpses { get; set; } = new List<AiCorpseInfo>();
        public List<AiStatementInfo> Statements { get; set; } = new List<AiStatementInfo>();
        public List<AiPhotoInfo> Photos { get; set; } = new List<AiPhotoInfo>();
        /// <summary>本 AI 本轮在侦探阶段本地抓拍的照片与提交元数据（PhotoId 为负的 shotId）。</summary>
        public List<AiPhotoInfo> LocalPhotos { get; set; } = new List<AiPhotoInfo>();
        /// <summary>本 AI 尚未提交的本地抓拍照片；不含服务端 S_CHAT_PHOTO 广播来的照片。</summary>
        public List<AiPhotoInfo> OwnPhotos { get; set; } = new List<AiPhotoInfo>();
        public List<AiPropositionInfo> Propositions { get; set; } = new List<AiPropositionInfo>();
        public List<AiVoteInfo> Votes { get; set; } = new List<AiVoteInfo>();
        public List<AiFootstepInfo> Footsteps { get; set; } = new List<AiFootstepInfo>();
        public AiGatesInfo Gates { get; set; }
        public AiMissionInfo Mission { get; set; }
        /// <summary>平板开合状态；仅黑/黑幕、存活且在允许阶段打开时 SeeAll 为真。</summary>
        public AiTabletInfo Tablet { get; set; }
        /// <summary>是否获得全图玩家位置视野（与 Tablet.SeeAll 同值，便于直接读取）。</summary>
        public bool SeeAll { get; set; }
        /// <summary>该 AI 合法收到的 S_SABOTAGE_MISSION 活跃任务（按 DeviceId + MissionType 合并）。</summary>
        public List<AiSabotageInfo> Sabotage { get; set; } = new List<AiSabotageInfo>();
        /// <summary>选人阶段的该 AI 选择状态：0=未选，-2=已预留随机，正数=已选角色。</summary>
        public AiPickInfo Pick { get; set; } = new AiPickInfo();
        public int CurrentTime { get; set; }
    }

    /// <summary>状态接口的响应信封。</summary>
    public sealed class AiStateResponse
    {
        public bool Ok { get; set; } = true;
        public int Version { get; set; } = AiProtocol.Version;
        public long Seq { get; set; }
        public string Phase { get; set; } = "NoneState";
        public string PhaseRaw { get; set; } = "NoneState";
        public int CurrentTime { get; set; }
        public float PhaseTime { get; set; }
        public string TrialState { get; set; }
        public int Time { get; set; }
        public int Remain { get; set; }
        public int SurvivalTime { get; set; }
        public List<AiTimelineSummary> Timeline { get; set; } = new List<AiTimelineSummary>();
        public List<AiStateEntry> Ais { get; set; } = new List<AiStateEntry>();
        public List<AiEvent> Events { get; set; }
        public bool Gap { get; set; }
    }

    /// <summary>增量事件接口的响应信封。</summary>
    public sealed class AiEventsResponse
    {
        public bool Ok { get; set; } = true;
        public long Seq { get; set; }
        public List<AiEvent> Events { get; set; } = new List<AiEvent>();
        public bool Gap { get; set; }
    }

    /// <summary>一次批量意图受理的结果。</summary>
    public sealed class AiIntentAccept
    {
        public string Id { get; set; }
        public string T { get; set; }
        public bool Accepted { get; set; }
        public string Reason { get; set; }
    }

    /// <summary>一张 AI 收到的照片元数据；图像字节经独立接口读取。</summary>
    public sealed class AiPhotoInfo
    {
        public int PhotoId { get; set; }
        public int PlayerId { get; set; }
        public int OwnerId { get; set; }
        public int RecordTime { get; set; }
        public int RoomId { get; set; }
        public AiPoint Pos { get; set; }
        public int Bytes { get; set; }
        public bool Preload { get; set; }
        /// <summary>true 表示该条目来自本 AI 的本地抓拍（PhotoId 为负 shotId），不是服务端 S_CHAT_PHOTO。</summary>
        public bool Local { get; set; }
        /// <summary>本地抓拍是否已被服务端 S_CHAT_PHOTO 确认接收。</summary>
        public bool Submitted { get; set; }
        /// <summary>服务端确认接收后分配的正式 photoId；未确认为 0。</summary>
        public int SubmittedPhotoId { get; set; }
        public bool Forged { get; set; }
    }

    /// <summary>公开聊天发言（用于会议推理；黑方无线电不进入公共陈述）。</summary>
    public sealed class AiStatementInfo
    {
        public string Type { get; set; } = "statement";
        public int SpeakerId { get; set; }
        public string Name { get; set; }
        public string Text { get; set; }
        public int Time { get; set; }
        public string Channel { get; set; }
        public int DeviceId { get; set; }
    }

    public sealed class AiPropositionInfo
    {
        public string Type { get; set; } = "proposition";
        public int SubmittedBy { get; set; }
        public int PlayerId { get; set; }
        public int Time { get; set; }
        public int RoomId { get; set; }
        public bool Destroyed { get; set; }
        public bool Restore { get; set; }
    }

    public sealed class AiVoteInfo
    {
        public int PlayerId { get; set; }
        public int TargetId { get; set; }
    }

    /// <summary>该 AI 自己的客户端门禁与预算；均为该玩家可见/可用的数量，不包含他人状态。</summary>
    public sealed class AiGatesInfo
    {
        public bool CanScan { get; set; }
        public int ScanLimit { get; set; }
        public int ScanUsed { get; set; }
        public int ScanRemaining { get; set; }
        public List<int> ScannedDeviceIds { get; set; } = new List<int>();
        public int PhotoLimit { get; set; }
        /// <summary>本轮侦探阶段剩余本地胶片；进入 Detective 时重置为 PhotoLimit。</summary>
        public int PhotoFilm { get; set; }
        /// <summary>该 AI 当前是否可执行本地抓拍（存活、Detective、有胶片）。</summary>
        public bool CanCapturePhoto { get; set; }
        public int PhotosSubmitted { get; set; }
        public bool CanSubmitPhoto { get; set; }
        public bool IsAlive { get; set; }
    }

    /// <summary>任务面板的公开状态；解释由任务目录/中间层完成。</summary>
    public sealed class AiMissionInfo
    {
        public float GoalPoint { get; set; }
        public float CurrentPoint { get; set; }
        public List<int> ProgressMissionTypes { get; set; } = new List<int>();
        public List<int> WaitMissionTypes { get; set; } = new List<int>();
        public int ProgressPercent { get; set; }
        public int LastStartedType { get; set; }
        public int LastClearedType { get; set; }
        public int NextType { get; set; }
        public int AddTime { get; set; }
        public int CompleterId { get; set; }
    }

    /// <summary>AI 自己的平板状态。</summary>
    public sealed class AiTabletInfo
    {
        public bool Open { get; set; }
        /// <summary>当前阶段允许开合平板（Lobby/Survive/Detective）；Trial 与结算不允许。</summary>
        public bool Allowed { get; set; }
        /// <summary>黑/黑幕存活、阶段允许且平板打开时可看全员位置。</summary>
        public bool SeeAll { get; set; }
    }

    /// <summary>一条只来自该 AI 收到的 S_SABOTAGE_MISSION 的破坏任务状态。</summary>
    public sealed class AiSabotageInfo
    {
        public string MissionType { get; set; }
        public int MissionTypeId { get; set; }
        public int DeviceId { get; set; }
        public AiPoint Pos { get; set; }
        /// <summary>条目为活跃任务时恒为 true；IsAdd=false 的包移除对应条目。</summary>
        public bool IsAdd { get; set; }
    }

    /// <summary>选人阶段观察：初始空置、随机预留与最终选中角色。</summary>
    public sealed class AiPickInfo
    {
        /// <summary>0=未选；-2=随机已预留；正数=已选/强制分配的角色 id。</summary>
        public int ChoiceId { get; set; }
        public bool Picked { get; set; }
        public bool RandomReserved { get; set; }
    }

    /// <summary>时间线一帧的完整匿名剪影与设备状态。</summary>
    public sealed class AiTimelineFrame
    {
        public int Time { get; set; }
        public bool IsKill { get; set; }
        public bool Dark { get; set; }
        public List<AiTimelineFigure> Figures { get; set; } = new List<AiTimelineFigure>();
        public List<AiTimelineDeviceState> Devices { get; set; } = new List<AiTimelineDeviceState>();
        /// <summary>帧内掉落物（匿名化：仅类型/位置/StateList，不含 DeviceId 与归属）。</summary>
        public List<AiTimelineObject> Items { get; set; } = new List<AiTimelineObject>();
        /// <summary>帧内召唤物/灵魂体（匿名化：仅类型/位置/StateList，不含 Killer/BlackId）。</summary>
        public List<AiTimelineObject> Summons { get; set; } = new List<AiTimelineObject>();
        public List<int> ErasedFigures { get; set; } = new List<int>();
    }

    /// <summary>时间线中的匿名化临时物（ItemHolder/Summon/SoulBody 等）安全字段。</summary>
    public sealed class AiTimelineObject
    {
        public int DeviceType { get; set; }
        public string Type { get; set; }
        public AiPoint Pos { get; set; }
        public List<int> StateList { get; set; } = new List<int>();
    }

    /// <summary>时间线剪影。0.2.4 的服务端会打乱顺序，不能当作玩家身份表。</summary>
    public sealed class AiTimelineFigure
    {
        public string Type { get; set; }
        public AiPoint Pos { get; set; }
        public bool LookLeft { get; set; }
        public string State { get; set; }
        public int HandItemId { get; set; } = -1;
        public bool DownFront { get; set; }
        public bool Moving { get; set; }
    }

    /// <summary>时间线中的设备状态（设备 ID + StateList）。</summary>
    public sealed class AiTimelineDeviceState
    {
        public int DeviceId { get; set; }
        public List<int> StateList { get; set; } = new List<int>();
    }
}
