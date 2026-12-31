// 作用：在房主 Unity 客户端为合成 AI 离屏渲染侦探阶段当前视野的照片；不提供 HTTP、不改房主相机与输入。
using System;
using System.Collections.Generic;
using System.Reflection;
using DT_Tools.Core;
using Protocol;
using UnityEngine;
using AiPlayer = Server.Game.Player;
using ClientPlayer = global::Player;
using ServerAreaManager = Server.Game.AreaManager;
using ServerTimelineMirror = Server.Game.TimelineMirror;

namespace DT_Tools.Game.AiPlayers
{
    /// <summary>
    /// 当前视野真实抓拍（阶段 1：仅 Detective 存活、当前时刻 RecordTime=0，不做过去视与伪造）。
    /// 复用房主客户端当前场景：独立离屏相机 + 800x600 RenderTexture，cullingMask 去掉 UI 层；
    /// 暂时对齐目标 AI 的房间显隐、全局光/角色光、侦探气泡与门引导，全部在 finally 中恢复。
    /// 风险：URP 下同步 Camera.Render() 的具体表现未经实机验证；若输出异常，需改为启用相机等一帧的协程实现。
    /// 风险：新建相机未启用 URP 后处理；输出色调可能与真实客户端手动拍照略有差异，需实机校准。
    /// </summary>
    internal static class AiPhotoCapture
    {
        public const int PhotoWidth = 800;
        public const int PhotoHeight = 600;
        public const int MaxJpegBytes = 163840;
        private const int TargetJpegBytes = 112640;
        private const int LayerUi = 5;
        private const int LayerCaptureWhitelist = 19;
        private const int LayerCctvHidden = 28;
        private const int LayerEvidenceRig = 30;

        private static GameObject _rig;
        private static Camera _camera;
        private static FieldInfo _roomCacheField;

        private sealed class LightState
        {
            public PlayerLight Light;
            public bool Active;
        }

        /// <summary>
        /// 用目标 AI 公开位置处的独立正交相机渲染房主当前场景，输出 800x600 JPEG（≤160KB）。
        /// Pos 取取景中心世界坐标；Room 按客户端 PhotoManager.RoomAt 同口径（TimelineMirror.RoomOf）计算。
        /// </summary>
        public static bool TryCapture(AiPlayer ai, out byte[] jpeg, out AiPoint pos, out int roomId, out string error)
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
            if (Managers.Game == null || Managers.Game.State != EGameState.Detective)
            {
                error = "当前不是侦探阶段";
                return false;
            }
            if (Managers.Player == null || Managers.Device == null || Managers.Map == null)
            {
                error = "房主客户端场景尚未就绪";
                return false;
            }
            if (Managers.Timeline != null && Managers.Timeline.IsPast)
            {
                error = "房主客户端正在查看过去视，无法采集当前视野";
                return false;
            }
            if (Managers.Photo != null && Managers.Photo.IsCapturing)
            {
                error = "房主客户端正在拍照，请稍后再试";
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
            GameObject globalLight = null;
            Vector3 savedGlobalLocal = Vector3.zero;
            bool savedGlobalActive = false;
            Vector3 lightOffset = new Vector3(0f, 90f, 50f);
            bool switchedRoom = false;
            bool bubblesChanged = false;

            try
            {
                EnsureCamera();
                cam = _camera;

                // 相机：正交、800x600、去掉 UI/拍照白名单/CCTV 隐藏层；不改主相机。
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

                // 1) 房间显隐：只切 Room.Spawn/Despawn 的 alpha，不调用 MapManager.ChangeRoom（避免环境音/特效副作用）。
                if (targetRoom != hostRoom)
                {
                    switchedRoom = true;
                    if (hostRoom != null) hostRoom.Despawn();
                    targetRoom.Spawn();
                }

                // 2) 存活 AI 的合法视角看不到幽灵/旁观者；房主若处于幽灵视角本机 Players 会包含他们，抓拍时隐藏其渲染。
                HideInvisibleActors(hiddenRenderers);

                // 3) 侦探气泡/门引导与真实客户端拍照一致：抓拍期间隐藏。
                bubblesChanged = true;
                HideBubblesAndGuides(hiddenBubbles);

                // 4) 光照对齐：按 AI 所在区域的公开 IsLight 配置，GlobalLight 移到虚拟相机位置。
                bool areaLit = area.IsLight;
                FollowCamera follow = main != null ? main.GetComponent<FollowCamera>() : null;
                globalLight = follow != null ? follow.GlobalLight : null;
                if (globalLight != null)
                {
                    savedGlobalLocal = globalLight.transform.localPosition;
                    savedGlobalActive = globalLight.activeSelf;
                    if (main != null)
                        lightOffset = globalLight.transform.position - main.transform.position;
                }
                SnapshotLights(lightStates);
                ApplyLights(lightStates, globalLight, lightOffset, camPos, areaLit, aiPos, ai.PublicInfo.PlayerId);

                // 5) 离屏渲染到 800x600 RT，同步取像素（URP 行为需实机验证）。
                rt = RenderTexture.GetTemporary(PhotoWidth, PhotoHeight, 24, RenderTextureFormat.ARGB32, RenderTextureReadWrite.sRGB);
                rt.name = "AiPhotoCapture";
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
                error = "抓拍渲染失败：" + ex.Message;
                Log.Warn("AiPlayer", ex, "AI 当前视野抓拍渲染失败");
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
                if (string.IsNullOrEmpty(error)) error = "抓拍渲染未产出图像";
                // URP 下同步 Camera.Render() 是已知未验证点；失败必须留痕，便于定位是门禁还是渲染。
                Log.Warn<AiPlayersConfig>($"AI 当前视野抓拍失败：{error}");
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

        private static void EnsureCamera()
        {
            if (_rig == null || _camera == null)
            {
                _rig = new GameObject("@AiPhotoCaptureRig");
                UnityEngine.Object.DontDestroyOnLoad(_rig);
                _camera = _rig.AddComponent<Camera>();
                _camera.enabled = false;
                _camera.orthographic = true;
                _camera.depth = -100f;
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

        private static void HideInvisibleActors(List<Renderer> hidden)
        {
            var pm = Managers.Player;
            if (pm == null) return;
            ClientPlayer me = pm.MyPlayer;
            if (me != null && (!Managers.Game.IsAlive || me.IsGhostView() || me.IsSpectator))
                HideRendererTree(me.gameObject, hidden);
            foreach (var p in pm.Players.Values)
            {
                if (p == null || p == me) continue;
                if (p.IsGhostView() || p.IsSpectator) HideRendererTree(p.gameObject, hidden);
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
            {
                if (hidden[i] != null) hidden[i].forceRenderingOff = false;
            }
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
            {
                if (hiddenBubbles[i] != null) hiddenBubbles[i].enabled = true;
            }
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
            Vector3 camPos, bool areaLit, PosInfo aiPos, int aiPlayerId)
        {
            for (int i = 0; i < states.Count; i++)
                if (states[i].Light != null) states[i].Light.SetLight(false);

            bool useGlobal = areaLit;
            if (!areaLit)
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
                    // 找不到 AI 的本机角色对象时退回全局光，避免整张全黑；这是近似表现。
                    useGlobal = true;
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
