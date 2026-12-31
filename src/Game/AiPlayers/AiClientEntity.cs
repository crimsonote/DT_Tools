// 作用：为 AI 玩家维护原版客户端 Player 实体并驱动其物理移动；不处理意图队列、观察面与协议。
using System;
using DT_Tools.Core;
using UnityEngine;

namespace DT_Tools.Game.AiPlayers
{
    /// <summary>
    /// AI 客户端实体的最小实现。
    ///
    /// 依据（反编译 beta26452239，版本口径见 ai-player 调查文档）：
    ///   · 原版客户端玩家由 Managers.Resource.Instantiate("Player") 创建，预制体自带
    ///     BoxCollider2D 与 Rigidbody2D（Assembly-CSharp.decompiled.cs:38304、:13044、:1831-1840）。
    ///   · 普通 Player 不带本地输入与 UpdateMovePacket（那是 MyPlayer 的逻辑），
    ///     因此 C_MOVE 仍由 AiRuntime 统一发送，不存在第二条发包路径。
    ///   · Physics2D 世界在场景内共享，不需要为每个 AI 复制物理数据。
    /// </summary>
    internal static class AiClientEntity
    {
        private static Transform _root;

        private static Transform Root()
        {
            // Unity 的 == 重载会把已销毁对象判为 null，场景卸载后自动重建。
            if (_root != null) return _root;
            var go = new GameObject("@AiPlayers");
            _root = go.transform;
            return _root;
        }

        public static bool TryCreate(AiHandle handle, out string error)
        {
            error = null;
            if (handle == null) { error = "句柄为空"; return false; }
            if (handle.ClientEntity != null) return true;
            if (!AiPlayersConfig.UseClientEntity) { error = "客户端实体未启用"; return false; }
            if (handle.Player?.PublicInfo == null) { error = "服务端玩家公开信息为空"; return false; }

            GameObject go = null;
            try
            {
                go = Managers.Resource.Instantiate("Player", Root());
                if (go == null) { error = "加载原版 Player 预制体失败"; return false; }
                go.name = $"AiPlayer_{handle.AiId}";
                var entity = Util.GetOrAddComponent<global::Player>(go);
                // InitBase.Awake 已经调用过 Init，这里只校验初始化后的关键组件。
                if (entity.Rigidbody == null || entity.Collider == null)
                {
                    error = "Player 实体缺少 Rigidbody2D 或碰撞体";
                    return false;
                }
                entity.SetInfo(handle.Player.PublicInfo);
                var rb = entity.Rigidbody;
                // 重要：普通 Player 的 PhysicsCollider 默认是 trigger，且 Player.UpdateMove
                // 会按 TargetPos 直接改 transform.position，绕过物理碰撞。这里恢复成
                // MyPlayer 同款非 trigger 碰撞体，并禁用 Player 的客户端插值逻辑，
                // 只保留 Rigidbody2D 物理和碰撞体；位置由运行时物理驱动。
                entity.Collider.isTrigger = false;
                rb.bodyType = RigidbodyType2D.Dynamic;
                // 原版 Player 由脚本直接写 transform，预制体允许冻结 X/Y 位置；不清除时
                // Dynamic 刚体会保留约束，linearVelocity 看似生效但物理位置始终不动。
                rb.constraints = RigidbodyConstraints2D.FreezeRotation;
                rb.gravityScale = 0f;
                rb.freezeRotation = true;
                rb.simulated = true;
                rb.linearVelocity = Vector2.zero;
                rb.angularVelocity = 0f;
                rb.WakeUp();
                if (rb.collisionDetectionMode == CollisionDetectionMode2D.Discrete)
                    rb.collisionDetectionMode = CollisionDetectionMode2D.Continuous;
                rb.interpolation = RigidbodyInterpolation2D.None;
                entity.enabled = false;
                handle.ClientEntity = entity;
                // 显示层交给房主端/其他客户端原版 PlayerManager 的远程 Player 镜像：
                // 它按 S_MOVE/S_MODIFY_PLAYER 播放原版走路和状态动画。这里的本地实体
                // 只作为物理碰撞/位置计算替身，关闭全部 Renderer（不动碰撞体与刚体）。
                int hiddenRenderers = 0;
                foreach (var renderer in go.GetComponentsInChildren<Renderer>(true))
                {
                    if (renderer == null || !renderer.enabled) continue;
                    renderer.enabled = false;
                    hiddenRenderers++;
                }
                // NameTag/LobbyStateImage（红叉/对勾）是世界空间 Canvas UI，不走 Renderer；
                // 必须直接关闭该实体的 UIGroup，否则隐藏物理替身仍会多出一个红叉。
                int hiddenUi = 0;
                if (entity.UIGroup != null && entity.UIGroup.gameObject.activeSelf)
                {
                    entity.UIGroup.gameObject.SetActive(false);
                    hiddenUi++;
                }
                if (entity.NameTag != null && entity.NameTag.gameObject.activeSelf)
                {
                    entity.NameTag.gameObject.SetActive(false);
                    hiddenUi++;
                }
                Log.Info<AiPlayersConfig>(
                    $"AI「{handle.AiId}」隐藏渲染的物理实体已创建（显示由原版远程 Player 镜像负责）：" +
                    $"layer={LayerMask.LayerToName(entity.Collider.gameObject.layer)} 已关渲染器={hiddenRenderers} 已关UI={hiddenUi} " +
                    $"trigger={entity.Collider.isTrigger} mask=0x{Physics2D.GetLayerCollisionMask(entity.Collider.gameObject.layer):X} " +
                    $"body={rb.bodyType} constraints={rb.constraints} simulated={rb.simulated}");
                return true;
            }
            catch (Exception ex)
            {
                Log.Warn<AiPlayersConfig>(ex, $"创建 AI 客户端实体「{handle.AiId}」失败");
                error = ex.Message;
                return false;
            }
            finally
            {
                // 失败时不留下半初始化的实体，避免它在场景里被物理或其他系统驱动。
                if (error != null && go != null) UnityEngine.Object.Destroy(go);
            }
        }

        public static void Destroy(AiHandle handle)
        {
            var entity = handle?.ClientEntity;
            if (handle != null) handle.ClientEntity = null;
            if (entity == null) return;
            try
            {
                UnityEngine.Object.Destroy(entity.gameObject);
            }
            catch (Exception ex)
            {
                Log.Warn<AiPlayersConfig>(ex, $"销毁 AI 客户端实体「{handle?.AiId}」失败");
            }
        }

        /// <summary>把实体位置对齐到服务端公开位置（出生、传送、阶段切换后使用）。</summary>
        public static void SyncFromServer(AiHandle handle)
        {
            var entity = handle?.ClientEntity;
            var pos = handle?.Player?.PublicInfo?.Pos;
            if (entity == null || pos == null) return;
            var rb = entity.Rigidbody;
            if (rb != null)
            {
                rb.linearVelocity = Vector2.zero;
                rb.position = new Vector2(pos.X, pos.Y);
            }
            float z = entity.transform.position.z;
            entity.transform.position = new Vector3(pos.X, pos.Y, z);
            Physics2D.SyncTransforms();
        }
    }
}
