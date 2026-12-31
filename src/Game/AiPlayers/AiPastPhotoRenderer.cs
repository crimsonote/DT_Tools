// 作用：用独立 staging 为单个 AI 渲染过去视帧（设备复刻、物品/召唤物、剪影、黑方伪造剪影），不切换全局 TimelinePastView/Selected/PhotoMode/PastDarkness。
using System;
using System.Collections.Generic;
using System.Reflection;
using DT_Tools.Core;
using Google.Protobuf.Collections;
using Protocol;
using Spine.Unity;
using UnityEngine;
using AiPlayer = Server.Game.Player;
using ClientPlayer = global::Player;
using ServerAreaManager = Server.Game.AreaManager;
using ServerTimelineMirror = Server.Game.TimelineMirror;

namespace DT_Tools.Game.AiPlayers
{
    /// <summary>
    /// 过去视真实抓拍（阶段 2）。渲染失败或任何异常都会在 finally 中销毁 staging、恢复光照/隐藏渲染/房间/全局过去视根。
    /// 复用当前抓拍相同的 800x600 离屏相机与 JPEG 自适应编码，风险同 AiPhotoCapture（URP 同步 Camera.Render 未经实机验证）。
    /// </summary>
    internal static class AiPastPhotoRenderer
    {
        private const int PhotoWidth = 800;
        private const int PhotoHeight = 600;
        private const int MaxJpegBytes = 163840;
        private const int TargetJpegBytes = 112640;
        private const int LayerUi = 5;
        private const int LayerCaptureWhitelist = 19;
        private const int LayerCctvHidden = 28;
        private const int LayerEvidenceRig = 30;

        private static GameObject _rig;
        private static Camera _camera;
        private static FieldInfo _roomCacheField;
        private static bool _pastHelpersResolved;
        private static MethodInfo _ensureMaterials;
        private static MethodInfo _createSilhouette;
        private static MethodInfo _tintReplicaParts;
        private static FieldInfo _tempMaterialField;
        private static FieldInfo _pastRootField;

        private sealed class LightState
        {
            public PlayerLight Light;
            public bool Active;
        }

