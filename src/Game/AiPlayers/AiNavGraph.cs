// 作用：把 0.2.4 的地图房间格与已知设备规则整理成中间层 nav.js 可消费的只读图数据；不发包、不移动、不改游戏状态。
// 依据：AiGrid.cs:8-29（224 像素格、MapArray[x][y]、0 不可通行）；Server.Game/AreaManager.cs:82-95（MapArray 非 0 即可通行）。
// 注意：契约里的 RoomId 在节点上填写 MapArray 的 byte 值（0.2.4 是 ERoomType，不是 Area.DataId；AreaManager.cs:79）。
using System;
using System.Collections.Generic;

namespace DT_Tools.Game.AiPlayers
{
    public static class AiNavKinds
    {
        public const string Walk = "walk";
        public const string Door = "door";
        public const string OperatingDoor = "operatingDoor";
        public const string Portal = "portal";
        public const string Cabinet = "cabinet";
        public const string LeverTeleport = "leverTeleport";
        public const string Warp = "warp";
    }

    public static class AiNavStates
    {
        public const string Available = "available";
        public const string Unavailable = "unavailable";
        public const string Unknown = "unknown";
    }

    /// <summary>纯 Build 的输入。Map 与 0.2.4 MapArray 同构；MoveSpeed 是当前 AI 的合法已知速度（AiProtocol.cs:103）。</summary>
    public sealed class AiNavSnapshot
    {
        public List<List<byte>> Map { get; set; }
        public float MapOffsetX { get; set; }
        public float MapOffsetY { get; set; }
        public float MoveSpeed { get; set; }
        public AiNavContext Context { get; set; }
        public List<AiNavDeviceSnapshot> Devices { get; set; } = new List<AiNavDeviceSnapshot>();
    }

    /// <summary>只放该 AI 已知或明确提供的上下文；null 条件不会被当成放行。</summary>
    public sealed class AiNavContext
    {
        public string Phase { get; set; }
        public bool? IsAlive { get; set; }
        public bool? AllClear { get; set; }
        public int? CharacterId { get; set; }
        public string PlayerState { get; set; }
        /// <summary>当前藏身的柜子设备 ID；未知时为 null。</summary>
        public int? SelfCabinetId { get; set; }
    }

    public sealed class AiNavPoint
    {
        public float X { get; set; }
        public float Y { get; set; }
    }

    public sealed class AiNavDeviceSnapshot
    {
        public int DeviceId { get; set; }
        /// <summary>EDeviceType 名，如 Door/Lever/Warp/Cabinet。</summary>
        public string DeviceType { get; set; }
        /// <summary>0.2.4 子类型名，如 NormalDoor/OperatingDoor/LeverOperating/LeverTeleport/WarpScience/CabinetA。</summary>
        public string SubTypeName { get; set; }
        public int SubType { get; set; }
        public float X { get; set; }
        public float Y { get; set; }
        public int RoomId { get; set; }
        public List<int> StateList { get; set; } = new List<int>();
        /// <summary>DeviceData.Positions；传送落点使用 Positions[0]。</summary>
        public List<AiNavPoint> Positions { get; set; } = new List<AiNavPoint>();
        /// <summary>DeviceData.Interacts 矩形中心换算出的世界坐标；每个点都能触发该设备的交互区域。</summary>
        public List<AiNavPoint> ApproachPoints { get; set; } = new List<AiNavPoint>();
        /// <summary>仅 WarpScience 有意义；未知时必须留 null。不能凭未公开信息补。</summary>
        public bool? HasCorpse { get; set; }
    }

    public sealed class AiNavGraphDto
    {
        public bool Ok { get; set; }
        public string Error { get; set; }
        public string Phase { get; set; }
        public float MoveSpeed { get; set; }
        public List<AiNavNode> Nodes { get; set; } = new List<AiNavNode>();
        /// <summary>仅放当前静态条件已确认可用的边；nav.js 直接消费此表即可。</summary>
        public List<AiNavEdge> Edges { get; set; } = new List<AiNavEdge>();
        /// <summary>已知不可用/条件缺失的候选边，带状态与原因；绝不可当可用边执行。</summary>
        public List<AiNavEdge> UnavailableEdges { get; set; } = new List<AiNavEdge>();
        public List<AiNavInteraction> Interactions { get; set; } = new List<AiNavInteraction>();
        public List<AiNavIssue> Issues { get; set; } = new List<AiNavIssue>();
        public List<string> Limitations { get; set; } = new List<string>();
    }

    public sealed class AiNavNode
    {
        public string Id { get; set; }
        public float X { get; set; }
        public float Y { get; set; }
        public int RoomId { get; set; }
        public string Kind { get; set; } = "cell";
        public int CellX { get; set; }
        public int CellY { get; set; }
        public string Source { get; set; }
    }

    public sealed class AiNavEdge
    {
        public string From { get; set; }
        public string To { get; set; }
        public string Kind { get; set; }
        /// <summary>在 From 端要操作/按 E 的设备 ID；如 operatingDoor 为 OperatingLever，leverTeleport 为源 Lever。</summary>
        public int? TargetId { get; set; }
        /// <summary>From 端设备的实际交互站位；缺失时外部规划只能退回节点中心。</summary>
        public float? FromX { get; set; }
        public float? FromY { get; set; }
        public float CostSeconds { get; set; }
        public float? OpenSeconds { get; set; }
        public float CooldownSeconds { get; set; }
        public bool Trace { get; set; }
        public List<string> Requires { get; set; } = new List<string>();
        public string State { get; set; }
        public List<string> Reasons { get; set; } = new List<string>();
        public string Source { get; set; }
        /// <summary>执行方式：press:E / move（已开普通门）/ useSkill:MindControl 等；缺失时不要猜。</summary>
        public string Action { get; set; }
        /// <summary>operatingDoor 对应的门设备 ID。</summary>
        public int? DoorId { get; set; }
        /// <summary>cabinet 杰西米传送的目标柜设备 ID（服务端 Move 到目标柜 Pos）。</summary>
        public int? DestinationDeviceId { get; set; }
    }

    public sealed class AiNavInteraction
    {
        public string Id { get; set; }
        public string NodeId { get; set; }
        public int TargetId { get; set; }
        public string DeviceType { get; set; }
        public string SubTypeName { get; set; }
        public float X { get; set; }
        public float Y { get; set; }
        public string State { get; set; }
        public List<AiNavActionOption> Options { get; set; } = new List<AiNavActionOption>();
        public string Source { get; set; }
    }

