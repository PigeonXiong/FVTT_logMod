# TRPG Action Logger（行动记录）

Foundry VTT 模组，为研究数据集记录跑团中每个行动前后的原始数据：场景内角色与 token 的状态、期间的每一次变化，以及包含掷骰结果的聊天记录。模组只记录、不处理，适用于任何规则系统。

[English summary below](#english)

- 兼容：Foundry VTT v11 – v12（在 v12 build 343 上验证）。v13 及以后不支持。
- 记录在各人自己的浏览器里进行，文件由浏览器直接下载，**不在服务器上写入任何文件**。
- GM 和玩家都能使用，各自开启、各自导出，互不影响。

## 安装

在 FVTT 的“附加模组 → 安装模组”底部，粘贴清单地址：

```
https://github.com/PigeonXiong/FVTT_logMod/releases/latest/download/module.json
```

安装后在世界里“管理模组”中启用。

## 使用

左侧控件栏（角色、标尺那一列）会多出一个“行动记录”图标。没有打开场景时，这一列为灰色、不能点击。

| 按钮 | 作用 |
|---|---|
| 保存世界状态（仅 GM） | 开团时用。把世界里的全部文档、世界设置、合集包导出为一个文件。图片、音频等不下载，只保留路径 |
| 开启记录 | 一般在战斗开始时点。在内存里记录**你当前所在场景**的初始状态，以及之后的每一次变化和所有聊天消息。开启时不产生文件 |
| 中止记录 | 一般在战斗结束时点。切换到其他场景会自动中止。中止后缓存**冻结但不清空**，仍可继续导出 |
| 清空记录缓存 | 中止后出现。下次开启记录或刷新页面时也会清空 |

记录中，图标右上角有红点；中止后变为蓝点。鼠标停在第一个子图标上可以看到缓存大小。开启和中止时，聊天里会出现一条只发给你自己的私聊提示。

导出一个行动：

1. 在行动开始的那条聊天消息上右键，选“行动记录：设为起点”（消息左侧出现橙色标记）。
2. 在行动结束的那条消息上右键，选“行动记录：设为终点并导出”。浏览器会下载一个 `.json.gz` 文件。

起点和终点只能选**开启记录之后**发出的消息，因为在那之前的状态没有记录。终点可以晚点再选，例如等 GM 把伤害应用到角色上之后，只要在缓存清空之前即可。

## 设置

所有设置都只对你自己生效，GM 和玩家都能在“配置设置 → 模组设置”里看到和修改。

| 设置 | 默认 | 说明 |
|---|---|---|
| 启用行动记录 | 开 | 关闭后按钮和右键菜单都隐藏 |
| 起点前附带的消息条数（N） | 30 | 范围 20–200 |
| 记录派生数值 | 开 | 每个角色的 `getRollData()` 与状态列表 |
| 导出时填写备注 | 关 | 导出前可填写口头说出的请求原文与 GM 裁定 |
| 压缩下载文件 | 开 | `.json.gz` |
| 内存提醒阈值 | 300 MB | |
| 世界快照包含全部合集包内容 | 关 | 默认只导出世界自带合集包的全部内容 |

## 记录了什么

导出文件的完整格式见 [docs/FORMAT.md](docs/FORMAT.md)。简要来说，每个行动文件包含：

- 起点前 N 条消息作为上下文，起点到终点的全部消息（含被删除的消息和修改历史，含每颗骰子的结果）；
- 起点和终点两个时刻的完整状态：场景、token、角色（含物品和效果）、派生数值、战斗（轮次、先攻）、测量模板、每个用户选中的目标；
- 两个时刻之间每一次变化的事件与完整数据，标明是谁做的；
- 核心、系统、模组版本，以及系统定义的状态效果列表。

为了不漏掉“先扣资源再发卡片”和“发完伤害再扣血”这类修改，两个状态快照的边界会各往外多取一条消息，中间的变化全部附上，精确切分留给离线处理。

## 隐私

FVTT 会把世界中的全部数据发给每个连接的浏览器，界面只是按权限隐藏。因此**玩家导出的文件和 GM 的一样完整**，包括别人的私聊、暗骰和怪物数据。开启记录的提示只私聊给记录者本人，其他人看不到，请在征得同桌玩家同意后使用。

- 不读取、不导出用户密码。
- 世界快照中，键名像密钥的世界设置（api key、secret、password、token 等）会被替换为 `[REDACTED]`。

## 已知限制

- 刷新页面会丢失缓存（包括已冻结的）。
- 与服务器断开期间的变化看不到，导出文件的 `integrity` 字段会标出。
- 只记录开启者当前场景中的 token 及其角色；不在场景里的角色只在被效果引用时，以导出时的状态附上。

## 开发

本地调试时，把仓库目录链接到 FVTT 的模组目录（PowerShell）：

```powershell
New-Item -ItemType Junction -Path "$env:LOCALAPPDATA\FoundryVTT\Data\modules\fvtt-logmod" -Target "<仓库路径>"
```

打包（生成 `dist/module.zip` 与 `dist/module.json`）：

```powershell
python tools/build.py
```

发布：修改 `module.json` 中的 `version`，提交后推送同名标签（例如 `v0.1.0`），GitHub Actions 会自动打包并创建 Release。

## License

MIT

---

<a id="english"></a>

## English

A Foundry VTT module that records raw, system-agnostic data around player actions for research datasets. It never interprets rules.

- Compatible with Foundry VTT v11–v12 (verified on v12 build 343).
- Manifest: `https://github.com/PigeonXiong/FVTT_logMod/releases/latest/download/module.json`
- Recording runs in each user's own browser and files are downloaded by the browser; nothing is written on the server.

Usage: a new "Action Logger" group appears in the left-side scene controls.

- **Save world state** (GM only) exports every world document, world settings and compendium contents (world packs in full, other packs as indexes). Media files are referenced by path, not downloaded.
- **Start recording** keeps the current scene's state and every later change and chat message in memory.
- **Stop recording**, or leaving the scene, freezes the buffer; frozen data can still be exported until you start again, clear it, or reload.
- To export an action, right-click its first chat message → "Action Logger: set as start", then right-click its last message → "Action Logger: set as end and export".

Each file contains the context messages, all messages in the window (with dice results, edits and deletions), full state snapshots at both boundaries (tokens, actors with items and effects, derived roll data, combat, templates, user targets), and every change in between with the acting user. See [docs/FORMAT.md](docs/FORMAT.md) (Chinese) for the full format.

Privacy: Foundry sends all world data to every connected client and only hides it in the UI, so a player's export is as complete as the GM's, including whispers and blind rolls. Get your table's consent: the start/stop notice is whispered to the recording user only, so others are not told. All settings are per user and visible to GMs and players. Passwords are never read; secret-looking world settings are redacted in the world snapshot.