        public static bool TryCapture(AiPlayer ai, AiTimelineFrame frame, bool lost, IEnumerable<int> erasedFigures,
            bool forge, out byte[] jpeg, out AiPoint pos, out int roomId, out string error)
        {
            jpeg = null;
            pos = null;
            roomId = 0;
            error = null;
            if (ai == null || ai.PublicInfo == null || ai.PublicInfo.Pos == null)
            {
                error = "AI 玩家或位置不可用";
                return false;
            }
            if (frame == null)
            {
                error = "过去帧内容不可用";
                return false;
            }
            if (Managers.Game == null || Managers.Game.State != EGameState.Detective)
            {
                error = "当前不是侦探阶段";
                return false;
            }
            if (Managers.Player == null || Managers.Device == null || Managers.Map == null || Managers.Player.MyPlayer == null)
            {
                error = "房主客户端场景尚未就绪";
                return false;
            }
            if (Managers.Photo != null && Managers.Photo.IsCapturing)
            {
                error = "房主客户端正在拍照，请稍后再试";
                return false;
            }
            if (lost && forge)
            {
                error = "丢失帧不能伪造剪影";
                return false;
            }

            PosInfo aiPos = ai.PublicInfo.Pos;
            var area = ServerAreaManager.Instance.GetArea(aiPos);
            if (area == null || area.Data == null)
            {
                error = "无法定位 AI 所在房间";
                return false;
            }
            string prefabName = area.Data.PrefabName;
            Room targetRoom = ResolveRoom(prefabName);
            if (targetRoom == null)
            {
                error = "找不到目标房间预制体：" + (prefabName ?? "(null)");
                return false;
            }
            Room hostRoom = Managers.Map.CurrentPrefab;
            Camera main = Camera.main;
            Vector3 camPos = main != null
                ? new Vector3(aiPos.X, aiPos.Y, main.transform.position.z)
                : new Vector3(aiPos.X, aiPos.Y, 0f);

            Camera cam = null;
            RenderTexture rt = null;
            Texture2D tex = null;
            RenderTexture prevActive = RenderTexture.active;
            var hiddenRenderers = new List<Renderer>();
            var hiddenBubbles = new List<Renderer>();
            var lightStates = new List<LightState>();
            GameObject stageRootObj = null;
            GameObject globalLight = null;
            Vector3 savedGlobalLocal = Vector3.zero;
            bool savedGlobalActive = false;
            Vector3 lightOffset = new Vector3(0f, 90f, 50f);
            Transform globalPastRoot = null;
            bool globalPastWasActive = false;
            bool switchedRoom = false;
            bool bubblesChanged = false;

            try
            {
                EnsureCamera();
                cam = _camera;
                cam.orthographic = true;
                cam.orthographicSize = main != null && main.orthographicSize > 1f ? main.orthographicSize : 480f;
                cam.transform.position = camPos;
                cam.transform.rotation = Quaternion.identity;
                cam.nearClipPlane = main != null ? main.nearClipPlane : 0.1f;
                cam.farClipPlane = main != null ? main.farClipPlane : 1000f;
                cam.clearFlags = CameraClearFlags.SolidColor;
                Color bg = main != null ? main.backgroundColor : Color.black;
                cam.backgroundColor = new Color(bg.r, bg.g, bg.b, 1f);
                cam.cullingMask = SanitizeMask(main != null ? main.cullingMask : -1);
                cam.rect = new Rect(0f, 0f, 1f, 1f);
                cam.aspect = (float)PhotoWidth / PhotoHeight;
                cam.depth = main != null ? main.depth - 10f : -100f;
                cam.allowHDR = false;
                cam.allowMSAA = false;
                cam.useOcclusionCulling = false;
                cam.enabled = false;

                // 1) 房间底图：与当前抓拍同法，只切 Room.Spawn/Despawn 的 alpha，不调用 ChangeRoom。
                if (targetRoom != hostRoom)
                {
                    switchedRoom = true;
                    if (hostRoom != null) hostRoom.Despawn();
                    targetRoom.Spawn();
                }

                // 2) 隐藏实时场景中的全部活体/设备/临时物/气泡；只让 staging 下的复刻物参与过去视渲染。
                HideAllLiveRenderers(hiddenRenderers);
                bubblesChanged = true;
                HideBubblesAndGuides(hiddenBubbles);

                // 3) 若房主客户端自身正显示过去视，临时隐藏其全局 _pastRoot；不改 Selected/PhotoMode/PastDarkness。
                var helper = global::TimelinePastView.Instance;
                if (!ResolvePastViewHelpers(out string helperError))
                {
                    error = helperError;
                    return false;
                }
                try
                {
                    _ensureMaterials.Invoke(helper, null);
                }
                catch (Exception ex)
                {
                    error = "初始化过去视材质失败：" + (ex.InnerException?.Message ?? ex.Message);
                    return false;
                }
                Material tempMaterial = _tempMaterialField != null ? _tempMaterialField.GetValue(helper) as Material : null;
                if (_pastRootField != null)
                {
                    globalPastRoot = _pastRootField.GetValue(helper) as Transform;
                    if (globalPastRoot != null && globalPastRoot.gameObject.activeSelf)
                    {
                        globalPastWasActive = true;
                        globalPastRoot.gameObject.SetActive(false);
                    }
                }

                // 4) 独立 staging：设备复刻（帧状态或 lost 初始态）、物品/召唤物、剪影、伪造剪影。
                stageRootObj = new GameObject("@AiPastPhotoStage");
                Transform stageRoot = stageRootObj.transform;
                BuildDeviceReplicas(helper, tempMaterial, frame, lost, stageRoot);
                if (!lost)
                {
                    BuildTemporaryObjects(helper, tempMaterial, frame, stageRoot);
                    BuildSilhouettes(helper, frame, erasedFigures, stageRoot);
                    if (forge)
                    {
                        GameObject forged = CreateForgedSilhouette(helper, ai, stageRoot);
                        if (!IsObjectInViewfinder(cam, forged))
                            throw new InvalidOperationException("伪造剪影未进入 800x600 取景画面");
                    }
                }

                // 5) 光照：PastDarkness = !lost && frame.Dark；亮则全局光，暗则 AI 自身角色光。
                bool pastDark = !lost && frame.Dark;
                FollowCamera follow = main != null ? main.GetComponent<FollowCamera>() : null;
                globalLight = follow != null ? follow.GlobalLight : null;
                if (globalLight != null)
                {
                    savedGlobalLocal = globalLight.transform.localPosition;
                    savedGlobalActive = globalLight.activeSelf;
                    if (main != null) lightOffset = globalLight.transform.position - main.transform.position;
                }
                SnapshotLights(lightStates);
                ApplyLights(lightStates, globalLight, lightOffset, camPos, !pastDark, aiPos, ai.PublicInfo.PlayerId);

                // 6) 离屏渲染与取像素。
                rt = RenderTexture.GetTemporary(PhotoWidth, PhotoHeight, 24, RenderTextureFormat.ARGB32, RenderTextureReadWrite.sRGB);
                rt.name = "AiPastPhotoCapture";
                rt.filterMode = FilterMode.Bilinear;
                rt.wrapMode = TextureWrapMode.Clamp;
                cam.targetTexture = rt;
                cam.enabled = true;
                cam.Render();
                RenderTexture.active = rt;
                tex = new Texture2D(PhotoWidth, PhotoHeight, TextureFormat.RGB24, false, false);
                tex.ReadPixels(new Rect(0f, 0f, PhotoWidth, PhotoHeight), 0, 0, false);
                tex.Apply(false, false);
            }
            catch (Exception ex)
            {
                if (ex is InvalidOperationException)
                {
                    error = ex.Message;
                }
                else
                {
                    error = "过去视渲染异常：" + ex.Message;
                    Log.Warn("AiPlayer", ex, "AI 过去视抓拍渲染异常");
                }
            }
            finally
            {
                RenderTexture.active = prevActive;
                if (cam != null)
                {
                    cam.targetTexture = null;
                    cam.enabled = false;
                }
                RestoreLights(lightStates, globalLight, savedGlobalLocal, savedGlobalActive);
                if (bubblesChanged) RestoreBubblesAndGuides(hiddenBubbles);
                RestoreHiddenRenderers(hiddenRenderers);
                if (stageRootObj != null)
                {
                    // Destroy 延迟到帧末；先 SetActive(false) 防止本帧主相机把 staging 渲染到房主画面。
                    stageRootObj.SetActive(false);
                    UnityEngine.Object.Destroy(stageRootObj);
                }
                if (globalPastRoot != null && globalPastWasActive) globalPastRoot.gameObject.SetActive(true);
                if (switchedRoom)
                {
                    targetRoom.Despawn();
                    if (hostRoom != null) hostRoom.Spawn();
                }
                if (rt != null) RenderTexture.ReleaseTemporary(rt);
            }

            if (tex == null || !string.IsNullOrEmpty(error))
            {
                if (tex != null) UnityEngine.Object.Destroy(tex);
                if (string.IsNullOrEmpty(error)) error = "过去视渲染未产出图像";
                return false;
            }
            try
            {
                byte[] encoded = EncodeAdaptive(tex);
                if (encoded == null || encoded.Length == 0)
                {
                    error = "照片编码失败";
                    return false;
                }
                if (encoded.Length > MaxJpegBytes)
                {
                    error = $"照片超过上限 {MaxJpegBytes} 字节（实际 {encoded.Length}）";
                    return false;
                }
                jpeg = encoded;
                pos = new AiPoint(camPos.x, camPos.y);
                roomId = ResolveRoomId(aiPos, area);
                return true;
            }
            finally
            {
                UnityEngine.Object.Destroy(tex);
            }
        }

