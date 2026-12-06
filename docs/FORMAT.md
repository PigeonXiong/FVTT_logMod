# 导出文件格式（format_version 1）

插件导出两种文件，都是 JSON（默认用 gzip 压缩为 `.json.gz`）。所有文档数据都是 FVTT 的原始数据（`toObject()` 的结果），插件不做任何与规则相关的处理。字段名随核心版本而不同（例如聊天消息在 v11 是 `user`、`type`，在 v12 是 `author`、`style`），请按 `environment.core.generation` 区分。

Python 读取示例：

```python
import gzip, json
with gzip.open("logmod_xxx.json.gz", "rt", encoding="utf-8") as f:
    record = json.load(f)
```

## 1. 行动记录 `fvtt-logmod.action-record`

文件名：`logmod_<世界id>_<本地时间>_<record_id>.json.gz`

| 字段 | 内容 |
|---|---|
| `record_id` | `<session_id>-<序号>`。同一次记录中导出的第几条 |
| `exporter` | 导出者的用户 id、名字、角色等级（role）、是否 GM |
| `environment` | 核心版本（version、generation、build）、系统 id 与版本、世界 id、本插件版本、已启用模组列表 |
| `recording` | 本次记录的 session_id、场景 id 与名字、状态（recording / frozen）、开始与中止时间、中止原因（user / scene_changed / scene_deleted / disabled）、最后一个序号 |
| `anchors` | 起点与终点消息的 id 和序号、起点前一条和终点后一条消息的 id、两个状态快照所在的序号（见下） |
| `integrity` | `connection_gaps`：记录期间与服务器断开的区间（这期间的变化看不到）；`complete`：窗口内是否没有断线 |
| `note` | 导出时填写的备注（需在设置中开启）：`request_text`、`ruling_note`；否则为 null |
| `users` | 世界中所有用户的 id、名字、角色等级、颜色、绑定角色、是否在线。不含密码与权限 |
| `context_messages` | 起点消息之前最近 N 条消息（N 在设置中调整），每条为 `{id, seq, data}`。`seq` 为 null 表示该消息在开启记录之前就已存在 |
| `messages` | 起点到终点（含两端）之间的所有消息，按创建顺序。每条为 `{id, seq, deleted, data, history}`：`data` 是终点状态时刻的消息内容；被删除的消息也保留，`deleted` 为 true；消息被修改过时，`history` 列出每个版本 |
| `next_message` | 终点之后的第一条消息（若有），便于判断边界 |
| `state_start` | 起点状态快照（见第 3 节） |
| `state_end` | 终点状态快照 |
| `timeline` | 两个快照之间的所有事件，按序号排列（见第 4 节） |
| `unit_versions` | 两个快照之间，每个数据块的每个新版本 `{seq, unit, data}`。`data` 为 null 表示该块被删除或离开场景 |
| `referenced` | 快照中效果（ActiveEffect）的 `origin` 指向、但不在场景里的文档（例如场外施法者的法术），取导出时的状态。以 `.` 开头的相对地址（例如 PF1 的 `.Item.abc`）指向同一角色内部的物品，已在快照中，不再列出 |
| `status_effects` | 系统定义的状态效果列表（`CONFIG.statusEffects`），这些定义在系统代码里，不在世界数据库里 |

### 状态边界为什么往外多取

- `state_start` 是“起点消息的**前一条**消息刚发出后”的状态；如果起点就是开启后的第一条消息，则是开启时的状态（序号 0）。
- `state_end` 是“终点消息的**后一条**消息发出前”的状态；如果终点之后还没有消息，则是导出时（或中止时）的状态。

原因：玩家在角色卡上点攻击或法术时，系统通常先扣除法术位、弹药等，再发出卡片，所以扣除发生在起点消息之前；GM 往往在伤害消息之后才点“应用伤害”，所以扣血发生在终点消息之后。插件不猜测这些修改属于哪个行动，而是把边界放宽，并在 `timeline` 和 `unit_versions` 中给出中间的每一次变化（含操作者 `user`），由离线清洗决定精确切分。

### 骰子在哪里