    public sealed class AiNavActionOption
    {
        public string Action { get; set; }
        public string Mode { get; set; }
        public string State { get; set; }
        public List<string> Requires { get; set; } = new List<string>();
        public List<string> Reasons { get; set; } = new List<string>();
        public bool Trace { get; set; }
        public float? OpenSeconds { get; set; }
        public string Source { get; set; }
    }

    public sealed class AiNavIssue
    {
        public string Code { get; set; }
        public string Message { get; set; }
        public int? DeviceId { get; set; }
    }

    public static class AiNavGraph
    {
        public const float CellSize = 224f;

        private sealed class BuildState
        {
            public AiNavSnapshot Snapshot;
            public AiNavGraphDto Graph;
            public int Width;
            public int Height;
            public readonly List<AiNavNode> Nodes = new List<AiNavNode>();
            public readonly Dictionary<string, AiNavNode> ById = new Dictionary<string, AiNavNode>();
            public readonly HashSet<int> InteractionAdded = new HashSet<int>();
        }

        private sealed class Gate
        {
            public readonly List<string> Requires = new List<string>();
            public readonly List<string> Failures = new List<string>();
            public readonly List<string> Unknowns = new List<string>();

            public void Runtime(string requirement)
            {
                if (!Requires.Contains(requirement)) Requires.Add(requirement);
            }

            public void Check(string requirement, bool? ok, string failMessage, string unknownMessage)
            {
                Runtime(requirement);
                if (ok == false) Failures.Add(failMessage);
                else if (!ok.HasValue) Unknowns.Add(unknownMessage);
            }

            public void Fail(string message) { Failures.Add(message); }
            public void Unknown(string message) { Unknowns.Add(message); }

            public string State
            {
                get
                {
                    if (Failures.Count > 0) return AiNavStates.Unavailable;
                    if (Unknowns.Count > 0) return AiNavStates.Unknown;
                    return AiNavStates.Available;
                }
            }
        }

        /// <summary>
        /// 纯函数：不访问 Unity/Managers，不发包。只输出当前快照静态可确认的边；条件缺失进 UnavailableEdges 且 State=unknown。
        /// </summary>
        public static AiNavGraphDto Build(AiNavSnapshot snapshot)
        {
            var graph = new AiNavGraphDto();
            if (snapshot == null)
            {
                graph.Error = "快照为空";
                return graph;
            }
            graph.Phase = snapshot.Context == null ? null : snapshot.Context.Phase;
            graph.MoveSpeed = snapshot.MoveSpeed;
            if (snapshot.Map == null || snapshot.Map.Count == 0 || snapshot.Map[0] == null)
            {
                graph.Error = "Map 为空";
                return graph;
            }
            if (float.IsNaN(snapshot.MoveSpeed) || float.IsInfinity(snapshot.MoveSpeed) || snapshot.MoveSpeed <= 0f)
            {
                graph.Error = "MoveSpeed 必须为正数（当前 AI 的合法已知速度）；缺失时不猜";
                return graph;
            }
            int height = snapshot.Map[0].Count;
            if (height == 0)
            {
                graph.Error = "Map 列长为 0";
                return graph;
            }
            for (int x = 0; x < snapshot.Map.Count; x++)
            {
                if (snapshot.Map[x] == null || snapshot.Map[x].Count != height)
                {
                    graph.Error = "Map 各列长度不一致（期望 " + height + "）";
                    return graph;
                }
            }

            var st = new BuildState { Snapshot = snapshot, Graph = graph, Width = snapshot.Map.Count, Height = height };
            BuildNodes(st);
            // 之前只把节点放在 BuildState，忘了回填 DTO，导致 /api/ai/nav 的 nodes 恒为空。
            graph.Nodes.AddRange(st.Nodes);
            BuildWalkEdges(st);
            var doors = new List<AiNavDeviceSnapshot>();
            var levers = new List<AiNavDeviceSnapshot>();
            var warps = new List<AiNavDeviceSnapshot>();
            var cabinets = new List<AiNavDeviceSnapshot>();
            var devices = snapshot.Devices ?? new List<AiNavDeviceSnapshot>();
            foreach (var d in devices)
            {
                if (d == null) continue;
                if (!IsFinite(d.X) || !IsFinite(d.Y))
                {
                    graph.Issues.Add(new AiNavIssue { Code = "device.position", DeviceId = d.DeviceId, Message = "设备坐标缺失/非有限数，跳过" });
                    continue;
                }
                string type = Norm(d.DeviceType);
                if (type == "door") doors.Add(d);
                else if (type == "lever") levers.Add(d);
                else if (type == "warp") warps.Add(d);
                else if (type == "cabinet") cabinets.Add(d);
            }

            HandleDoors(st, doors, levers);
            HandleLevers(st, levers, doors);
            HandleWarps(st, warps);
            HandleCabinets(st, cabinets);
            AddRemainingInteractions(st, devices);
            AddLimitations(graph);
            graph.Ok = true;
            return graph;
        }

        /// <summary>便利适配：从房主进程的 Server.Game.DeviceManager.Instance.Objects 取 0.2.4 设备快照；只读公开属性。</summary>
        public static List<AiNavDeviceSnapshot> DevicesFromServer()
        {
            var list = new List<AiNavDeviceSnapshot>();
            Server.Game.DeviceManager manager = Server.Game.DeviceManager.Instance;
            if (manager == null || manager.Objects == null) return list;
            foreach (Server.Game.Device device in manager.Objects)
            {
                if (device == null || device.DeviceInfo == null || device.DeviceInfo.Pos == null) continue;
                var d = new AiNavDeviceSnapshot
                {
                    DeviceId = device.DeviceInfo.DeviceId,
                    DeviceType = device.DeviceType.ToString(),
                    X = device.DeviceInfo.Pos.X,
                    Y = device.DeviceInfo.Pos.Y,
                    RoomId = device.RoomID
                };
                if (device.DeviceInfo.StateList != null) d.StateList.AddRange(device.DeviceInfo.StateList);
                if (device.DeviceData != null)
                {
                    d.SubType = device.DeviceData.SubType;
                    CopyPositions(d.Positions, device.DeviceData.Positions);
                }
                List<AiPoint> approaches = AiApproachGeometry.Build(device.DeviceInfo, device.DeviceData);
                for (int ai = 0; ai < approaches.Count; ai++)
                    d.ApproachPoints.Add(new AiNavPoint { X = approaches[ai].X, Y = approaches[ai].Y });
                Server.Game.Door door = device as Server.Game.Door;
                if (door != null && door.DoorData != null)
                {
                    d.SubTypeName = door.DoorData.Type.ToString();
                    CopyPositions(d.Positions, door.DoorData.Positions);
                }
                else
                {
                    Server.Game.Lever lever = device as Server.Game.Lever;
                    Server.Game.Warp warp = device as Server.Game.Warp;
                    Server.Game.Cabinet cabinet = device as Server.Game.Cabinet;
                    if (lever != null) d.SubTypeName = lever.LeverType.ToString();
                    else if (warp != null) d.SubTypeName = warp.WarpType.ToString();
                    else if (cabinet != null) d.SubTypeName = cabinet.CabinetType.ToString();
                }
                list.Add(d);
            }
            return list;
        }