        // ---- staging 构建 ----

        private static void BuildDeviceReplicas(global::TimelinePastView helper, Material tempMaterial,
            AiTimelineFrame frame, bool lost, Transform root)
        {
            if (frame.Devices == null) return;
            foreach (var deviceState in frame.Devices)
            {
                if (deviceState == null) continue;
                RepeatedField<int> stateList;
                if (lost)
                {
                    if (!Managers.Device.InitialStates.TryGetValue(deviceState.DeviceId, out stateList) || stateList == null)
                        continue;
                }
                else
                {
                    stateList = ToRepeated(deviceState.StateList);
                }
                DeviceBase source = null;
                if (!Managers.Device.Devices.TryGetValue(deviceState.DeviceId, out source) || source == null)
                    Managers.Device.Cache.TryGetValue(deviceState.DeviceId, out source);
                if (source == null || source.Info == null) continue;
                DeviceInfo info = source.Info.Clone();
                info.DeviceId = deviceState.DeviceId;
                info.Bubble = 0;
                info.MissionType = 0;
                info.IsInfected = false;
                string prefabName = PrefabNameOf(info);
                DeviceBase replica = CreateReplica(prefabName, info.Type, root);
                if (replica == null) continue;
                try
                {
                    replica.SetInfo(info);
                    replica.StartDetective();
                    replica.RefreshState(stateList, isInit: true);
                    if (replica.Bubble != null) replica.Bubble.gameObject.SetActive(false);
                    TintReplica(helper, replica);
                }
                catch (Exception ex)
                {
                    Log.Warn("AiPlayer", ex, $"过去视设备复刻失败 device={deviceState.DeviceId} prefab={prefabName}");
                    UnityEngine.Object.Destroy(replica.gameObject);
                }
            }
        }