核心的掷骰结果在消息的 `rolls` 字段（每项是一个序列化的 Roll，`terms[].results[]` 里是每颗骰的点数，被弃掉的骰带 `discarded` 或 `active: false`）。但有些系统把骰子放在自己的 flags 里，`rolls` 为空，例如：

- PF1：`flags.pf1.metadata.rolls.attacks[].attack`、`.damage[]` 等，同样是序列化的 Roll。

插件照原样保存，解析时请按系统查找。

## 2. 序号 seq

每个被观察到的变化（文档的创建、修改、删除，聊天消息，目标选择，断线与重连）都按本浏览器收到的顺序分配一个递增的序号。开启记录时的全量数据序号为 0。时间戳 `t` 只作参考：它是记录者电脑的本地时间。

## 3. 状态快照

```text
{
  seq,                 // 快照对应的序号
  scene,               // 场景本体（不含 tokens、walls 等嵌入集合）
  tokens: [...],       // 场景中每个 token 的原始数据（不含 delta）
  token_actor: {tokenId: actorUuid},
  actors: [            // 场景中 token 对应的角色
    {
      uuid,            // 关联 token：Actor.<id>；未关联 token：Scene.<sid>.Token.<tid>.Actor.<id>
      root,            // 角色本体（不含 items、effects）
      items: [...],    // 物品（每个物品自带其 effects）
      effects: [...],  // 角色身上的效果
      derived          // {statuses, rollData}：系统运行时算出的值（设置中可关闭）
    }
  ],
  combats: [...],      // 本场景（或未绑定场景）的战斗，含 combatants、round、turn
  templates: [...],    // 场景中的测量模板（例如范围法术的区域）
  targets: {userId: [tokenId, ...]}   // 每个用户当时选中的目标
}
```

未关联 token 的 `root`、`items`、`effects` 取自合成角色（原型角色叠加 token 的差异），即该 token 在游戏中实际显示的数据。

### 从 unit_versions 重建任意时刻的状态

数据块（unit）的键：

| 键 | 内容 |
|---|---|
| `scene` | 场景本体 |
| `token\|<tokenId>` | token |
| `actor\|<actorUuid>` | 角色本体 |
| `item\|<actorUuid>\|<itemId>` | 物品 |
| `effect\|<actorUuid>\|<effectId>` | 角色身上的效果 |
| `derived\|<actorUuid>` | 派生值 |
| `combat\|<combatId>` | 战斗 |
| `template\|<templateId>` | 测量模板 |
| `targets\|<userId>` | 用户目标 |

序号 k 时刻的状态 = 从 `state_start` 出发，依次应用 `unit_versions` 中 `seq ≤ k` 的版本（同一个块取最后一个；`data` 为 null 表示删除）。每个版本都是完整数据，不是差异。

## 4. timeline 事件

```text
{seq, t, kind, doc, id | uuid, user, changes, actor, combat}
```

- `kind`：create、update、delete、target、untarget、socket-disconnect、socket-reconnect。
- `doc`：Actor、Item、ActiveEffect、Token、MeasuredTemplate、Combat、Combatant、Scene、ChatMessage。
- `user`：执行该操作的用户 id。
- `changes`：FVTT 钩子给出的修改内容（只含改动的字段），便于阅读；精确数据以 `unit_versions` 为准。
- `actor`：物品或效果所属角色的 uuid。

## 5. 世界快照 `fvtt-logmod.world-snapshot`

文件名：`logmod_world_<世界id>_<本地时间>.json.gz`（仅 GM 可导出）

| 字段 | 内容 |
|---|---|
| `environment`、`exporter`、`users`、`status_effects` | 同行动记录 |
| `world` | 世界的元数据（world.json 的内容） |
| `settings` | 世界级设置。键名像密钥的（api key、secret、password、token 等）其值替换为 `[REDACTED]` |
| `collections` | 世界中的全部文档，按类型分组：Actor、Item、Scene（含 tokens、walls、lights 等全部嵌入数据）、JournalEntry、RollTable、Cards、Macro、Playlist、Combat、Folder、ChatMessage 等 |
| `packs` | 合集包。世界自带的合集包 `mode: "full"`，含全部文档；系统和模组的合集包默认 `mode: "index"`，只含索引（设置中可改为全部导出） |

图片、音频等媒体文件不下载，文档中只保留其路径。
