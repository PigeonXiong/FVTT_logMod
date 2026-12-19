# 导出文件格式

插件导出三种文件，都是 JSON（默认用 gzip 压缩为 `.json.gz`）：

| 文件 | `format` | `format_version` | 用途 |
|---|---|---|---|
| 整段记录 | `fvtt-logmod.session-record` | 1 | **主要导出**。一次记录的全部内容和全部行动标记 |
| 单条行动记录 | `fvtt-logmod.action-record` | 2 | 可选（设置中开启）。一个行动的独立文件 |
| 世界快照 | `fvtt-logmod.world-snapshot` | 1 | 仅 GM。整个世界的全部文档 |

所有文档数据都是 FVTT 的原始数据（`toObject()` 的结果），插件不做任何与规则相关的处理。字段名随核心版本而不同（例如聊天消息在 v11 是 `user`、`type`，在 v12 是 `author`、`style`），请按 `environment.core.generation` 区分。

Python 读取示例：

```python
import gzip, json
with gzip.open("logmod_session_xxx.json.gz", "rt", encoding="utf-8") as f:
    record = json.load(f)
```

## 0. 共同字段

| 字段 | 内容 |
|---|---|
| `exported_at` | 导出时间（ISO） |
| `exporter` | 导出者的用户 id、名字、角色等级（role）、是否 GM |
| `environment` | 核心版本（version、generation、build）、系统 id 与版本、世界 id、本插件版本、已启用模组列表 |
| `users` | 世界中所有用户的 id、名字、角色等级、颜色、绑定角色、是否在线。不含密码与权限 |
| `status_effects` | 系统定义的状态效果列表（`CONFIG.statusEffects`），这些定义在系统代码里，不在世界数据库里 |
| `export_options` | `compressed`：是否 gzip；`strip_inline_media`：是否把正文里内嵌的 base64 媒体替换成了占位符 `data:<类型>;base64,[omitted <长度> chars]` |

## 1. 整段记录 `fvtt-logmod.session-record`（format_version 1）

文件名：`logmod_session_<世界id>_<session_id>_<本地时间>.json.gz`

| 字段 | 内容 |
|---|---|
| `recording` | session_id、场景 id 与名字、状态（recording / frozen）、开始与中止时间、中止原因（user / scene_changed / scene_deleted / disabled / reload）、最后一个序号 `last_seq`、`restored_after_reload`（页面刷新后从浏览器存档恢复时非空：`saved_at` 存档时间、`was_recording` 刷新时是否正在记录） |
| `integrity` | `connection_gaps`：与服务器断开的区间 `{from_seq, to_seq}`，这期间的变化看不到；`complete`：没有断线、且不是在记录中途因刷新而恢复的 |
| `actions` | 标记好的行动，见 1.1 |
| `open_start` | 已标记起点但还没标记终点的消息 `{message_id, message_seq}`，没有则为 null |
| `context_messages` | 开启记录之前最近 N 条消息（N 在设置中调整），每条为 `{id, seq: null, data}` |
| `messages` | 记录期间新建的全部消息，按创建顺序。每条为 `{id, seq, deleted_seq, versions: [{seq, data}]}`：`seq` 是创建时的序号；每次修改追加一个版本；被删除的消息保留，`deleted_seq` 是删除时的序号 |
| `preexisting_messages_changed` | 开启记录之前就存在、但在记录期间被修改或删除的消息，格式同上，`seq` 为 null |
| `units` | 全部数据块的全部版本：`{块的键: [{seq, data}]}`。`seq` 为 0 的版本就是开启记录时的状态；之后每次内容有变化就追加一个完整版本；`data` 为 null 表示该块被删除或离开场景。块的键见第 3 节 |
| `timeline` | 全部事件，按序号排列（见第 4 节） |
| `referenced` | 效果（ActiveEffect）的 `origin` 指向、但不在场景里的文档，取导出时的状态。以 `.` 开头的相对地址（例如 PF1 的 `.Item.abc`）指向同一角色内部的物品，不再列出 |

### 1.1 行动标记 `actions`

跑团时在聊天消息上标记的起点和终点。插件只记录标记，不判断哪些变化属于这个行动。

| 字段 | 内容 |
|---|---|
| `index` | 第几个行动（从 1 开始） |
| `marked_at` | 标记终点的时间 |
| `note` | 备注（需在设置中开启）：`request_text`、`ruling_note`；否则为 null |
| `start_message_id`、`start_message_seq` | 起点消息及其创建序号 |
| `end_message_id`、`end_message_seq` | 终点消息及其创建序号 |
| `prev_message_id`、`next_message_id` | 起点前一条、终点后一条消息（没有则为 null） |
| `state_start_seq`、`state_end_seq` | 建议的状态边界，见 1.2 |

### 1.2 状态边界为什么往外多取

- `state_start_seq` 是“起点消息的**前一条**消息刚发出后”的序号；如果起点就是开启后的第一条消息，则为 0（开启时的状态）。
- `state_end_seq` 是“终点消息的**后一条**消息发出前”的序号；如果终点之后没有消息，则为最后一个序号。

原因：玩家在角色卡上点攻击或法术时，系统通常先扣除法术位、弹药等，再发出卡片，所以扣除发生在起点消息之前；GM 往往在伤害消息之后才点“应用伤害”，所以扣血发生在终点消息之后。边界之间的每一次变化都在 `timeline` 里（含操作者 `user`），由离线处理决定精确切分。

### 1.3 重建任意时刻的状态

```python
def state_at(record, k):
    """Every unit's latest version with seq <= k (None = absent)."""
    out = {}
    for key, versions in record["units"].items():
        current = None
        for v in versions:          # versions are in seq order
            if v["seq"] > k:
                break
            current = v["data"]
        if current is not None:
            out[key] = current
    return out
```