        private static void BuildTemporaryObjects(global::TimelinePastView helper, Material tempMaterial,
            AiTimelineFrame frame, Transform root)
        {
            if (frame.Items != null)
            {
                foreach (var item in frame.Items)
                {
                    if (item == null) continue;
                    var info = BuildTempInfo(EDeviceType.ItemHolder, item);
                    if (info != null) CreateTempReplica(helper, tempMaterial, EDeviceType.ItemHolder, info, root);
                }
            }
            if (frame.Summons != null)
            {
                foreach (var summon in frame.Summons)
                {
                    if (summon == null) continue;
                    EDeviceType type = (EDeviceType)summon.DeviceType == EDeviceType.SoulBody
                        ? EDeviceType.SoulBody : EDeviceType.Summon;
                    var info = BuildTempInfo(type, summon);
                    if (info != null) CreateTempReplica(helper, tempMaterial, type, info, root);
                }
            }
        }

        private static DeviceInfo BuildTempInfo(EDeviceType type, AiTimelineObject src)
        {
            if (src == null || src.Pos == null || src.StateList == null || src.StateList.Count == 0) return null;
            var info = new DeviceInfo
            {
                DeviceId = 0,
                Type = type,
                Pos = new PosInfo { X = src.Pos.X, Y = src.Pos.Y },
                Bubble = 0,
                MissionType = 0,
                IsInfected = false,
            };
            foreach (int value in src.StateList) info.StateList.Add(value);
            return info;
        }

        private static void CreateTempReplica(global::TimelinePastView helper, Material tempMaterial,
            EDeviceType type, DeviceInfo info, Transform root)
        {
            DeviceBase replica = CreateReplica(type.ToString(), type, root);
            if (replica == null) return;
            try
            {
                replica.SetInfo(info);
                replica.RefreshState(ToRepeated(info.StateList), isInit: true);
                if (replica.Bubble != null) replica.Bubble.gameObject.SetActive(false);
                if (tempMaterial != null) replica.SetMaterial(tempMaterial);
                TintReplica(helper, replica);
            }
            catch (Exception ex)
            {
                Log.Warn("AiPlayer", ex, $"过去视临时复刻失败 type={type}");
                UnityEngine.Object.Destroy(replica.gameObject);
            }
        }

        private static void BuildSilhouettes(global::TimelinePastView helper, AiTimelineFrame frame,
            IEnumerable<int> erasedFigures, Transform root)
        {
            if (frame.Figures == null) return;
            var erased = erasedFigures != null ? new HashSet<int>(erasedFigures) : null;
            for (int i = 0; i < frame.Figures.Count; i++)
            {
                // 使用帧内原始索引跳过该 AI 已擦除的剪影；不调整其余索引。
                if (erased != null && erased.Contains(i)) continue;
                var figure = frame.Figures[i];
                if (figure == null || figure.Pos == null) continue;
                CreateSilhouette(helper, figure, root);
            }
        }