        private static void CopyPositions(List<AiNavPoint> dst, System.Collections.Generic.IEnumerable<Protocol.PosInfo> src)
        {
            if (src == null) return;
            foreach (var p in src)
            {
                if (p == null) continue;
                dst.Add(new AiNavPoint { X = p.X, Y = p.Y });
            }
        }

        private static void BuildNodes(BuildState st)
        {
            for (int x = 0; x < st.Width; x++)
            {
                for (int y = 0; y < st.Height; y++)
                {
                    if (st.Snapshot.Map[x][y] == 0) continue;
                    AiNavPoint p = CellCenter(st, x, y);
                    var n = new AiNavNode
                    {
                        Id = CellId(x, y), X = p.X, Y = p.Y, RoomId = st.Snapshot.Map[x][y],
                        Kind = "cell", CellX = x, CellY = y,
                        Source = "AiGrid.cs:8-13,32-45,64-65; Server.Game/AreaManager.cs:82-95"
                    };
                    st.Nodes.Add(n);
                    st.ById[n.Id] = n;
                }
            }
        }

        private static void BuildWalkEdges(BuildState st)
        {
            foreach (AiNavNode n in st.Nodes.ToArray())
            {
                AddWalk(st, n, n.CellX + 1, n.CellY);
                AddWalk(st, n, n.CellX, n.CellY + 1);
            }
        }

        private static void AddWalk(BuildState st, AiNavNode from, int x, int y)
        {
            if (x < 0 || y < 0 || x >= st.Width || y >= st.Height) return;
            if (st.Snapshot.Map[x][y] == 0 || st.Snapshot.Map[x][y] != st.Snapshot.Map[from.CellX][from.CellY]) return;
            AiNavNode to;
            if (!st.ById.TryGetValue(CellId(x, y), out to)) return;
            var e = NewEdge(from.Id, to.Id, AiNavKinds.Walk, null, CellSize / st.Snapshot.MoveSpeed, false, null,
                "AiGrid.cs:8-13,15-45,49-65；同 MapArray 房间值相邻格才连 walk；跨房必须经 Door/Lever/Warp/Cabinet");
            e.Action = "move";
            AddEdge(st.Graph, e, new Gate());
            // 走路必须双向；之前只加了 +x/+y 单向边，nav.js 的真实路径搜索会“图连通却 no_path”。
            var back = NewEdge(to.Id, from.Id, AiNavKinds.Walk, null, CellSize / st.Snapshot.MoveSpeed, false, null,
                "AiGrid.cs:8-13,15-45,49-65；同 MapArray 房间值相邻格才连 walk；跨房必须经 Door/Lever/Warp/Cabinet");
            back.Action = "move";
            AddEdge(st.Graph, back, new Gate());
        }

        private static void HandleDoors(BuildState st, List<AiNavDeviceSnapshot> doors, List<AiNavDeviceSnapshot> levers)
        {
            foreach (var door in doors)
            {
                if (Norm(door.SubTypeName) == "normaldoor")
                {
                    AiNavNode a, b;
                    string why;
                    if (!TryDoorPair(st, door, out a, out b, out why))
                    {
                        st.Graph.Issues.Add(new AiNavIssue { Code = "door.geometry", DeviceId = door.DeviceId, Message = why });
                        continue;
                    }
                    AddDoorEdges(st, door, a, b);
                    AddDoorInteraction(st, door, a);
                }
                else if (Norm(door.SubTypeName) == "operatingdoor")
                {
                    AiNavNode a, b;
                    string why;
                    if (!TryDoorPair(st, door, out a, out b, out why))
                    {
                        st.Graph.Issues.Add(new AiNavIssue { Code = "operatingDoor.geometry", DeviceId = door.DeviceId, Message = why });
                        continue;
                    }
                    foreach (var lever in levers)
                    {
                        if (Norm(lever.SubTypeName) != "leveroperating") continue;
                        AiNavNode from = Nearest(st, lever.X, lever.Y);
                        if (from == null) continue;
                        AddOperatingEdge(st, lever, door, from, a);
                        AddOperatingEdge(st, lever, door, from, b);
                    }
                }
            }
        }

        private static void AddDoorEdges(BuildState st, AiNavDeviceSnapshot door, AiNavNode a, AiNavNode b)
        {
            int? state = StateAt(door, 0);
            AddDoorEdge(st, door, a, b, state);
            AddDoorEdge(st, door, b, a, state);
        }

        private static void AddDoorEdge(BuildState st, AiNavDeviceSnapshot door, AiNavNode from, AiNavNode to, int? state)
        {
            var gate = GateDoorNormal(st.Snapshot.Context, door, state);
            string action = state.HasValue && state.Value == 0 ? "move" : "press:E";
            var e = NewEdge(from.Id, to.Id, AiNavKinds.Door, door.DeviceId, 0f, false, null,
                "Door.cs:300-330; Server.Game/Door.cs:40-62,85-118; Server.Game/DeviceManager.cs:88-115");
            e.Action = action;
            e.CooldownSeconds = 1f;
            e.Requires.Add("!InteractLock");
            ApplyApproach(e, door, from);
            AddEdge(st.Graph, e, gate);
        }

