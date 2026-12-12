<p align="center">
  <img src="assets/icon.png" width="112" height="112" alt="双鲸鱼娘脑电波直连的 DSH 会话工作台图标">
</p>

<h1 align="center">DSH 会话工作台</h1>

<p align="center">管理和搜索 DeepSeek Harness 会话，让 Agent 在项目间分工、通信和移交任务。</p>

<p align="center">
  <a href="https://github.com/MindCastlePlayground/dsh-session-workbench/releases">下载安装包</a> ·
  <a href="#agent-工具">Agent 工具</a> ·
  <a href="#从源码构建">从源码构建</a>
</p>

## 功能

- **[会话压缩与原文召回](#会话压缩与原文召回)** — 在模型选择器旁切换压缩方式，按需查回本会话的原文。
- **消息列表** — 按运行中、待回复和已完成分组。已完成会话优先显示未读，已读会话可折叠。未读状态沿用 DSH 的原生规则。
- **项目状态** — 左侧栏的工作区即使折叠，也会显示运行中和未读的会话数，并保留待处理提示；项目右键菜单首位提供「新会话」并支持「复制文件夹路径」。多个子 Agent 同时运行时，所属父会话只计一次。
- **会话整理** — 在「设置 → 会话管理」和侧栏菜单中归档、恢复、迁移会话，管理星标、标签和回收站。
- **导入与导出** — 在会话详情选择「导出会话 (JSON)」，再从「会话管理 → 导入会话」选择文件和目标工作区。每次导入都创建新会话，保留压缩前后的事件、检查点和分支继承边界。JSON 可能包含工具输出和本地路径，请妥善保管，只导入可信文件。附件文件和子会话另用原始日志 ZIP 保存。
- **图片导出** — 从标题栏导出整段会话，或在回复下方选择「导出本轮为图片」。导出使用对话视图的正文字号、行高和标题间距。
- **标题栏快捷控制** — 标题左侧提供置顶按钮，点击标题或重命名图标可原地重命名；右侧按功能分组展示会话 ID 前缀标签（hover 浮出完整 ID、点击复制）、磁盘体积、未读标记、侧栏 GPS 定位、移动工作区、归档及二次点击确认删除。
- **全文搜索** — 从侧栏顶部的搜索按钮打开全文搜索页，搜索标题、用户消息、助手回复和文件名，默认优先显示正文命中，结果按页浏览，可点中片段回到原文。全局搜索默认是 `Ctrl/Cmd+Alt+Q`，会话内搜索默认是 `Ctrl/Cmd+F`。
- **会话分支** — 在回复消息底部展示同一分支点关联的所有会话下拉列表（无论从哪个会话分支出来，只要在同一回复消息处分支即自动双向链接），点击即可切换会话并自动定位滚动到相同回复位置。
- **分支树** — 双击轮次或右键选择「跳转到第 N 轮」。连续的非分叉轮次折叠成层叠卡片，左键展开，右键直接选择其中一轮。也可以选中会话后，在底部输入轮次并按回车跳转。点击右下角小地图或拖动视口框可快速移动，聚焦小地图后可用方向键平移。
- **消息折叠** — 默认关闭。在输入栏压缩按钮旁的下拉菜单中打开「消息折叠」，当前浏览器会记住这一设置。点击提问下方的轮次编号可将这一轮收起为带提问预览的卡片，也可在菜单中批量折叠、展开，或只看提问、只看最终回复。关闭后恢复完整显示，隐藏轮次按钮和批量选项。显示选项不改变模型上下文。
- **项目管理** — Agent 可以创建和重命名项目，在指定项目或默认聊天工作区开会话，并投递初始任务。
- **会话协作** — Agent 可以给其他会话发消息、读取历史、查询运行状态，或等指定消息处理完成。
- **会话迁移** — Agent 可以把会话移到另一项目，保留会话 ID 和消息历史。

## 安装

前往 [GitHub Releases](https://github.com/MindCastlePlayground/dsh-session-workbench/releases) 下载对应版本的 `.tgz` 安装包（`dsh-session-workbench-<version>.tgz`），进入下载目录并执行与你使用方式对应的一条命令。

```sh
# DSH Desktop
dsh plugin --profile desktop add ./dsh-session-workbench-<version>.tgz

# DSH Web
dsh plugin --profile web add ./dsh-session-workbench-<version>.tgz
```

安装后刷新页面并确认已出现工作台入口。首次安装时，未启用配置热加载的宿主需要重新启动才能加载插件。如果同一 profile 已启用 `dsh-sessions-manager` 或 `dsh-chat-search`，先停用旧插件以避免路由、菜单或快捷键重复。工作台沿用原有的管理数据和搜索设置目录，无需复制会话文件。

**Web 热切换**需要给 DSH Web 安装与版本对应的宿主补丁。未加载补丁的宿主仍可使用关闭会话后的移动功能。搜索索引需要 Node.js 22.13 或更高版本。

| DSH Web 版本 | 宿主补丁 |
| --- | --- |
| `0.2.1-rc.5` | [dsh-session-relocation-0.2.1-rc.5.patch](patches/dsh-session-relocation-0.2.1-rc.5.patch) |
| `0.2.2-rc.5` | [dsh-session-relocation-0.2.2-rc.5.patch](patches/dsh-session-relocation-0.2.2-rc.5.patch) |
| `0.2.3-alpha.2` | [dsh-session-relocation.patch](patches/dsh-session-relocation.patch) |

从工作台源码目录构建补丁。以下以 `0.2.3-alpha.2` 为例，使用其他版本时按表格替换版本和补丁文件。Web 使用独立安装目录和配置目录，可与桌面版分别运行。Node.js 24.x 请使用 24.22.3 或更新版本。

```sh
npm ci
dsh_version=0.2.3-alpha.2
dsh_patch=dsh-session-relocation.patch
git clone --branch "dsh-v$dsh_version" --depth 1 https://github.com/deepseek-ai/deepseek-harness.git ../dsh-web-source
npm install --prefix ../dsh-web "@deepseek-ai/dsh@$dsh_version"
git -C ../dsh-web-source apply "$PWD/patches/$dsh_patch"
node patches/apply-web-relocation.mjs ../dsh-web-source ../dsh-web
export DSH_HOME="$PWD/../dsh-web-profile"
node ../dsh-web/node_modules/@deepseek-ai/dsh/lib/bin.js plugin --profile web add /path/to/dsh-session-workbench-<version>.tgz
node ../dsh-web/node_modules/@deepseek-ai/dsh/lib/bin.js --profile web
```

补丁安装脚本将官方模块备份为各自的 `index.js.upstream`。首次启用时从更新后的前缀启动 Web。日常切换只重新绑定被移动的会话，整个 Web 服务和其他会话继续运行。

<details>
<summary>Windows 找不到 <code>dsh</code> 命令</summary>

Windows 默认安装位置可以通过 DSH Desktop 自带的 CLI 安装。Web 用户把下文的 `desktop` 改为 `web`。

```powershell
$dshApp = Join-Path $env:LOCALAPPDATA 'Programs/DeepSeek Harness'
$dshCli = Join-Path $dshApp 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'
$previousElectronMode = $env:ELECTRON_RUN_AS_NODE
$env:ELECTRON_RUN_AS_NODE = '1'
try {
    & (Join-Path $dshApp 'DeepSeek Harness.exe') --expose-internals $dshCli plugin --profile desktop add ./dsh-session-workbench-<version>.tgz | Out-Host
} finally {
    $env:ELECTRON_RUN_AS_NODE = $previousElectronMode
}
```

</details>

## 使用示例

在「设置 → 会话管理」里，点会话的「更多操作 → 移动」，或勾选多条后点「移动所选」。按工作区名称或目录路径搜索，选定目标后确认移动。批量移动如果部分失败，表单会保留失败项和所选目标，可直接重试。移动当场返回结果。其他宿主持有的会话会提示关闭该会话后重试。升级前留下的待移动记录保留手动重试和取消入口。

安装后，从一个独立的 DSH 会话向 Agent 提出任务。

> 在我指定的外部路径创建目录并登记「发布核对」项目，把当前会话迁移过去，再在新目录创建 README.md。

首次打开全文搜索时，工作台在当前 DSH 配置目录创建 SQLite 索引。再次打开时只读取新增和变化的会话。普通聊天不会触发更新。回收站或已彻底删除的会话保留最后一次索引的副本；勾选「包含已删除会话」可查询副本。已经建索引的内容仍保存在本机搜索数据库中。

搜索页可查看索引主库占用、设置容量上限或手动发起更新。更新由 DSH 后台执行，切回聊天后可在全局搜索按钮查看运行标记。上限默认不限，最小可设为 1 MiB；无法设得低于现有主库大小。达到上限时，已提交的索引和已删除会话的副本可继续查询。调高或取消上限后，再次更新即可继续处理。构建期间 SQLite 可能另用临时日志空间。

默认搜索最近 14 天和每个会话最近 30 轮。清空日期、把轮次设为 0 可查全量历史。结果显示正文片段、命中数量和分页入口。

## 会话压缩与原文召回

在输入栏模型选择器旁，点击压缩按钮立即执行 DSH 的 `/compact`，点右侧箭头选择算法。切换本身不会压缩历史。选择会影响当前主会话接下来的手动、自动和溢出压缩，并成为随后新建主会话的默认值。其他已存在的会话保持原选择。首次使用默认原生压缩，原文召回关闭，两项可独立调整。子 Agent 保持宿主策略。

| 算法 | 适合的任务 | 取舍 |
|---|---|---|
| 原生压缩 | 常规会话、已有自定义 DSH 压缩配置 | 保留宿主摘要和触发参数 |
| 精简摘要 | 短窗口编码、需要快速接续 | 聚焦有效要求、已核实进度、下一步。摘要模型可能漏掉细节 |
| 指令保留 | 多次改范围、数量或禁止项 | 按用户原句编号，保留旧要求，只有更晚的用户原句可作为撤销依据。是否构成撤销仍依赖模型判断 |
| 本地抽取 | 用户发言简短，工具输出长 | 按时间保留用户原话和最近两段助手文本摘录，不调用摘要模型。主模型需自行判断旧要求是否有效 |

优化模式沿用 DSH 的计量、工具结果裁剪、近期尾部保留及安全切点。触发比例、额外余量和摘要输出上限分别取原配置与 75%、2,048、1,024 token 中的较小值。压缩触发也受主请求输出预留影响。指令引文或本地用户历史的序列化长度上限为 1,600 个 UTF-16 单元。引用校验失败、超限、模型输出截断、检查点未缩小等情况会导致此次摘要失败。可切换到精简摘要后重试。切换不能从早先的自由文本摘要中自动补回已丢失的引用。

**原文召回**适合核对历史错误码、路径、条件和旧日志。开启后，模型可调用 `workbench_recall`，按单个关键词查找片段，再按事件编号分页读取。只访问当前会话可追溯的用户正文、助手正文和工具结果。结果作为历史证据，不改变后续用户纠正。原文中可能含敏感数据，召回的片段会随接下来的请求发送到当前模型。原始记录已被删除或采集时已截断的部分无法恢复。关闭此开关只停用该工具，不改变工作台已有的跨会话搜索权限。

算法切换依赖宿主 Basic 引擎提供的摘要和压力处理方法，其他压缩引擎可能不支持。

### 固定、查看和裁剪上下文

打开主会话，在输入栏压缩按钮旁的下拉菜单中选择功能。

- **固定上下文**。按轮次或正文查找已结束的问答，固定其中的提问或回复。每个会话最多固定 8,000 个字符。固定原文通过 DSH 运行时上下文随本会话的后续请求发送给模型，压缩后仍生效，会占用上下文额度。取消固定会停止后续固定，已经写入会话的历史快照仍保留。工作台数据目录的 `compaction.sqlite` 除了算法和开关设置，还保存固定的正文、会话编号、轮次、角色和消息编号。
- **压缩历史**。按时间查看已写入会话的压缩记录。也可在对话中点「查看压缩节点」，核对摘要、来源数量和可读原文。原文中若有上次压缩的摘要，可继续查看前一层。已丢失的来源、隐藏的编辑版本及内部推理不会展示。
- **裁剪上下文**。勾选要保留的已完成轮次，可跨过中间轮次。工作台按原顺序把问答正文复制到同一工作区的新会话，重新编号后可继续对话。原会话保持不变。附件、工具调用及结果、压缩摘要、固定设置和分支关系均不复制。

## Agent 工具

### 项目与会话

| 工具 | 参数与行为 |
| --- | --- |
| `workbench_project_list` | 列出项目 ID、名称和目录，并返回当前项目与默认聊天工作区。 |
| `workbench_project_create` | 传入 `name`。可用 `path` 指定宿主上的绝对路径，省略时从 DSH 数据目录分配独立目录。相同规范路径和名称返回已有项目。超出当前目录写入授权的操作走 DSH 审批。 |
| `workbench_project_rename` | 传入 `project_id` 和新 `name`。保留目录和会话。 |
| `workbench_session_create` | 传入 `project_id`。可用 `title` 命名，或用 `message` 投递初始任务。 |
| `workbench_session_move` | 传入 `session_id` 和 `target_project_id`。原会话位于其他项目时，带上 `source_project_id`。宿主支持关闭单个会话时，可用 `stop_running: true` 停止目标会话并立即移动。 |
| `workbench_session_move_status` | 传入 `session_id` 和目标 `project_id`，查询是否已经到达目标项目，或是否仍有旧版待移动记录。 |

创建或迁移会话时，可用 `default` 选择默认聊天工作区。旧配置没有 DSH 原生默认工作区时，首次使用会创建专用的「默认聊天」工作区。

迁移保留会话 ID 和历史，同时更新工作目录。Web 中打开的空闲会话也可以直接切换。运行中的目标会话会返回运行状态，由用户决定是否停止该会话。仍由其他宿主持有的会话需要先在原宿主关闭。

Agent 可以把当前会话移入选定项目。工作区写入模式通过 DSH 原生审批确认目标项目和目录。获批后工具返回 `switching_after_step`，当前工具批次保存后宿主切换工作目录，再自动接续原请求。切换期间已入队的消息随会话迁移，新提交消息在新的会话运行环境接收。无需补发提示，可以用 `workbench_session_move_status` 查看进度。

宿主按会话 ID 保留迁移期间的写入权，并在宿主退出后按恢复记录核对日志归属。一个共享数据目录内，使用补丁的宿主会遵守同一写入锁。旧宿主仍在持有原始写入权时，请在持有端关闭这一条会话，再重试。

### 搜索与会话管理

| 工具 | 用途 |
| --- | --- |
| `workbench_session_search` | 按范围、日期和 `workspace_path` 查询，返回片段、命中备注与标签、分页位置及索引版本。可用 `include_deleted` 包含删除快照。 |
| `workbench_manager_note_get` / `workbench_manager_note_set` | 读取或编辑会话备注。传空字符串可清空备注。 |
| `workbench_search_index_status`、`workbench_search_index_update`、`workbench_search_index_capacity` | 查看占用与进度，启动增量同步（可后台执行），或设置主库容量上限。 |
| `workbench_manager_*` | 查询会话和分支、批量移动和归档、标星、处理标签及保存筛选、管理回收站、导出 Markdown。归档、删除和批量移动等操作通过原生审批。 |

### 跨会话协作

| 工具 | 行为 |
| --- | --- |
| `workbench_session_list` | 查找其他未归档的独立会话，返回会话 ID 和运行状态。 |
| `workbench_session_send` | 投递文本并返回 `message_id`。目标会话未加载时会恢复运行。 |
| `workbench_session_history` | 分页读取已经写入的用户消息、会话间消息及助手回复。用 `next_before_seq` 读取更早内容。 |
| `workbench_session_status` | 查询运行、空闲、未加载或归档状态，以及最近结束的轮次。 |
| `workbench_session_wait` | 等待会话空闲，或带上 `message_id` 等待处理该消息的轮次。 |

这些工具在同一个 DSH 宿主内工作。省略 `project_id` 时使用当前会话的工作目录。显式选择项目后，可与那个项目的独立会话协作。回复用原发送者会话 ID。跨项目时，如果消息带有发送者项目 ID，把它一并传给发送工具。

发消息返回 `queued` 表示已入队。等待返回 `settled` 时，查看 `turn_outcome` 判断该轮是完成、出错还是中断，再从历史读取回复。单次等待默认 30 秒、最多 120 秒，超时后目标会话继续运行。两个会话之间形成等待循环时，后加入的等待会报错。

## 从源码构建

需要 Node.js 22 或更新版本。宿主和浏览器分别加载 `lib/index.js` 与 `lib/client.js`。

```sh
npm ci
npm run build
npm test
npm pack
```

遇到问题时，可在 [GitHub Issues](https://github.com/MindCastlePlayground/dsh-session-workbench/issues) 提交 DSH 版本、profile、复现步骤及去除敏感内容的错误信息。

## 许可与致谢

项目状态标记改编自 [Stijnus/dsh-workspace-status 0.3.2](https://github.com/Stijnus/dsh-workspace-status/tree/c3ca1a0fc99a4b315c7911703f0ba970038ea312)，保留[上游 MIT 许可](src/workspace-status/LICENSE)。

项目按 [MIT 许可](LICENSE) 发布。会话管理和搜索分别来自 [TOBYCAI/dsh-sessions-manager 3.8.1](https://github.com/TOBYCAI/dsh-sessions-manager/tree/cf9a5bbfe39a95bee7f3bb68c212d774533c356b) 和 [timefarer/dsh-chat-search 1.2.7](https://github.com/timefarer/dsh-chat-search/tree/37c65228f7c8d26f5e212a477d23ba63dd14788f)。

跨会话协作调研参考了 [dsh-cross-session](https://www.npmjs.com/package/%40wha1echai/dsh-cross-session)、[dsh-agent-message](https://github.com/GengDaPeng/dsh-agent-message) 和 [dsh-session-mail](https://github.com/BJ1919810/dsh-session-mail)。工作台直接使用 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的宿主接口，可独立安装。