        private static GameObject CreateSilhouette(global::TimelinePastView helper, AiTimelineFigure figure, Transform root)
        {
            var proto = new TimelineFigure
            {
                Type = ParseFigureType(figure.Type),
                Pos = new PosInfo { X = figure.Pos != null ? figure.Pos.X : 0f, Y = figure.Pos != null ? figure.Pos.Y : 0f },
                LookLeft = figure.LookLeft,
                State = ParsePlayerState(figure.State),
                HandItemId = figure.HandItemId,
                DownFront = figure.DownFront,
                Moving = figure.Moving,
            };
            try
            {
                return _createSilhouette.Invoke(helper, new object[] { proto, root }) as GameObject;
            }
            catch (TargetInvocationException ex)
            {
                throw new InvalidOperationException("创建时间线剪影失败：" + (ex.InnerException?.Message ?? ex.Message), ex);
            }
        }

        private static GameObject CreateForgedSilhouette(global::TimelinePastView helper, AiPlayer ai, Transform root)
        {
            var figure = new AiTimelineFigure
            {
                Type = nameof(ETimelineFigure.FigureAlive),
                Pos = new AiPoint(ai.PublicInfo.Pos.X, ai.PublicInfo.Pos.Y),
                LookLeft = ai.PublicInfo.LookLeft,
                State = nameof(EPlayerState.Idle),
                HandItemId = -1,
                DownFront = false,
                Moving = false,
            };
            GameObject forged = CreateSilhouette(helper, figure, root);
            if (forged == null) throw new InvalidOperationException("无法创建伪造剪影");
            forged.name = "Silhouette (Forged)";
            return forged;
        }

        private static bool IsObjectInViewfinder(Camera cam, GameObject obj)
        {
            if (cam == null || obj == null) return false;
            float minX = float.PositiveInfinity, maxX = float.NegativeInfinity;
            float minY = float.PositiveInfinity, maxY = float.NegativeInfinity;
            bool hasBounds = false;
            Transform body = obj.transform.Find("Body");
            SkeletonAnimation skeleton = body != null ? body.GetComponent<SkeletonAnimation>() : obj.GetComponentInChildren<SkeletonAnimation>();
            if (skeleton != null && skeleton.Skeleton != null &&
                global::TimelinePastView.TryGetBodyBounds(skeleton.Skeleton, out Rect local))
            {
                Transform tr = skeleton.transform;
                ProjectRect(cam, tr.TransformPoint(local.min), tr.TransformPoint(local.max), ref minX, ref maxX, ref minY, ref maxY);
                hasBounds = true;
            }
            if (!hasBounds)
            {
                Renderer[] renderers = obj.GetComponentsInChildren<Renderer>(true);
                bool any = false;
                Bounds bounds = default;
                for (int i = 0; i < renderers.Length; i++)
                {
                    Renderer r = renderers[i];
                    if (r == null) continue;
                    if (!any) { bounds = r.bounds; any = true; }
                    else bounds.Encapsulate(r.bounds);
                }
                if (any)
                {
                    Vector3 bmin = bounds.min, bmax = bounds.max;
                    Vector3 c0 = new Vector3(bmin.x, bmin.y, bmin.z), c1 = new Vector3(bmax.x, bmax.y, bmax.z);
                    ProjectRect(cam, c0, c1, ref minX, ref maxX, ref minY, ref maxY);
                    hasBounds = true;
                }
            }
            if (!hasBounds)
            {
                Vector3 vp = cam.WorldToViewportPoint(obj.transform.position);
                return vp.z > 0f && vp.x > 0f && vp.x < 1f && vp.y > 0f && vp.y < 1f;
            }
            if (float.IsNaN(minX) || float.IsNaN(maxX) || float.IsNaN(minY) || float.IsNaN(maxY)) return false;
            if (float.IsInfinity(minX) || float.IsInfinity(maxX) || float.IsInfinity(minY) || float.IsInfinity(maxY)) return false;
            return maxX > 0f && minX < 1f && maxY > 0f && minY < 1f;
        }