        private static Gate GateDoorNormal(AiNavContext c, AiNavDeviceSnapshot door, int? state)
        {
            var g = new Gate();
            CheckAlive(g, c);
            CheckPhase(g, c, "Survive");
            g.Runtime("!InteractLock");
            g.Check("door.state!=2", state.HasValue ? (bool?)(state.Value != 2) : null,
                "Door.StateList[0]=2：门锁死，客户端只播 LockedDoorSfx，不发包",
                "缺少 Door.StateList[0]");
            return g;
        }

        private static void AddDoorInteraction(BuildState st, AiNavDeviceSnapshot door, AiNavNode node)
        {
            int? state = StateAt(door, 0);
            var opt = OptionFromGate(GateDoorNormal(st.Snapshot.Context, door, state),
                state.HasValue && state.Value == 0 ? "move" : "press:E", "normalDoor", false, null,
                "Door.cs:300-330; Server.Game/Door.cs:40-62");
            AddInteraction(st, door, node, opt);
        }

        private static void HandleLevers(BuildState st, List<AiNavDeviceSnapshot> levers, List<AiNavDeviceSnapshot> doors)
        {
            foreach (var lever in levers)
            {
                string sub = Norm(lever.SubTypeName);
                if (sub == "leveroperating")
                {
                    AiNavNode node = Nearest(st, lever.X, lever.Y);
                    if (node != null)
                    {
                        AddInteraction(st, lever, node, OptionFromGate(GateLeverOperating(st.Snapshot.Context, lever),
                            "press:E", "operatingLever", true, 5f, "Lever.cs:61-72; Server.Game/Lever.cs:60-82"));
                    }
                }
                else if (sub == "leverteleport" || sub == "leverteleportpark")
                {
                    AddLeverTeleportEdge(st, lever, levers);
                    AiNavNode node = Nearest(st, lever.X, lever.Y);
                    if (node != null)
                        AddInteraction(st, lever, node, OptionFromGate(GateLeverTeleport(st.Snapshot.Context),
                            "press:E", "teleportLever", true, null, "Lever.cs:63-72,95-113; Server.Game/Lever.cs:37-58,84-97"));
                }
            }
        }

        private static Gate GateLeverOperating(AiNavContext c, AiNavDeviceSnapshot lever)
        {
            var g = new Gate();
            CheckAlive(g, c);
            CheckPhase(g, c, "Survive");
            CheckNotAllClear(g, c);
            g.Runtime("!InteractLock");
            int? state = StateAt(lever, 0);
            g.Check("lever.state!=1", state.HasValue ? (bool?)(state.Value != 1) : null,
                "LeverOperating.StateList[0]=1：5 秒窗口尚未结束，原版直接返回",
                "缺少 OperatingLever.StateList[0]");
            return g;
        }

        private static void AddOperatingEdge(BuildState st, AiNavDeviceSnapshot lever, AiNavDeviceSnapshot door, AiNavNode from, AiNavNode target)
        {
            if (from.Id == target.Id) return;
            var gate = GateLeverOperating(st.Snapshot.Context, lever);
            g_addOperatingRuntime(gate);
            float travel = Distance(from, target) / st.Snapshot.MoveSpeed;
            if (travel > 5f)
                gate.Fail("按直线下界从拉杆到目标格已需 " + travel.ToString("0.00") + "s > 5s 开门窗，必无法在窗内抵达");
            var e = NewEdge(from.Id, target.Id, AiNavKinds.OperatingDoor, lever.DeviceId, travel, true, 5f,
                "Lever.cs:61-72; Server.Game/Lever.cs:60-82,84-97; Server.Game/Door.cs:67-104; Server.Game/DeviceManager.cs:834-840");
            e.Action = "press:E";
            e.DoorId = door.DeviceId;
            e.Requires.Add("within:5s");
            ApplyApproach(e, lever, from);
            AddEdge(st.Graph, e, gate);
        }

        private static void g_addOperatingRuntime(Gate g)
        {
            g.Runtime("!InteractLock");
            g.Runtime("lever:anyOperating");
        }

        private static void AddLeverTeleportEdge(BuildState st, AiNavDeviceSnapshot source, List<AiNavDeviceSnapshot> levers)
        {
            AiNavDeviceSnapshot pair = null;
            foreach (var other in levers)
            {
                if (ReferenceEquals(other, source) || other.DeviceId == source.DeviceId) continue;
                if (!string.Equals(other.SubTypeName ?? "", source.SubTypeName ?? "", StringComparison.Ordinal)) continue;
                pair = other;
                break;
            }
            var gate = GateLeverTeleport(st.Snapshot.Context);
            AiNavNode from = Nearest(st, source.X, source.Y);
            if (from == null)
            {
                st.Graph.Issues.Add(new AiNavIssue { Code = "leverTeleport.fromNode", DeviceId = source.DeviceId, Message = "找不到源拉杆附近可行走格" });
                return;
            }
            if (pair == null)
                gate.Fail("没有另一根相同 LeverType（LeverTeleport 与 LeverTeleportPark 不互配）的拉杆");
            AiNavNode to = null;
            if (pair != null)
            {
                if (pair.Positions == null || pair.Positions.Count == 0)
                    gate.Fail("目标拉杆缺少 DeviceData.Positions[0]（Server 直接取 [0]）");
                else
                    to = Nearest(st, pair.Positions[0].X, pair.Positions[0].Y);
                if (to == null) gate.Fail("目标拉杆 Positions[0] 附近没有可行走格");
            }
            if (to == null)
            {
                var blocked = NewEdge(from.Id, null, AiNavKinds.LeverTeleport, source.DeviceId, 0f, false, null,
                    "Lever.cs:63-72,95-113; Server.Game/Lever.cs:37-58,84-97");
                blocked.Action = "press:E";
                AddEdge(st.Graph, blocked, gate);
                return;
            }
            var e = NewEdge(from.Id, to.Id, AiNavKinds.LeverTeleport, source.DeviceId, 0f, false, null,
                "Lever.cs:63-72,95-113; Server.Game/Lever.cs:37-58,84-97");
            e.Action = "press:E";
            ApplyApproach(e, source, from);
            AddEdge(st.Graph, e, gate);
        }

