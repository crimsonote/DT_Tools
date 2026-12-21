# 外部配置 API

外部模组通过 `DT_Tools.Api.ExternalConfig` 注册配置段与标签，不再反射 BepInEx 的私有条目表或手写标签位。

## 入口

```csharp
ExternalHandle Register(ExternalModDescriptor descriptor);
ExternalHandle Attach(ExternalHandle handle, ConfigFile file);
ConfigEntry<T> Bind<T>(ExternalHandle handle, string section, string key,
    T defaultValue, string description = null, AcceptableValueBase acceptable = null);
FeatureTag DeclareTag(ExternalHandle handle, string key, string group,
    string label, string description);
bool TryGetTag(string key, out FeatureTag tag);
void Unregister(ExternalHandle handle);
```

- 外部模组通过反射调用，保持零编译依赖；DT 未安装时回退到自己的 cfg。
- `Bind` / `DeclareTag` / `TryGetTag` 同步；`Attach` / `Unregister` 异步，写入操作排队到主线程。

## 标签

- 位从 **空余位自动分配**：从 bit 0 起找第一个 `(AllBits & bit) == 0`，不设固定起点。
- 已存在的标签位（包括旧式反射写入的）都在 `AllBits` 里，会被自动跳过。
- 外部模组不得持久化位号：分配结果取决于注册顺序，重启后可能变化；每次启动用 `TryGetTag` 重新查询。
- 外部段默认归入「外部程序」分组（`tag.group.external`），每个模组的标签键默认是模组 Id。
- `DeclareTag` 幂等：同 key 返回原位。

## 线程

| 操作 | 线程 |
| --- | --- |
| `Register` / `DeclareTag` / `TryGetTag` | 任意线程（内存表，内部加锁） |
| `Bind` | 主线程（写 `Engine.Config`） |
| `Attach` / `Unregister` | 任意线程，内部 `CoroutineHost.Post` 回主线程 |
| 配置页读取 | HTTP 线程只读快照 |

## 兼容

- DT 旧版本没有该 API：外部探测失败后走原有反射路径。
- 同一 modId 不要同时走两条路径写同一条目。
- DT 的 `Save` / `Export` 需要过滤外部段，避免孤儿段。