        private static void ProjectRect(Camera cam, Vector3 a, Vector3 b, ref float minX, ref float maxX, ref float minY, ref float maxY)
        {
            Vector3[] points = { a, b, new Vector3(a.x, b.y, a.z), new Vector3(b.x, a.y, a.z) };
            for (int i = 0; i < points.Length; i++)
            {
                Vector3 vp = cam.WorldToViewportPoint(points[i]);
                if (vp.x < minX) minX = vp.x;
                if (vp.x > maxX) maxX = vp.x;
                if (vp.y < minY) minY = vp.y;
                if (vp.y > maxY) maxY = vp.y;
            }
        }

        private static DeviceBase CreateReplica(string prefabName, EDeviceType type, Transform root)
        {
            if (string.IsNullOrEmpty(prefabName)) prefabName = type.ToString();
            GameObject go = Managers.Resource.Instantiate(prefabName, root);
            if (go == null)
            {
                if (prefabName != type.ToString())
                    go = Managers.Resource.Instantiate(type.ToString(), root);
                if (go == null) return null;
            }
            Type componentType = Type.GetType(Enum.GetName(typeof(EDeviceType), type));
            DeviceBase replica = componentType != null ? go.GetOrAddComponent(componentType) as DeviceBase : null;
            if (replica == null)
            {
                UnityEngine.Object.Destroy(go);
                return null;
            }
            replica.IsReplica = true;
            go.name = prefabName + " (Past)";
            go.transform.SetParent(root, true);
            return replica;
        }

        private static string PrefabNameOf(DeviceInfo info)
        {
            if (info.Type == EDeviceType.Door && Managers.Data.DoorDic.TryGetValue(info.DeviceId, out var door))
                return door.PrefabName;
            if (Managers.Data.DeviceDic.TryGetValue(info.DeviceId, out var device))
                return device.DevicePrefabName;
            return info.Type.ToString();
        }

        private static RepeatedField<int> ToRepeated(IEnumerable<int> values)
        {
            var result = new RepeatedField<int>();
            if (values != null)
                foreach (int value in values) result.Add(value);
            return result;
        }

        private static void TintReplica(global::TimelinePastView helper, DeviceBase replica)
        {
            if (helper == null || replica == null || _tintReplicaParts == null) return;
            try { _tintReplicaParts.Invoke(helper, new object[] { replica }); }
            catch { /* 过去视色调是近似表现；材质辅助失败不影响 staging 内容与恢复 */ }
        }

        // ---- 过去视辅助（反射只读/纯创建，不动全局状态字段） ----

        private static bool ResolvePastViewHelpers(out string error)
        {
            error = null;
            if (_pastHelpersResolved)
            {
                if (_ensureMaterials == null || _createSilhouette == null)
                {
                    error = "过去视剪影辅助方法不可用（游戏版本可能变化）";
                    return false;
                }
                return true;
            }
            _pastHelpersResolved = true;
            Type type = typeof(global::TimelinePastView);
            const BindingFlags flags = BindingFlags.Instance | BindingFlags.NonPublic;
            _ensureMaterials = type.GetMethod("EnsureMaterials", flags, null, Type.EmptyTypes, null);
            _createSilhouette = type.GetMethod("CreateSilhouette", flags, null, new[] { typeof(TimelineFigure), typeof(Transform) }, null);
            _tintReplicaParts = type.GetMethod("TintReplicaParts", flags, null, new[] { typeof(DeviceBase) }, null);
            _tempMaterialField = type.GetField("_tempMaterial", flags);
            _pastRootField = type.GetField("_pastRoot", flags);
            if (_ensureMaterials == null || _createSilhouette == null)
            {
                error = "过去视剪影辅助方法不可用（游戏版本可能变化）";
                return false;
            }
            return true;
        }

        private static ETimelineFigure ParseFigureType(string raw)
        {
            if (!string.IsNullOrEmpty(raw))
            {
                try
                {
                    var value = (ETimelineFigure)Enum.Parse(typeof(ETimelineFigure), raw);
                    if (Enum.IsDefined(typeof(ETimelineFigure), value)) return value;
                }
                catch { }
            }
            return ETimelineFigure.FigureAlive;
        }