        private static Gate GateLeverTeleport(AiNavContext c)
        {
            var g = new Gate();
            CheckAlive(g, c);
            g.Runtime("!InteractLock");
            bool? survive = PhaseIs(c, "Survive");
            bool? detective = PhaseIs(c, "Detective");
            if (!survive.HasValue)
            {
                g.Unknown("缺少 Context.Phase");
            }
            else if (survive.Value)
            {
                CheckNotAllClear(g, c);
            }
            else if (detective.HasValue && detective.Value)
            {
                g.Runtime("phase:Detective(仅 subtype 1/2)");
            }
            else
            {
                g.Fail("LeverTeleport 只在 Survive，或 Detective 且 subtype=1/2 时可用");
            }
            return g;
        }

        private static void HandleWarps(BuildState st, List<AiNavDeviceSnapshot> warps)
        {
            AiNavDeviceSnapshot science = null, magic = null;
            int scienceCount = 0, magicCount = 0;
            foreach (var w in warps)
            {
                if (Norm(w.SubTypeName) == "warpscience") { scienceCount++; if (science == null) science = w; }
                else if (Norm(w.SubTypeName) == "warpmagic") { magicCount++; if (magic == null) magic = w; }
            }
            foreach (var w in warps)
            {
                AiNavNode node = Nearest(st, w.X, w.Y);
                if (node == null) continue;
                string sub = Norm(w.SubTypeName);
                if (sub == "warpscience" || sub == "warpmagic")
                {
                    var baseGate = GateWarpBase(st.Snapshot.Context, w);
                    AddInteraction(st, w, node, OptionFromGate(baseGate, "press:E", "warp", true, null,
                        "Server.Game/Warp.cs:33-47,79-195; Warp.cs:33-57"));
                }
            }
            if (science != null && magic != null)
            {
                AddWarpScienceToMagic(st, science, magic, scienceCount > 1 || magicCount > 1);
                AddWarpMagicToScience(st, magic, science, scienceCount > 1 || magicCount > 1);
            }
            else if (warps.Count > 0)
            {
                st.Graph.Issues.Add(new AiNavIssue { Code = "warp.pair", Message = "WarpScience/WarpMagic 不齐，无法生成 warp 边" });
            }
        }

        private static Gate GateWarpBase(AiNavContext c, AiNavDeviceSnapshot warp)
        {
            var g = new Gate();
            CheckAlive(g, c);
            CheckPhase(g, c, "Survive");
            CheckNotAllClear(g, c);
            g.Runtime("!InteractLock");
            int? s0 = StateAt(warp, 0);
            g.Check("warp.StateList[0]!=0", s0.HasValue ? (bool?)(s0.Value != 0) : null,
                "Warp.StateList[0]==0：Server.Game.Warp.Interact 第 36 行直接不处理", "缺少 Warp.StateList[0]");
            return g;
        }

        private static void AddWarpScienceToMagic(BuildState st, AiNavDeviceSnapshot science, AiNavDeviceSnapshot magic, bool duplicate)
        {
            var gate = GateWarpBase(st.Snapshot.Context, science);
            if (duplicate) gate.Unknown("存在多台 WarpScience/WarpMagic，无法确认 MissionManager 绑定哪一对");
            int? s1 = StateAt(science, 1);
            gate.Check("science.StateList[1]==1", s1.HasValue ? (bool?)(s1.Value == 1) : null,
                "WarpScience.StateList[1]!=1：InteractScience 不会转到 WarpMagic", "缺少 WarpScience.StateList[1]");
            AiNavNode from = Nearest(st, science.X, science.Y);
            AiNavNode to = magic.Positions != null && magic.Positions.Count > 0 ? Nearest(st, magic.Positions[0].X, magic.Positions[0].Y) : null;
            if (to == null) gate.Fail("WarpMagic 缺少 Positions[0]/其附近无可行走格（Server 用 WarpMagic.DeviceData.Positions[0]）");
            if (from == null) { gate.Fail("源 WarpScience 附近无可行走格"); return; }
            var e = NewEdge(from.Id, to == null ? null : to.Id, AiNavKinds.Warp, science.DeviceId, 0f, false, null,
                "Server.Game/Warp.cs:114-125,178-195；WarpScience→WarpMagic 落点取 WarpMagic.DeviceData.Positions[0]");
            e.Action = "press:E";
            ApplyApproach(e, science, from);
            AddEdge(st.Graph, e, gate);
        }

        private static void AddWarpMagicToScience(BuildState st, AiNavDeviceSnapshot magic, AiNavDeviceSnapshot science, bool duplicate)
        {
            var gate = GateWarpBase(st.Snapshot.Context, magic);
            if (duplicate) gate.Unknown("存在多台 WarpScience/WarpMagic，无法确认 MissionManager 绑定哪一对");
            gate.Check("!WarpScience.HasCorpse", science.HasCorpse.HasValue ? (bool?)(!science.HasCorpse.Value) : null,
                "WarpScience.HasCorpse=true：Server.Game.Warp.InteractMagic 第 187 行拒绝传送", "未提供 WarpScience.HasCorpse（缺失=unknown，不默认放行）");
            AiNavNode from = Nearest(st, magic.X, magic.Y);
            AiNavNode to = science.Positions != null && science.Positions.Count > 0 ? Nearest(st, science.Positions[0].X, science.Positions[0].Y) : null;
            if (to == null) gate.Fail("WarpScience 缺少 Positions[0]/其附近无可行走格（Server 用 WarpScience.DeviceData.Positions[0]）");
            if (from == null) { gate.Fail("源 WarpMagic 附近无可行走格"); return; }
            var e = NewEdge(from.Id, to == null ? null : to.Id, AiNavKinds.Warp, magic.DeviceId, 0f, false, null,
                "Server.Game/Warp.cs:178-195；WarpMagic→WarpScience 落点取 WarpScience.DeviceData.Positions[0]");
            e.Action = "press:E";
            ApplyApproach(e, magic, from);
            AddEdge(st.Graph, e, gate);
        }

