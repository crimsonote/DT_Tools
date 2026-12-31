// 作用：实现断电不影响视野的运行时逻辑；不负责补丁挂载与配置声明。
using UnityEngine;

namespace DT_Tools.Features.IgnoreDarkness
{
    internal static class IgnoreDarknessLogic
    {
        public static void ApplyLights()
        {
            if (Managers.Game == null)
                return;

            try
            {
                Managers.Game.ApplyDarkness();
            }
            catch (global::System.Exception ex)
            {
                Log.Warn<IgnoreDarknessFeature>(ex, "ApplyDarkness 重应用失败");
            }
        }

        public static void ForceLit()
        {
            // 0.2.6 适配：DeviceBase.SetLight 已随光照管线重构移除，
            // 设备与房间照明由 RoomLights/MapManager.SetRoomPower 统一管理，
            // ApplyDarkness 被 Prefix 跳过后照明保持场景重建（Rebuild）时的点亮状态。
            Camera cam = Camera.main;
            if (cam != null)
            {
                FollowCamera follow = cam.GetComponent<FollowCamera>();
                if (follow != null)
                    follow.SetLight(active: true);
            }
        }
    }
}