        private static EPlayerState ParsePlayerState(string raw)
        {
            if (!string.IsNullOrEmpty(raw))
            {
                try
                {
                    var value = (EPlayerState)Enum.Parse(typeof(EPlayerState), raw);
                    if (Enum.IsDefined(typeof(EPlayerState), value)) return value;
                }
                catch { }
            }
            return EPlayerState.Idle;
        }

        // ---- 相机/房间/光照/隐藏与恢复（与 AiPhotoCapture 同策略的独立副本） ----

        private static void EnsureCamera()
        {
            if (_rig == null || _camera == null)
            {
                _rig = new GameObject("@AiPastPhotoRig");
                UnityEngine.Object.DontDestroyOnLoad(_rig);
                _camera = _rig.AddComponent<Camera>();
                _camera.enabled = false;
                _camera.orthographic = true;
                _camera.depth = -110f;
                _camera.allowHDR = false;
                _camera.allowMSAA = false;
                _camera.useOcclusionCulling = false;
            }
        }

        private static int SanitizeMask(int mask)
        {
            int remove = (1 << LayerUi) | (1 << LayerCaptureWhitelist) | (1 << LayerCctvHidden) | (1 << LayerEvidenceRig);
            return mask == 0 ? ~remove : (mask & ~remove);
        }

        private static int ResolveRoomId(PosInfo aiPos, Server.Game.Area area)
        {
            int roomId = ServerTimelineMirror.RoomOf(aiPos);
            if (roomId == 0 && area.Data != null) roomId = area.Data.DataId;
            return roomId;
        }

        private static Room ResolveRoom(string prefabName)
        {
            if (string.IsNullOrEmpty(prefabName)) return null;
            var cache = GetRoomCache();
            if (cache != null && cache.TryGetValue(prefabName, out var cached) && cached != null) return cached;
            Room[] all = Resources.FindObjectsOfTypeAll<Room>();
            for (int i = 0; i < all.Length; i++)
            {
                Room room = all[i];
                if (room != null && room.name == prefabName) return room;
            }
            return null;
        }

        private static Dictionary<string, Room> GetRoomCache()
        {
            if (Managers.Map == null) return null;
            if (_roomCacheField == null)
                _roomCacheField = typeof(MapManager).GetField("_cache", BindingFlags.Instance | BindingFlags.NonPublic);
            return _roomCacheField != null ? _roomCacheField.GetValue(Managers.Map) as Dictionary<string, Room> : null;
        }

        private static void HideAllLiveRenderers(List<Renderer> hidden)
        {
            var pm = Managers.Player;
            if (pm != null)
            {
                HideRendererTree(pm.MyPlayer != null ? pm.MyPlayer.gameObject : null, hidden);
                foreach (var p in pm.Players.Values)
                    HideRendererTree(p != null ? p.gameObject : null, hidden);
            }
            var dm = Managers.Device;
            if (dm != null)
            {
                foreach (var dev in dm.Cache.Values)
                    HideRendererTree(dev != null ? dev.gameObject : null, hidden);
                foreach (var dev in dm.Temporary.Values)
                    HideRendererTree(dev != null ? dev.gameObject : null, hidden);
            }
        }

        private static void HideRendererTree(GameObject root, List<Renderer> hidden)
        {
            if (root == null) return;
            Renderer[] renderers = root.GetComponentsInChildren<Renderer>(true);
            for (int i = 0; i < renderers.Length; i++)
            {
                Renderer r = renderers[i];
                if (r == null || r.forceRenderingOff) continue;
                r.forceRenderingOff = true;
                hidden.Add(r);
            }
        }

        private static void RestoreHiddenRenderers(List<Renderer> hidden)
        {
            for (int i = 0; i < hidden.Count; i++)
                if (hidden[i] != null) hidden[i].forceRenderingOff = false;
            hidden.Clear();
        }