        private static void HandleCabinets(BuildState st, List<AiNavDeviceSnapshot> cabinets)
        {
            foreach (var cab in cabinets)
            {
                AiNavNode node = Nearest(st, cab.X, cab.Y);
                if (node == null) continue;
                AddInteraction(st, cab, node, OptionFromGate(GateCabinetEnter(st.Snapshot.Context), "press:E", "enter",
                    false, null, "Cabinet.cs:91-132; Server.Game/Cabinet.cs:103-123,157-164"));
                AddInteraction(st, cab, node, OptionFromGate(GateCabinetExit(st.Snapshot.Context), "press:E", "exit",
                    false, null, "Cabinet.cs:91-132,122-141; Server.Game/Cabinet.cs:166-179"));

                AiNavDeviceSnapshot pair = null;
                foreach (var other in cabinets)
                {
                    if (ReferenceEquals(other, cab) || other.DeviceId == cab.DeviceId) continue;
                    if (string.Equals(other.SubTypeName ?? "", cab.SubTypeName ?? "", StringComparison.Ordinal))
                    {
                        pair = other;
                        break;
                    }
                }
                var gate = GateCabinetWarp(st.Snapshot.Context, cab, pair != null);
                AiNavNode from = Nearest(st, cab.X, cab.Y);
                AiNavNode to = pair == null ? null : Nearest(st, pair.X, pair.Y); // Server WarpPlayer 用 other.DeviceData.Pos，不是 Positions[0]
                if (pair == null) gate.Fail("没有同 CabinetType 的另一只柜子");
                else if (to == null) gate.Fail("目标柜 Pos 附近没有可行走格");
                if (from == null) return;
                var e = NewEdge(from.Id, to == null ? null : to.Id, AiNavKinds.Cabinet, cab.DeviceId, 0f, false, null,
                    "Server.Game/SkillComponent.cs:215-242; Server.Game/Cabinet.cs:144-155; Server.Game/DeviceManager.cs:476-493；柜子路径不留痕");
                e.Action = "useSkill:MindControl";
                e.DestinationDeviceId = pair == null ? (int?)null : pair.DeviceId;
                e.Requires.Add("skill:MindControl");
                ApplyApproach(e, cab, from);
                AddEdge(st.Graph, e, gate);

                var skillGate = GateCabinetWarp(st.Snapshot.Context, cab, pair != null);
                AddInteraction(st, cab, node, OptionFromGate(skillGate, "useSkill:MindControl", "mindControlWarp", false, null,
                    "Server.Game/SkillComponent.cs:215-242; Server.Game/Cabinet.cs:144-155"));
            }
        }

        private static Gate GateCabinetEnter(AiNavContext c)
        {
            var g = new Gate();
            CheckAlive(g, c);
            CheckPhase(g, c, "Survive");
            g.Runtime("cabinet.enter");
            if (c == null || string.IsNullOrEmpty(c.PlayerState)) g.Unknown("缺少 Context.PlayerState");
            else if (string.Equals(c.PlayerState, "Hide", StringComparison.OrdinalIgnoreCase)) g.Fail("自身已处于 Hide：客户端会发 ExitCabinet 而非 HideCabinet");
            return g;
        }

        private static Gate GateCabinetExit(AiNavContext c)
        {
            var g = new Gate();
            CheckAlive(g, c);
            g.Runtime("cabinet.exit");
            bool? survive = PhaseIs(c, "Survive");
            bool? detective = PhaseIs(c, "Detective");
            if (!survive.HasValue) g.Unknown("缺少 Context.Phase");
            else if (!(survive.Value || (detective.HasValue && detective.Value))) g.Fail("Cabinet Exit 只允许 Survive 或 Detective 且自身 Hide");
            if (c == null || string.IsNullOrEmpty(c.PlayerState)) g.Unknown("缺少 Context.PlayerState");
            else if (!string.Equals(c.PlayerState, "Hide", StringComparison.OrdinalIgnoreCase)) g.Fail("自身不在 EPlayerState.Hide，客户端会发 HideCabinet 而不是 ExitCabinet");
            return g;
        }

        private static Gate GateCabinetWarp(AiNavContext c, AiNavDeviceSnapshot cab, bool hasPair)
        {
            var g = new Gate();
            CheckAlive(g, c);
            CheckPhase(g, c, "Survive");
            CheckNotAllClear(g, c);
            g.Runtime("skill:MindControl");
            int? charId = c == null ? null : c.CharacterId;
            g.Check("character:104(Jeremy/MindControl)", charId.HasValue ? (bool?)(charId.Value == 104) : null,
                "角色不是杰西米(104)/MindControl；CharacterData 中 Jeremy Skill=7(MindControl)",
                "缺少 Context.CharacterId");
            if (c == null || string.IsNullOrEmpty(c.PlayerState)) g.Unknown("缺少 Context.PlayerState（必须是 Hide）");
            else if (!string.Equals(c.PlayerState, "Hide", StringComparison.OrdinalIgnoreCase)) g.Fail("自身不在 Hide：GetCabinet 找不到柜子");
            int? selfCab = c == null ? null : c.SelfCabinetId;
            g.Check("selfCabinet==" + cab.DeviceId, selfCab.HasValue ? (bool?)(selfCab.Value == cab.DeviceId) : null,
                "当前藏身的柜子不是本设备", "缺少 Context.SelfCabinetId");
            if (!hasPair) g.Fail("没有同 CabinetType 的配对柜（GetPairCabinet 取第一只同类型且 ID 不同者）");
            return g;
        }

        private static void AddRemainingInteractions(BuildState st, List<AiNavDeviceSnapshot> devices)
        {
            foreach (var d in devices)
            {
                if (d == null || st.InteractionAdded.Contains(d.DeviceId) || !IsFinite(d.X) || !IsFinite(d.Y)) continue;
                AiNavNode node = Nearest(st, d.X, d.Y);
                if (node == null) continue;
                string type = Norm(d.DeviceType);
                if (type == "door" || type == "lever" || type == "warp" || type == "cabinet") continue;
                var opt = new AiNavActionOption
                {
                    Action = null, Mode = "inspect", State = AiNavStates.Unknown,
                    Source = "Server.Game/DeviceManager.cs:88-115；本层只读网格/设备，未确认该类型的按键映射与阶段门禁"
                };
                opt.Reasons.Add("固定交互点：仅提供位置/设备ID/类型，未猜测可执行动作或条件");
                AddInteraction(st, d, node, opt);
            }
        }