把结果按键的前缀分组（第 3 节），就得到与单条行动记录里 `state_start` 相同结构的快照。

## 2. 单条行动记录 `fvtt-logmod.action-record`（format_version 2）

文件名：`logmod_<世界id>_<本地时间>_<record_id>.json.gz`。需要在设置中开启“允许单独导出某个行动”。

| 字段 | 内容 |
|---|---|
| `record_id` | `<session_id>-<序号>` |
| `recording`、`integrity` | 同整段记录（`integrity` 只看本行动的窗口） |
| `anchors` | 同 1.1 中除 `index`、`marked_at`、`note` 以外的字段 |
| `note` | 同 1.1 |
| `context_messages` | 起点消息之前最近 N 条消息，每条为 `{id, seq, data}` |
| `messages` | 起点到终点（含两端）之间的所有消息，每条为 `{id, seq, deleted, data, history}`：`data` 是 `state_end_seq` 时刻的内容；修改过的消息用 `history` 列出各版本 |
| `next_message` | 终点之后的第一条消息（若有） |
| `state_start` | `state_start_seq` 时刻的完整快照（第 3 节） |
| `timeline` | `state_start_seq` 之后到 `state_end_seq` 的事件 |
| `unit_versions` | 同一区间内每个数据块的新版本 `{seq, unit, data}` |
| `referenced` | 同整段记录 |

与 format_version 1 的区别：去掉了 `state_end`。需要时用 `state_start` 加上 `unit_versions` 中 `seq ≤ state_end_seq` 的版本即可得到。

## 3. 数据块与状态快照

| 块的键 | 内容 |
|---|---|
| `scene` | 场景本体（不含 tokens、walls 等嵌入集合） |
| `token\|<tokenId>` | token（不含 delta） |
| `actor\|<actorUuid>` | 角色本体（不含 items、effects） |
| `item\|<actorUuid>\|<itemId>` | 物品（自带其 effects） |
| `effect\|<actorUuid>\|<effectId>` | 角色身上的效果 |
| `derived\|<actorUuid>` | 派生值 `{statuses, rollData}`：系统运行时算出的值（设置中可关闭） |
| `combat\|<combatId>` | 本场景（或未绑定场景）的战斗，含 combatants、round、turn |
| `template\|<templateId>` | 测量模板（例如范围法术的区域） |
| `targets\|<userId>` | 该用户当时选中的目标 token id 列表 |

`actorUuid`：关联 token 的角色是 `Actor.<id>`；未关联 token 的合成角色是 `Scene.<sid>.Token.<tid>.Actor.<id>`，其数据是原型角色叠加 token 的差异，即该 token 在游戏中实际显示的数据。

单条行动记录里的 `state_start` 已经按块分好组：

```text
{
  seq, scene, tokens: [...], token_actor: {tokenId: actorUuid},
  actors: [{uuid, root, items: [...], effects: [...], derived}],
  combats: [...], templates: [...], targets: {userId: [tokenId, ...]}
}
```

## 4. 序号 seq 与 timeline 事件

每个被观察到的变化（文档的创建、修改、删除，聊天消息，目标选择，断线与重连）都按本浏览器收到的顺序分配一个递增的序号。开启记录时的全量数据序号为 0。时间戳 `t` 只作参考：它是记录者电脑的本地时间。

```text
{seq, t, kind, doc, id | uuid, user, changes, actor, combat}
```

- `kind`：create、update、delete、target、untarget、socket-disconnect、socket-reconnect。
- `doc`：Actor、Item、ActiveEffect、Token、MeasuredTemplate、Combat、Combatant、Scene、ChatMessage。
- `user`：执行该操作的用户 id。
- `changes`：FVTT 钩子给出的修改内容（只含改动的字段），便于阅读；精确数据以数据块的版本为准。
- `actor`：物品或效果所属角色的 uuid。

## 5. 骰子在哪里

核心的掷骰结果在消息的 `rolls` 字段（每项是一个序列化的 Roll，`terms[].results[]` 里是每颗骰的点数，被弃掉的骰带 `discarded` 或 `active: false`）。当公式被化简成一个数字时（例如 `floor(1.5*(12d6+36))`），骰子在 Roll 顶层的 `dice` 里。有些系统把骰子放在自己的 flags 里，`rolls` 为空，例如：

- PF1：`flags.pf1.metadata.rolls.attacks[].attack`、`.critConfirm`、`.damage[]`、`.critDamage[]` 等，同样是序列化的 Roll，修正项带标签（例如 `6[力量]`）。

GM 手输的算式（例如 `/r 26 + 30 + 27 - 15`）也会以 Roll 的形式出现，但没有骰子。插件照原样保存，解析时请按系统查找。

## 6. 世界快照 `fvtt-logmod.world-snapshot`（format_version 1）

文件名：`logmod_world_<世界id>_<本地时间>.json.gz`（仅 GM 可导出）

| 字段 | 内容 |
|---|---|
| `world` | 世界的元数据（world.json 的内容） |
| `settings` | 世界级设置。键名像密钥的（api key、secret、password、access token 等）其值替换为 `[REDACTED]` |
| `collections` | 世界中的全部文档，按类型分组：Actor、Item、Scene（含 tokens、walls、lights 等全部嵌入数据）、JournalEntry、RollTable、Cards、Macro、Playlist、Combat、Folder、ChatMessage 等 |
| `packs` | 合集包。世界自带的合集包 `mode: "full"`，含全部文档；系统和模组的合集包默认 `mode: "index"`，只含索引（设置中可改为全部导出） |

图片、音频等媒体文件不下载，文档中只保留其路径；正文里以 base64 内嵌的媒体默认替换为占位符（见 `export_options`）。