        private static void HideBubblesAndGuides(List<Renderer> hiddenBubbles)
        {
            var dm = Managers.Device;
            if (dm == null) return;
            foreach (var dev in dm.Cache.Values)
            {
                if (dev == null || dev.BubbleDetective == null) continue;
                Renderer[] renderers = dev.BubbleDetective.GetComponentsInChildren<Renderer>(false);
                for (int i = 0; i < renderers.Length; i++)
                {
                    Renderer r = renderers[i];
                    if (r == null || !r.enabled) continue;
                    r.enabled = false;
                    hiddenBubbles.Add(r);
                }
            }
            dm.SetDoorGuideVisible(false);
        }

        private static void RestoreBubblesAndGuides(List<Renderer> hiddenBubbles)
        {
            for (int i = 0; i < hiddenBubbles.Count; i++)
                if (hiddenBubbles[i] != null) hiddenBubbles[i].enabled = true;
            hiddenBubbles.Clear();
            if (Managers.Device != null) Managers.Device.SetDoorGuideVisible(GameplaySettings.ShowDoorGuide);
        }

        private static void SnapshotLights(List<LightState> states)
        {
            var pm = Managers.Player;
            if (pm == null) return;
            RememberLight(states, pm.MyPlayer);
            foreach (var p in pm.Players.Values) RememberLight(states, p);
        }

        private static void RememberLight(List<LightState> states, ClientPlayer p)
        {
            if (p == null) return;
            PlayerLight light = p.Light;
            if (light == null) return;
            for (int i = 0; i < states.Count; i++)
                if (ReferenceEquals(states[i].Light, light)) return;
            states.Add(new LightState
            {
                Light = light,
                Active = light.LightParent != null && light.LightParent.gameObject.activeSelf,
            });
        }

        private static void ApplyLights(List<LightState> states, GameObject globalLight, Vector3 lightOffset,
            Vector3 camPos, bool pastLit, PosInfo aiPos, int aiPlayerId)
        {
            for (int i = 0; i < states.Count; i++)
                if (states[i].Light != null) states[i].Light.SetLight(false);
            bool useGlobal = pastLit;
            if (!pastLit)
            {
                ClientPlayer aiClient = FindClientPlayer(aiPlayerId);
                if (aiClient != null && aiClient.Light != null)
                {
                    aiClient.Light.SetLight(true);
                    aiClient.Light.Aim(new Vector2(aiPos.X, aiPos.Y));
                    useGlobal = false;
                }
                else
                {
                    useGlobal = true; // 找不到 AI 本机角色对象时退回全局光，避免整张全黑。
                }
            }
            if (globalLight != null)
            {
                globalLight.transform.position = camPos + lightOffset;
                globalLight.SetActive(useGlobal);
            }
        }

        private static void RestoreLights(List<LightState> states, GameObject globalLight, Vector3 savedGlobalLocal, bool savedGlobalActive)
        {
            for (int i = 0; i < states.Count; i++)
            {
                LightState s = states[i];
                if (s.Light == null) continue;
                s.Light.SetLight(s.Active);
                if (s.Active) s.Light.Aim(null);
            }
            states.Clear();
            if (globalLight != null)
            {
                globalLight.transform.localPosition = savedGlobalLocal;
                globalLight.SetActive(savedGlobalActive);
            }
        }

        private static ClientPlayer FindClientPlayer(int playerId)
        {
            var pm = Managers.Player;
            if (pm == null) return null;
            if (pm.Players != null && pm.Players.TryGetValue(playerId, out var active) && active != null) return active;
            return pm.GetPlayerCache(playerId);
        }

        private static byte[] EncodeAdaptive(Texture2D tex)
        {
            int quality = 90;
            byte[] data = tex.EncodeToJPG(quality);
            if (data == null) return null;
            for (int i = 1; i < 4; i++)
            {
                if (data.Length <= TargetJpegBytes) break;
                if (quality <= 55) break;
                float ratio = (float)TargetJpegBytes / data.Length;
                int next = Mathf.Clamp(Mathf.RoundToInt(quality * Mathf.Pow(ratio, 0.55f)), 55, quality - 5);
                if (next >= quality) break;
                quality = next;
                data = tex.EncodeToJPG(quality);
                if (data == null) return null;
            }
            return data;
        }
    }
}