        private static void AddInteraction(BuildState st, AiNavDeviceSnapshot d, AiNavNode node, AiNavActionOption option)
        {
            AiNavInteraction it;
            string id = "dev:" + d.DeviceId;
            if (!st.Graph.Interactions.Exists(x => x.Id == id))
            {
                it = new AiNavInteraction
                {
                    Id = id, NodeId = node.Id, TargetId = d.DeviceId, DeviceType = d.DeviceType,
                    SubTypeName = d.SubTypeName, X = d.X, Y = d.Y, State = option.State,
                    Source = "Server.Game/DeviceManager.cs:40-42,225-305"
                };
                st.Graph.Interactions.Add(it);
            }
            else
            {
                it = st.Graph.Interactions.Find(x => x.Id == id);
            }
            st.InteractionAdded.Add(d.DeviceId);
            it.Options.Add(option);
            if (Rank(option.State) < Rank(it.State)) it.State = option.State;
        }

        private static int Rank(string state)
        {
            if (state == AiNavStates.Available) return 0;
            if (state == AiNavStates.Unknown) return 1;
            return 2;
        }

        private static AiNavActionOption OptionFromGate(Gate gate, string action, string mode, bool trace, float? openSeconds, string source)
        {
            var opt = new AiNavActionOption
            {
                Action = action, Mode = mode, State = gate.State, Trace = trace, OpenSeconds = openSeconds, Source = source
            };
            opt.Requires.AddRange(gate.Requires);
            opt.Reasons.AddRange(gate.Failures);
            opt.Reasons.AddRange(gate.Unknowns);
            return opt;
        }

        private static void AddEdge(AiNavGraphDto graph, AiNavEdge edge, Gate gate)
        {
            edge.State = gate.State;
            edge.Requires.AddRange(gate.Requires);
            edge.Reasons.AddRange(gate.Failures);
            edge.Reasons.AddRange(gate.Unknowns);
            if (gate.State == AiNavStates.Available) graph.Edges.Add(edge);
            else graph.UnavailableEdges.Add(edge);
        }

        private static AiNavEdge NewEdge(string from, string to, string kind, int? targetId, float cost, bool trace, float? openSeconds, string source)
        {
            return new AiNavEdge
            {
                From = from, To = to, Kind = kind, TargetId = targetId, CostSeconds = cost,
                Trace = trace, OpenSeconds = openSeconds, Source = source
            };
        }

        private static void ApplyApproach(AiNavEdge edge, AiNavDeviceSnapshot device, AiNavNode from)
        {
            if (edge == null || device == null || from == null || device.ApproachPoints == null || device.ApproachPoints.Count == 0)
                return;
            AiNavPoint best = null;
            float bestD = float.MaxValue;
            foreach (AiNavPoint p in device.ApproachPoints)
            {
                if (p == null || !IsFinite(p.X) || !IsFinite(p.Y)) continue;
                float dx = p.X - from.X, dy = p.Y - from.Y;
                float d = dx * dx + dy * dy;
                if (d >= bestD) continue;
                bestD = d;
                best = p;
            }
            if (best == null) return;
            edge.FromX = best.X;
            edge.FromY = best.Y;
        }

        private static void CheckAlive(Gate g, AiNavContext c)
        {
            g.Runtime("player:alive");
            if (c == null || !c.IsAlive.HasValue) g.Unknown("缺少 Context.IsAlive");
            else if (!c.IsAlive.Value) g.Fail("玩家已死亡");
        }

        private static void CheckPhase(Gate g, AiNavContext c, string phase)
        {
            bool? ok = PhaseIs(c, phase);
            g.Runtime("phase:" + phase);
            if (!ok.HasValue) g.Unknown("缺少 Context.Phase");
            else if (!ok.Value) g.Fail("当前阶段不是 " + phase);
        }

        private static void CheckNotAllClear(Gate g, AiNavContext c)
        {
            g.Runtime("!AllClear");
            if (c == null || !c.AllClear.HasValue) g.Unknown("缺少 Context.AllClear");
            else if (c.AllClear.Value) g.Fail("MissionManager.AllClear=true：该交互被原版拦截");
        }

        private static bool? PhaseIs(AiNavContext c, string phase)
        {
            if (c == null || string.IsNullOrEmpty(c.Phase)) return null;
            return string.Equals(c.Phase, phase, StringComparison.OrdinalIgnoreCase);
        }

        private static int? StateAt(AiNavDeviceSnapshot d, int index)
        {
            if (d == null || d.StateList == null || index < 0 || index >= d.StateList.Count) return null;
            return d.StateList[index];
        }

        private static bool TryDoorPair(BuildState st, AiNavDeviceSnapshot door, out AiNavNode a, out AiNavNode b, out string error)
        {
            a = null; b = null; error = null;
            string positionError = null;
            // 原版 Door 的 DoorData.Positions 明确记录了门两侧各自落在哪个 Area
            // （Server.Game/Door.cs:28-37 用 AreaManager.GetArea(position) 收集 Areas）。
            // 优先用这份原生数据定位两侧房间，避免按门坐标猜中垂线时产生等距歧义。
            if (door.Positions != null && door.Positions.Count > 0)
            {
                var picks = new List<KeyValuePair<float, AiNavNode>>();
                foreach (var p in door.Positions)
                {
                    if (p == null || !IsFinite(p.X) || !IsFinite(p.Y)) continue;
                    AiNavNode n = NodeNearWorld(st, p.X, p.Y, 1);
                    if (n == null) continue;
                    float d2 = (n.X - door.X) * (n.X - door.X) + (n.Y - door.Y) * (n.Y - door.Y);
                    picks.Add(new KeyValuePair<float, AiNavNode>(d2, n));
                }
                picks.Sort((x, y) => x.Key.CompareTo(y.Key));
                AiNavNode first = null;
                foreach (var pk in picks)
                {
                    if (first == null) { first = pk.Value; continue; }
                    if (pk.Value.RoomId == first.RoomId) continue;
                    a = first; b = pk.Value;
                    return true;
                }
                if (first != null)
                {
                    // 某些门的 Positions 有一侧落在墙格或只记录了一侧。此时继续用门坐标
                    // 与 MapArray 房间值边界做受限几何配对，且仍保留等距歧义拒绝规则。
                    positionError = "DoorData.Positions 只定位到一个房间值的格";
                }
            }
            int offX = (int)st.Snapshot.MapOffsetX, offY = (int)st.Snapshot.MapOffsetY;
            int cx = (int)(door.X / CellSize) - offX;
            int cy = (int)(door.Y / CellSize) - offY;
            float best = float.MaxValue;
            int ties = 0;
            for (int dx = -2; dx <= 2; dx++)
            {
                for (int dy = -2; dy <= 2; dy++)
                {
                    int x = cx + dx, y = cy + dy;
                    if (!InMap(st, x, y) || st.Snapshot.Map[x][y] == 0) continue;
                    for (int dir = 0; dir < 2; dir++)
                    {
                        int nx = x + (dir == 0 ? 1 : 0), ny = y + (dir == 1 ? 1 : 0);
                        if (!InMap(st, nx, ny) || st.Snapshot.Map[nx][ny] == 0) continue;
                        if (st.Snapshot.Map[nx][ny] == st.Snapshot.Map[x][y]) continue;
                        float mx = ((x + offX) + (dir == 0 ? 1f : 0.5f)) * CellSize;
                        float my = ((y + offY) + (dir == 1 ? 1f : 0.5f)) * CellSize;
                        float d2 = (door.X - mx) * (door.X - mx) + (door.Y - my) * (door.Y - my);
                        AiNavNode n1, n2;
                        if (!st.ById.TryGetValue(CellId(x, y), out n1) || !st.ById.TryGetValue(CellId(nx, ny), out n2)) continue;
                        if (d2 < best - 0.25f) { best = d2; ties = 0; a = n1; b = n2; }
                        else if (Math.Abs(d2 - best) <= 0.25f) ties++;
                    }
                }
            }
            if (a == null)
            {
                error = (positionError != null ? positionError + "；且" : "") +
                        "设备位置附近找不到“两个不同房间值的相邻可行走格”；不猜测门连接哪两格";
                return false;
            }
            if (ties > 0)
            {
                a = null; b = null;
                error = (positionError != null ? positionError + "；且" : "") +
                        "设备位置同时等距靠近多个房间边界，无法唯一定位门两侧格；不猜";
                return false;
            }
            return true;
        }

