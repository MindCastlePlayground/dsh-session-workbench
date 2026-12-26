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

- **[会话压缩与原文召回（Beta）](#会话压缩与原文召回)** — 扩展压缩功能（自定义算法、原文召回、轨迹/部分/紧急压缩、固定上下文、工具调用编辑、压缩历史与裁剪）现为 Beta 实验性功能，默认关闭（含旧版本升级后）；关闭时输入栏压缩按钮仅开放原生压缩（ACP 会话为 ACP 压缩），可在「设置 → 会话管理 → 会话偏好 → 压缩扩展 Beta」按需开启。
- **消息列表** — 默认按状态分组，也可以查看最近活动、最近编辑、前台运行中、后台任务、子代理、待处理、出错或未读。同一会话可以同时有草稿、运行任务和等待处理的请求。悬停时间可查看各项活动的具体时间。
- **草稿与时间排序** — 主会话和侧聊分别记录输入。输入时显示「编辑中」，离开输入框后显示「草稿」。最近编辑只看尚未发送的草稿，最近活动取会话活动和草稿编辑中较晚的时间。「设置 → 会话管理」也支持这两种排序。手动排序的工作区保留原顺序。
- **项目状态** — 左侧栏的工作区即使折叠，也会显示运行中和未读的会话数，并保留待处理提示；项目右键菜单首位提供「新会话」并支持「复制文件夹路径」。多个子 Agent 同时运行时，所属父会话只计一次。
- **会话整理** — 在「设置 → 会话管理」和侧栏菜单中归档、恢复、迁移会话，管理星标、标签和回收站。恢复归档会话时优先调用 DSH 的 `workspaceRegistry.unarchiveSession`，由宿主同步侧栏。仅在旧宿主没有该接口时沿用原有存储方式。
- **会话偏好** — 在「设置 → 会话管理 → 会话偏好」设置自动归档天数、是否跳过收藏会话、侧栏草稿排序和压缩扩展。
- **导入与导出** — 在会话详情选择「导出会话 (JSON)」，再从「会话管理 → 导入会话」选择文件和目标工作区。每次导入都创建新会话，保留压缩前后的事件、检查点和分支继承边界。JSON 可能包含工具输出和本地路径，请妥善保管，只导入可信文件。附件文件和子会话另用原始日志 ZIP 保存。
- **图片导出** — 从标题栏导出整段会话，或在回复下方选择「导出本轮为图片」。导出使用对话视图的正文字号、行高和标题间距。
- **标题栏快捷控制** — 标题左侧提供置顶按钮，点击标题或重命名图标可原地重命名；右侧按功能分组展示会话 ID 前缀标签（hover 浮出完整 ID、点击复制）、磁盘体积、未读标记、侧栏 GPS 定位、移动工作区、归档及二次点击确认删除。
- **[官方侧边对话](#官方侧边对话)** — 按主对话整理侧聊，从搜索结果或轮次下方的侧聊按钮打开原侧栏，批量引用问答、切换侧聊模型或另存为独立会话。
- **[全文搜索](#全文搜索)** — 侧栏「搜索会话」可查当前对话正文。「全局搜索」支持按消息范围、日期和轮次查找历史记录，点击正文定位原文。全局搜索默认是 `Ctrl/Cmd+Alt+Q`，会话内搜索默认是 `Ctrl/Cmd+F`。
- **会话分支** — 在回复消息底部展示同一分支点关联的所有会话下拉列表（无论从哪个会话分支出来，只要在同一回复消息处分支即自动双向链接），点击即可切换会话并自动定位滚动到相同回复位置。
- **分支树** — 右键点击分支名称卡片，或聚焦后按 `Shift+F10`，可手动重命名或让 DSH 自动生成标题。没有新增轮次的分支也可以改名。自动重命名会解除手动标题锁定，需要有可用的对话内容。双击轮次或右键选择「跳转到第 N 轮」。连续的非分叉轮次折叠成层叠卡片，左键展开，右键直接选择其中一轮。也可以选中会话后，在底部输入轮次并按回车跳转。点击右下角小地图或拖动视口框可快速移动，聚焦小地图后可用方向键平移。
- **消息折叠** — 默认关闭。在输入栏压缩按钮旁的下拉菜单中打开「消息折叠」，当前浏览器会记住这一设置。点击提问下方的轮次编号可将这一轮收起为带提问预览的卡片，也可在菜单中批量折叠、展开，或只看提问、只看最终回复。关闭后恢复完整显示，隐藏轮次按钮和批量选项。显示选项不改变模型上下文。
- **输入历史** — 点击输入栏的时钟图标，查看当前会话近 48 小时的输入，撤回或重做。排队中的纯文本消息可点「↓」插到现有草稿前，写入成功后再从队列移除。带附件的消息保留在队列中。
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

**DSH 0.3 与 0.4**　工作台 2.2.0 可以在升级宿主前后安装。0.3 继续按目录分组，0.4 按工作区 ID 区分同目录的项目。旧筛选仍按路径匹配，在面板重新选择工作区后按 ID 保存。导入和移动时，若多个工作区共用目录，请从列表选择具体项目。同目录切换只转移归属，已有的环境绑定不同时追加一条变更记录。

首次启动 DSH 0.4 前，请在所有宿主退出后备份 DSH_HOME 下的 `storages/workspace.json` 和 `storages/schedule.json`。使用 SQLite 存储时备份对应数据库。旧宿主无法读取 v3 存储和带 `environment/change` 的原始日志。回到旧版时使用独立目录，通过工作台导出和导入单个会话。导入到 0.3 时会把环境标识保留为历史信息，额外目录权限不随档案迁移，原始数据保持不变。

**Web 热切换**需要给 DSH Web 安装与版本对应的宿主补丁。未加载补丁的宿主仍可使用关闭会话后的移动功能。搜索索引需要 Node.js 22.13 或更高版本。

| DSH Web 版本 | 宿主补丁 |
| --- | --- |
| `0.2.1-rc.5` | [dsh-session-relocation-0.2.1-rc.5.patch](patches/dsh-session-relocation-0.2.1-rc.5.patch) |
| `0.2.2-rc.5` | [dsh-session-relocation-0.2.2-rc.5.patch](patches/dsh-session-relocation-0.2.2-rc.5.patch) |
| `0.2.3-alpha.2` | [dsh-session-relocation.patch](patches/dsh-session-relocation.patch) |
| `0.3.0-rc.1` | [dsh-session-relocation-0.3.0-rc.1.patch](patches/dsh-session-relocation-0.3.0-rc.1.patch) |
| `0.3.0-rc.4` | [dsh-session-relocation-0.3.0-rc.4.patch](patches/dsh-session-relocation-0.3.0-rc.4.patch) |
| `0.3.0-rc.5` | [dsh-session-relocation-0.3.0-rc.5.patch](patches/dsh-session-relocation-0.3.0-rc.5.patch) |
| `0.4.0-alpha.1` | [dsh-session-relocation-0.4.0-alpha.1.patch](patches/dsh-session-relocation-0.4.0-alpha.1.patch) |

从工作台源码目录构建补丁。以下以 `0.3.0-rc.1` 为例，使用其他版本时按表格替换版本和补丁文件。Web 使用独立安装目录和配置目录，可与桌面版分别运行。Node.js 24.x 请使用 24.22.3 或更新版本。

```sh
npm ci
dsh_version=0.3.0-rc.1
dsh_patch=dsh-session-relocation-0.3.0-rc.1.patch
git clone --branch "dsh-v$dsh_version" --depth 1 https://github.com/deepseek-ai/deepseek-harness.git ../dsh-web-source
npm install --prefix ../dsh-web "@deepseek-ai/dsh@$dsh_version"
git -C ../dsh-web-source apply "$PWD/patches/$dsh_patch"
node patches/apply-web-relocation.mjs ../dsh-web-source ../dsh-web
export DSH_HOME="$PWD/../dsh-web-profile"
node ../dsh-web/node_modules/@deepseek-ai/dsh/lib/bin.js plugin --profile web add /path/to/dsh-session-workbench-<version>.tgz
node ../dsh-web/node_modules/@deepseek-ai/dsh/lib/bin.js web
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

## 官方侧边对话

工作台 2.1.1 识别 DSH 的 `origin: 'side'` 会话。创建和显示右侧标签页需要另行启用官方实验插件。请在使用工作台的同一个 profile 安装与宿主版本匹配的插件。以下命令适用于 DSH 0.4.0-alpha.1，两个 profile 选其一。使用旧宿主时将版本替换为对应的 `0.3.0-rc.4` 或 `0.3.0-rc.5`。

```sh
dsh plugin --profile desktop add @deepseek-ai/dsh-client-ui-sidechat@0.4.0-alpha.1
dsh plugin --profile web add @deepseek-ai/dsh-client-ui-sidechat@0.4.0-alpha.1
```

在已开始对话的主会话输入 `/side`，或按 Windows 的 `Ctrl+Alt+S`、macOS 的 `⌥⌘S`。选中正文再点「侧边对话」可以带上所选文字。官方插件不支持从空白会话、子代理或侧聊再开侧聊。

- **整理与恢复**。在「设置 → 会话管理 → 侧聊」按来源查看，用主对话标题或 ID 过滤。点侧聊标题回到右栏，点「打开来源」返回主会话。已归档的侧聊可从行尾菜单恢复。原插件未启用或来源不可用时，工作台仍保留历史检索入口。
- **空白侧聊**。只打开、改名、切换模型或输入草稿的侧聊可以在「会话管理 → 空白」中找到。关闭标签页时，官方插件会自动归档未使用的侧聊。可从「空白」恢复或移入回收站。首次发消息、开始轮次、执行有记录的命令或压缩上下文后，工作台会将它列入「侧聊」。
- **按轮次打开**。回复下方的「侧聊」列出从这一轮开启的侧聊，顶部的「侧聊」列出当前主会话的全部已使用侧聊。侧聊单独计数，不占用「分支」按钮。
- **分支树定位**。侧聊打开时，点「定位当前」查看开启它的主会话轮次。还没发消息的侧聊也能定位来源，且不会多出分支或空轮次。发消息后，点来源卡片上的「侧聊」可选择侧聊自身的第几轮，顶部「侧聊」则列出整棵树的侧聊。主栏停在来源轮次，右栏显示所选轮次。窄屏下收起右栏即可查看来源。
- **搜索**。全局搜索用 `is:side` 只查侧聊，`is:side 回滚` 查其中的关键词，`-is:side 回滚` 排除侧聊。搜索跳过空白侧聊和从主会话继承的正文，点击命中后，主栏定位到开启侧聊的轮次，右栏高亮命中的消息。工具消息和已删除记录沿用原搜索开关。
- **引用与另存**。在右栏输入区点「侧聊工具」，勾选本侧聊的多条提问、回复，按原顺序引用到主对话草稿，由你决定何时发送。可为此侧聊单独选择模型。「另存为独立会话」使用 DSH 普通分支，保留截至最近已完成轮次的历史，也保留原侧聊。
- **工作区消息**。侧聊保留独立状态和打开入口。主对话与多个侧聊同时运行时，工作区按来源合计一次，等待处理优先。侧聊完成不额外累计未读。

## 全文搜索

**侧栏「搜索会话」** 保留 DSH 的标题、工作区和会话 ID 匹配。DSH `0.3.0-rc.1` 默认关闭官方正文索引。工作台在宿主明确返回搜索已关闭时补充正文结果。已启用官方索引时，官方结果排在前面，中文查询有剩余位置才补充去重后的匹配。工作台补充当前上下文中的问答，排除子 Agent 和删除快照。原生侧栏只列主会话，侧聊正文单独命中时，在来源行显示「侧聊」片段。要分别查看同一来源的多条命中，请用全局搜索。插件不会修改 DSH 的索引配置。

**全局搜索** 默认查最近 14 天、每个会话最近 30 轮，搜索标题、输入、回复、文件和报错。清空日期并把轮次设为 0 可查全量历史。默认优先显示正文命中，按时间排列。选「相关度优先」可按匹配字段与命中次数跨页排序。

**连续查找**。点命中的输入或回复段落，工作台会打开对应会话，按需加载较早的消息，并在原文旁标出位置。点「返回搜索结果」或按 `Alt+←`，回到刚才的结果行。查询、筛选、页码、展开项和滚动位置都会保留。按 `↓` 选下一行，再按 `Enter` 打开。原生侧栏中由工作台补充的正文片段也支持定位和返回。

**会话搜索**。按 `Ctrl/Cmd+F`，输入关键词后用 `Enter` 和 `Shift+Enter` 向下、向上查找，也可以点搜索框右侧的箭头。焦点在结果行时，回车打开该行。在窄屏上，选中结果后会收起全屏搜索，点「← 搜索」回到列表。会话搜索只查当前已加载的消息，可通过面板加载更早的历史。

**返回**。侧栏和会话顶栏的返回按钮与 `Alt+←` 共用当前窗口的浏览记录。可在会话、分支树、搜索结果、原生主面板、右栏标签和设置分区之间逐级返回。回到分支树时保留缩放、展开和滚动位置。

**查询语法**。全局搜索和会话搜索都支持空格或大写 `AND`、大写 `OR` 或 `|`、`-词` 或 `NOT 词`。用双引号保留短语，中文引号、全角冒号和全角竖线也可用。会话搜索可限定输入、回复和文件，工作区、标题、侧聊等条件用于全局搜索。原生侧栏的正文补充按字面搜索。

在支持事件查询的 DSH 上，「消息范围」可选「全部记录」「当前上下文」「已被替换」或「仅日志」。后三项只匹配对应事件。点「查看事件来源」可查看来源编号及替换关系。已被压缩替换的消息和仅日志事件可能不会出现在当前聊天视图中。

| 想查的内容 | 搜索示例 | 使用条件 |
|---|---|---|
| 同时包含两个词 | `部署 回滚` | 两个普通词出现在同一条输入或同一段回复等同一处内容中 |
| 两种说法任选其一 | `“发布失败” OR “部署失败”` | 引号内按完整短语查找 |
| 输入和回复分别匹配 | `问题：部署 回复：成功` | 两者出现在同一会话中，可跨轮次 |
| 排除包含指定词的会话 | `部署 -草稿` | 全局搜索在检索范围内排除，会话搜索只排除匹配段落 |
| 轮次失败或工具报错 | `error:超时` | 默认包含报错文本 |
| 压缩摘要 | `summary:交付` 或 `摘要:交付` | 使用前缀，或勾选「压缩摘要」 |
| 工具返回的文本 | `output:warning` 或 `工具输出:warning` | 先打开「索引工具输出」，再使用前缀或勾选「工具输出」 |

「工具调用索引」和「索引工具输出」独立控制。工具输出默认不建索引，开启后可能把敏感文本保存在本地，也会增加磁盘占用。关闭后停止搜索该字段，并更新现存会话的索引。失败工具的报错文本仍可通过报错字段检索。

工作台首次执行正文搜索时在当前 DSH 配置目录创建 SQLite 索引。升级到工作台 `2.2.0` 时，1.24 至 2.1 的兼容索引会在原库更新签名。对于文件状态、搜索选项和解析结果未变的普通会话，沿用原有正文。侧聊和指纹不符的记录按需读取。Agent 可在 `workbench_search` 的 `query` 操作中用 `workspace_id` 精确选择项目，原 `workspace_path` 仍支持按目录查询。之后按会话变化增量更新，打开全局搜索、搜索页收到会话变动或侧栏需要补充结果时都会检查更新。回收站和已彻底删除会话的最后一次索引快照仍保留在本机，勾选「包含已删除会话」可检索。旧快照只包含当时已索引的内容，关闭工具输出索引也不会清除历史快照。

搜索页可查看索引主库占用、设置容量上限或手动发起更新。更新由 DSH 后台执行，切回聊天后可在全局搜索按钮查看运行标记。上限默认不限，最小可设为 1 MiB；无法设得低于现有主库大小。达到上限时，已提交的索引和已删除会话的副本可继续查询。调高或取消上限后，再次更新即可继续处理。构建期间 SQLite 可能另用临时日志空间。

## 会话压缩与原文召回

> **Beta 提示**：自定义压缩算法、原文召回、轨迹/部分/紧急压缩、固定上下文、工具调用编辑、压缩历史与上下文裁剪等压缩扩展功能目前为 **Beta** 状态，**默认关闭（从旧版本升级后也默认关闭）**。未开启时，输入栏压缩按钮仅开放原生压缩（ACP 会话为 ACP 压缩），宿主压缩引擎保持原样。如需试用，可在「设置 → 会话管理 → 会话偏好」中开启「压缩扩展 Beta」。

同时启用工作台和 AAA（`dsh-acp-bridge` 0.6.1）时，输入栏只显示工作台的压缩按钮。ACP 会话显示「ACP 压缩」，点击后由 AAA 调用当前后端的压缩命令。开启 Beta 后，后端忙或不支持压缩时点右侧箭头可查看原因，ACP 会话的轨迹页只供查看，修改 DSH 本地记录无法压缩后端会话。切回普通会话后，按钮恢复显示工作台的算法。

普通会话中，点击压缩按钮立即执行 DSH 的 `/compact`，点右侧箭头选择算法。切换本身不会压缩历史。选择会影响当前主会话接下来的手动、自动和溢出压缩，并成为随后新建主会话的默认值。其他已存在的会话保持原选择。首次使用默认原生压缩，原文召回关闭，两项可独立调整。子 Agent 保持宿主策略。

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

打开 **轨迹与压缩**，可以跨轮查看用户消息、助手回复和每次工具调用。按工具名、调用编号、参数或消息预览搜索，筛选失败项，或点「定位最大返回」跳到当前列表里预计占用最多 Token 的工具结果。点工具行展开参数、返回、耗时和状态。已被压缩的记录标为「历史」，仍能展开查看，当前用量不重复计入。未完成的调用只供查看。

- **紧急压缩**。普通压缩也报上下文超限时，等当前任务停止，点「紧急压缩」。工作台优先保留最后一步，只有前面没有可缩小的区间时才尝试压缩最后一步。有两种范围可选时，默认选「最大一步」，也可改为「连续整段」。模型摘要按原文占用自动选取，本地摘录按预计节省量选取。核对高亮步骤和摘要方式后，点「执行紧急压缩」。
- **部分压缩**。点左侧步号选择一步，再点同一轮内的另一个步号选择连续区间。例如第 5 步只返回几行文字，但整个会话已经超限，可以只压缩第 2 至 3 步。也可展开工具行，在详情里选择此步。一次回复中的并行调用和对应结果一起选取。

两种模式默认选「模型摘要」。面板显示将使用的服务和模型，优先采用 DSH 的摘要模型配置，未单独指定时使用输入栏当前选择的模型。点击执行才会发起请求，输入为选区的可见回复、工具参数和返回文本，以及摘要指令。不会附带其余会话、隐藏推理或工具定义。选区本身超出模型窗口时，工作台会按完整步骤分段，单步仍过长才拆分文本，最多生成 8 段摘要，可能产生多次模型调用。全部成功后按顺序合并，只写入一个压缩节点。

也可手动选「本地摘录」，全程在本机处理。执行前可预览摘录及预计大小。选区超过 16 步时只摘录前 2 步和后 14 步，按每步最多 480 个字符、合计约 2,400 个字符分配正文预算。长输出会合并重复日志、截取首尾，优先保留报错和文件位置。摘录无法缩小选区时，执行按钮会禁用，可扩大选区再试。

这两种操作会在当前会话里用摘要替换所选轨迹，保留区间外的消息。用户提问、已有压缩节点和未配齐结果的调用会分隔选区。完成后可核对摘要和 Token 变化，在「压缩历史」查看原文。任一段生成失败、生成期间上下文变化或摘要没有缩小上下文时，保留原文，不自动改用本地摘录。

紧急压缩后可以直接继续对话。DSH Basic 手动压缩会保留最近一步及其配套工具结果。剩余的可替换内容如果主要是刚生成的摘要，新摘要连同包装可能更长，DSH 会拒绝替换。原生摘要请求还会带上系统提示、工具定义和压缩指令，仍可能超过模型窗口。点压缩按钮遇到失败时，工作台按本次命令编号读取会话中的失败原因。可识别的错误会显示具体提示，其他情况保留 DSH 的提示。

- **工具调用**。按工具名、参数、结果预览或轮次筛选当前版本仍在上下文中的完整调用。可以精简调用参数（JSON 对象），把文本结果改写为摘要，每项最多 32,000 字符。也可批量排除整组调用和结果，恢复后使用原文。修改只影响当前会话后续请求，不会重跑工具。原始日志、已有摘要和实际文件保持不变。设置和改写文本保存在本机工作台的 `compaction.sqlite`。列表按参数和结果的文本字符数估算变化，实际 token 用量由模型决定。

- **固定上下文**。按轮次或正文查找已结束的问答，固定其中的提问或回复。每个会话的所有编辑版本共用 8,000 个字符的固定额度。当前版本可见的固定原文随本会话的后续请求发送给模型，压缩后仍生效，会占用上下文额度。切换编辑版本后，隐藏的固定内容暂停发送，切回时自动恢复。取消固定会停止后续发送，已经写入会话的历史快照仍保留。工作台数据目录的 `compaction.sqlite` 除了算法和开关设置，还保存固定的正文、会话编号、轮次、角色和消息编号。
- **压缩历史**。按时间查看当前编辑版本的压缩记录。也可在对话中点「查看压缩节点」，核对摘要、来源数量和可读原文，包括工具调用的名称、参数和结果。原文中若有上次压缩的摘要，可继续查看前一层。已丢失的来源、隐藏的编辑版本及内部推理不会展示。
- **裁剪上下文**。勾选要保留的已完成轮次，可跨过中间轮次。工作台按原顺序把问答正文复制到同一工作区的新会话，重新编号后可继续对话。原会话保持不变。附件、工具调用及结果、压缩摘要、固定设置和分支关系均不复制。

## Agent 工具

默认可用 8 个工具。会话开启原文召回后，还可以使用 `workbench_recall`。分组工具将 `action` 和操作参数放在同一层。`workbench_session_wait` 和 `workbench_recall` 仍直接传参。

从 2.0.0 起，分组工具取代了原有的独立工具。升级前请先调整脚本和工具白名单。例如，原先调用 `workbench_session_move`，现在调用 `workbench_project`，并在原有参数中加入 `"action": "session_move"`。`workbench_session_search` 改为 `workbench_search` 的 `query` 操作。原 `workbench_manager_*` 分散到查询、管理、整理和回收站四组，每组白名单会覆盖组内所有操作。

### 项目与会话

| 工具 | 操作 |
| --- | --- |
| `workbench_project` | `list`、`create`、`rename`、`session_create`、`session_move`、`session_move_status` |

`list` 返回项目 ID、名称、目录及当前项目与默认聊天工作区。`create` 传入 `name`，可用 `path` 指定宿主绝对路径，省略时从 DSH 数据目录分配独立目录。相同规范路径和名称返回已有项目。超出当前目录写入授权的操作走 DSH 审批。`rename` 传入 `project_id` 和 `name`，保留目录和会话。

`session_create` 传入 `project_id`，可用 `title` 命名或用 `message` 投递初始任务。创建或迁移时可用 `default` 选择默认聊天工作区。旧配置没有 DSH 原生默认工作区时，首次使用会创建专用的「默认聊天」工作区。

```json
{"action":"session_create","project_id":"project-id","title":"检查接口"}
```

`session_move` 传入 `session_id` 和 `target_project_id`，其他项目中的会话还应带上 `source_project_id`。宿主支持关闭单个会话时，可用 `stop_running: true` 停止目标会话并立即移动。`session_move_status` 传入 `session_id` 和目标 `project_id`，查询是否已到达目标或仍有旧版待移动记录。

迁移保留会话 ID 和历史，同时更新工作目录。Web 中打开的空闲会话可以直接切换。运行中的目标会话会返回运行状态，由用户决定是否停止。仍由其他宿主持有的会话需要先在原宿主关闭。

Agent 可以把当前会话移入选定项目。工作区写入模式通过 DSH 原生审批确认目标项目和目录。获批后返回 `switching_after_step`，当前工具批次保存后宿主切换工作目录并自动接续原请求。切换期间已入队的消息随会话迁移，新提交消息在新的运行环境接收，无需补发提示。

宿主按会话 ID 保留迁移期间的写入权，并在退出后按恢复记录核对日志归属。共享数据目录内使用补丁的宿主遵守同一写入锁。旧宿主仍持有原始写入权时，请在持有端关闭这一条会话再重试。

### 搜索与会话管理

| 工具 | 操作 |
| --- | --- |
| `workbench_search` | `query`、`preferences`、`index_status`、`index_update`、`index_capacity` |
| `workbench_recall` | 启用原文召回时可用，无 `action` |
| `workbench_inspect` | `sessions`、`archived_list`、`storage`、`sidebar_state`、`lineage_tree`、`branch_points`、`details`、`export_markdown` |
| `workbench_manage` | `pending_moves`、`pending_cancel`、`pending_retry`、`move_many`、`archive`、`archive_many`、`restore`、`restore_many`、`delete`、`delete_many`、`auto_archive_settings`、`auto_archive_run` |
| `workbench_organize` | `tags_list`、`filters_list`、`star_set`、`tag_create`、`tag_rename`、`tag_merge`、`tag_delete`、`tag_set`、`note_get`、`note_set`、`filter_save`、`filter_delete` |
| `workbench_trash` | `list`、`verify`、`settings`、`restore`、`purge`、`purge_many` |

搜索的 `query` 按范围、日期和 `workspace_path` 查询，返回片段、命中备注与标签、分页位置及索引版本。可用 `include_deleted` 包含删除快照。`scope` 可选 `note`、`tag`、`summary` 和 `output`（需启用工具输出索引），`surface` 可选 `all`、`current`、`shadowed`、`log-only`，`order` 可选 `time`、`relevance`。索引操作可查看占用与进度、启动增量同步（可后台执行）或设置主库容量上限。

管理工具保留原有 camelCase 参数。归档、删除、批量移动等操作通过 DSH 原生审批。当前会话的移动使用 `workbench_project` 的 `session_move`，其他会话可通过 `move_many` 移至 `targetPath`。删除将会话移入回收站，永久删除使用 `purge` 或 `purge_many`。回收站可恢复会话并设置保留期限。`workbench_trash` 的 `verify` 一次校验整个回收站，只传 `action`。`auto_archive_settings` 的 `inactiveDays` 支持 30、60、90 天，传 0 关闭。

以下示例通过 `workbench_organize` 写入会话备注。

```json
{"action":"note_set","sessionId":"session-id","note":"待确认接口"}
```

备注传空字符串可清空。

### 跨会话协作

| 工具 | 行为 |
| --- | --- |
| `workbench_peer` | `list` 查找其他未归档会话，传 `parent_session_id` 可只列出指定主会话的侧聊。`side_create` 从当前主会话创建官方侧聊，可传 `title_prefix`、首条 `message` 和成对的 `provider`、`model`。`send` 投递文本，`history` 分页读取消息和回复，`status` 查询运行状态与最近结束的轮次 |
| `workbench_session_wait` | 无 `action`。等待会话空闲，或带上 `message_id` 等待处理该消息的轮次 |

这些工具在同一个 DSH 宿主内工作。省略 `project_id` 时使用当前会话的工作目录。显式选择项目后，可与该项目的独立会话协作。回复使用原发送者会话 ID。跨项目时，如果消息带有发送者项目 ID，把它一并传给发送工具。

`send` 返回 `queued` 表示已入队，并返回 `message_id`。目标会话未加载时会恢复运行。`history` 用 `next_before_seq` 读取更早内容。等待返回 `settled` 时，查看 `turn_outcome` 判断该轮是完成、出错还是中断，再从历史读取回复。单次等待默认 30 秒、最多 120 秒，超时后目标会话继续运行。两个会话之间形成等待循环时，后加入的等待会报错。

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
