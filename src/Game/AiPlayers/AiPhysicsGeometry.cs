// 作用：统一 AI 玩家在 Physics2D 中使用的碰撞盒、碰撞层与阻挡判定；不执行移动、寻路或交互。
using UnityEngine;

namespace DT_Tools.Game.AiPlayers
{
    internal static class AiPhysicsGeometry
    {
        // 总膨胀量，均分到碰撞盒两侧，抵消接触边界与刚体离散步进的数值误差。
        public const float ObstacleMargin = 4f;

        public static bool TryGetFootprint(global::Player player,
            out Vector2 offset, out Vector2 size)
        {
            offset = Vector2.zero;
            size = Vector2.zero;
            if (player?.Collider == null) return false;
            Bounds bounds = player.Collider.bounds;
            Vector3 position = player.transform.position;
            offset = new Vector2(bounds.center.x - position.x, bounds.center.y - position.y);
            size = Expand(new Vector2(bounds.size.x, bounds.size.y));
            return size.x > 0f && size.y > 0f;
        }

        public static Vector2 Expand(Vector2 size)
        {
            return new Vector2(
                Mathf.Max(2f, size.x + ObstacleMargin),
                Mathf.Max(2f, size.y + ObstacleMargin));
        }

        public static int CollisionMask(global::Player player)
        {
            if (player?.Collider == null) return Physics2D.DefaultRaycastLayers;
            return Physics2D.GetLayerCollisionMask(player.gameObject.layer) |
                   Physics2D.GetLayerCollisionMask(player.Collider.gameObject.layer);
        }

        public static bool IsBlocking(Collider2D collider)
        {
            if (collider == null || collider.isTrigger || !collider.enabled) return false;
            return collider.GetComponentInParent<global::Player>() == null;
        }
    }
}