        private static AiNavNode NodeNearWorld(BuildState st, float x, float y, int radius)
        {
            int offX = (int)st.Snapshot.MapOffsetX, offY = (int)st.Snapshot.MapOffsetY;
            int cx = (int)(x / CellSize) - offX;
            int cy = (int)(y / CellSize) - offY;
            AiNavNode best = null;
            float bestD2 = float.MaxValue;
            for (int dx = -radius; dx <= radius; dx++)
            {
                for (int dy = -radius; dy <= radius; dy++)
                {
                    int nx = cx + dx, ny = cy + dy;
                    if (!InMap(st, nx, ny) || st.Snapshot.Map[nx][ny] == 0) continue;
                    if (!st.ById.TryGetValue(CellId(nx, ny), out var n)) continue;
                    float ddx = n.X - x, ddy = n.Y - y;
                    float d2 = ddx * ddx + ddy * ddy;
                    if (d2 < bestD2) { bestD2 = d2; best = n; }
                }
            }
            return best;
        }

        private static bool InMap(BuildState st, int x, int y)
        {
            return x >= 0 && y >= 0 && x < st.Width && y < st.Height;
        }

        private static AiNavPoint CellCenter(BuildState st, int x, int y)
        {
            int offX = (int)st.Snapshot.MapOffsetX, offY = (int)st.Snapshot.MapOffsetY;
            return new AiNavPoint { X = (x + offX + 0.5f) * CellSize, Y = (y + offY + 0.5f) * CellSize };
        }

        private static string CellId(int x, int y)
        {
            return "cell:" + x + ":" + y;
        }

        private static AiNavNode Nearest(BuildState st, float x, float y)
        {
            AiNavNode best = null;
            float bestD = float.MaxValue;
            foreach (AiNavNode n in st.Nodes)
            {
                float dx = n.X - x, dy = n.Y - y;
                float d = dx * dx + dy * dy;
                if (d < bestD) { bestD = d; best = n; }
            }
            return best;
        }

        private static float Distance(AiNavNode a, AiNavNode b)
        {
            float dx = a.X - b.X, dy = a.Y - b.Y;
            return (float)Math.Sqrt(dx * dx + dy * dy);
        }

        private static bool IsFinite(float v)
        {
            return !float.IsNaN(v) && !float.IsInfinity(v);
        }

        private static string Norm(string s)
        {
            return (s ?? "").Trim().ToLowerInvariant();
        }

        private static void AddLimitations(AiNavGraphDto g)
        {
            g.Limitations.Add("节点 RoomId 是 MapArray 的 ERoomType 字节，不是运行期 Area.DataId（AreaManager.cs:79）。");
            g.Limitations.Add("walk 只在 MapArray 非 0 且同房间值的四邻格之间生成；不同房间值之间不直连。没有门/传送设备的开放通道会被漏掉（保守假阴性）。");
            g.Limitations.Add("门两侧格优先读原版 DoorData.Positions 的落点房间；缺失时才退回门坐标与房间值边界中点配对，等距/找不到时进 Issues，不猜。");
            g.Limitations.Add("walk 时间 = 224 / MoveSpeed；MoveSpeed 必须由调用方提供当前 AI 合法已知速度，未计速度 buff/抖动。");
            g.Limitations.Add("operatingDoor 的 from 是 OperatingLever 最近格，to 是 OperatingDoor 任一侧格；CostSeconds 是两点直线下界，OpenSeconds=5 内还需实际路径可达；不保证 5 秒窗内一定能到。");
            g.Limitations.Add("leverTeleport 只配输入列表顺序中的第一根同 LeverType（不同 ID）拉杆，落点取目标 Positions[0]；缺 Positions[0] 不猜。");
            g.Limitations.Add("warp 边只表示传送；取尸/放电池/激活等分支不是导航边。WarpMagic→WarpScience 的 HasCorpse 未知时必须留在 UnavailableEdges(unknown)。");
            g.Limitations.Add("cabinet 边只表示杰西米(104/MindControl) 藏进柜子后的同类型配对传送；进/出柜与按 E 的操作在 Interactions，普通柜子不进图边。");
            g.Limitations.Add("未确认的固定交互点只放 Interactions（Action=null, State=unknown）；不把未知动作塞进可执行 Edges。");
            g.Limitations.Add("portal 为 nav.js 保留 kind；0.2.4 本层未发现独立于 warp/leverTeleport 的 portal 设备，因此不生成 portal 边。");
            g.Limitations.Add("所有 Requires 中的运行期锁（!InteractLock 等）仍需 nav/运行时复核；Edges 只代表快照静态条件已确认。");
        }
    }
}
