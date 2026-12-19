# 产物图谱（dsh-artifact-atlas）

一个运行在 **DeepSeek Harness（DSH）** 里的插件。它给每个对话的顶部加一个始终可见的 **「产物」** 按钮：点开后可以按对话或按工作区查看文件、文件数量和每个文件的「是什么 / 用途 / 当时为什么创建」。

> 运行宿主：本项目按当前宿主实现为 DSH Web/桌面端插件（不是 VS Code / JetBrains 插件）。插件由 DSH 的 Cordis 宿主加载，界面通过 DSH 的网页客户端插槽注入。

## 使用条件与前提

- **宿主**：DeepSeek Harness（DSH）Web 或桌面端，版本需满足 `package.json` 的 `engines.dsh`（`>= 0.2.0-rc.2` 或 `>= 0.3.0-rc.1`）。它不是 VS Code / Cursor / JetBrains 插件。
- **DSH 服务**：宿主需提供插件所依赖的 `sessionQuery`、`workspaceRegistry`、`workspaceFiles`、`webServer` 等服务；纯文本 CLI 环境或没有 Web 界面的 DSH 运行方式无法显示入口。
- **打开文件的额外条件**：「打开文件 / 在文件夹中显示」依赖 DSH 桌面端的 `desktopFiles` 服务；在没有该服务的纯远程 Web 环境中，仍可查看文件清单与说明，但只能复制路径或自行打开。
- **数据来源**：会话日志中需要已有 `write`、`edit`、`apply_patch`、`str_replace_editor` 或 `present` 工具的调用记录，插件才能找到产物。用 shell 命令直接生成且从未 `present` 的文件不会被收录。
- **网络与模型**：说明生成完全在本地读取 DSH 会话日志，不调用额外模型、不联网，也不需要 API Key。
- **安装权限**：需要能在当前 DSH profile 中安装或启用第三方本地 bundle。

## 安装

插件是纯 JavaScript，无需构建、无需额外依赖。先把仓库取到本机任意目录：

```powershell
git clone https://github.com/tianhen0202/dsh-artifact-atlas.git
```

然后在 DSH 中让 Agent 安装这个本地插件目录（把路径换成你机器上的实际路径）：

```text
plugin_manager  action=install_bundle  target=<本机仓库路径>
```

也可以在 DSH 的插件管理界面选择「从本地目录安装」并指向该目录。安装会写入当前 profile 的 bundle 列表，之后刷新页面或重启 DSH 即可看到入口。

如果插件已安装且修改了源码，用下面的方式重载当前已安装的条目（本地目录通常以 `include:` 关联，`install_bundle` 会返回 `already-installed`）：

```text
plugin_manager  action=set_plugin  target=include:dsh-artifact-atlas  enabled=true
```

检查是否安装成功：

```text
plugin_manager  action=list_bundles
```

应看到 `dsh-artifact-atlas 0.1.0`。

## 使用

1. 打开任意一个对话，在对话顶部的头部栏里（与会话标题、其他工具按钮同一行）看到 **「产物」** 按钮；有产物时按钮带数量徽标。这个入口只依赖当前会话的 `sessionId`，所以在每个对话中都会出现，新会话也一样。
2. 点击按钮打开「产物图谱」：
   - **按对话**：左栏按文件夹列出本次对话创建/修改/展示的文件，可搜索、按类型筛选、按时间或名称排序；单击文件查看说明，双击或点右侧「打开文件」用系统默认应用打开（「在文件夹中显示」定位文件）。右栏显示该文件的详细说明。
   - **按工作区**：左栏列出所有工作区及各自的文件数、会话数；中栏按对话分组显示该工作区产物及每个对话的数量；右栏显示所选文件说明。若当前对话所属工作区有产物，会优先选中它。
3. 文件打开接口只允许打开**已出现在该会话产物索引中的路径**，不会接受界面外的任意路径。
4. 右上角刷新按钮会绕过缓存，重新读取会话日志。

## 产物是怎么被识别和解释的

插件不修改会话日志、不调用额外模型，所有信息都来自 DSH 已有的持久化记录。依据集中在 DSH 的会话事件模型（`@deepseek-ai/dsh-session`）与 `sessionQuery.readSession`：

| 信息来源 | 用在哪里 | 依据 |
| --- | --- | --- |
| `tool/call` + `tool/result`（`write` / `edit` / `apply_patch` / `str_replace_editor`） | 路径、创建 / 修改动作、轮次、文件内容摘录、`tool/result.meta.diffs` | DSH 文件工具的参数是 `file_path` + 内容/补丁；结果为创建/修改成功并带绝对路径与 diff |
| `tool/result.meta.operation`、`meta.path` | 区分新建与修改 | `write` 创建时 `operation: "create"`；`edit` 给出 `path` + `diffs` |
| `deliverables/presented` 与 `present` 工具参数 | 标记交付物及其显式说明 | `present` 工具成功后，DSH 会持久化 `deliverables/presented` 事件，包含绝对路径和可选 `description` |
| `user/message` | 创建该文件那一轮的用户请求；「为什么创建」 | 事件取 `source.kind === "user"` 的人发消息，忽略运行上下文/技能目录等自动消息 |
| `assistant/message` 文本 | 同轮或后续对话中提到该文件名的句子；用途推断的补充证据 | 助手回复在 `assistant/message` 事件的 `message.content` 文本块中 |
| `session/title`、`cwd`、`working-directory/change` | 对话名、工作区归属、相对路径解析 | 会话头提供 `cwd`；标题取标题事件；工作区取 `workspaceRegistry` 的会话归属，并回退到 `cwd` |
| `workspaceRegistry.list()` | 工作区列表与跨会话汇总 | 每个工作区带有 `sessionIds`；同一路径不同会话的产物按路径合并计数 |
| `sessionQuery.readSession()` / `listSessions()` | 读取当前会话和遍历全部会话 | DSH 会话查询服务提供持久化的完整事件与 Live 会话 |

### 说明的生成方案与依据

这是本插件对「事后补全用途」问题的实现方案：**不额外调用模型，也不改写会话日志；在打开插件时读取 DSH 已有的持久化会话事件，按固定规则重新计算每个文件的说明，并把每条结论的来源标注出来。**

选择该方案的理由：DSH 的会话日志已经持久化了文件工具调用的参数、成功结果、`meta.diffs`、用户消息，以及 `present` 产生的 `deliverables/presented` 事件（见上表）。这些是创建文件时留下的第一手记录，足以回答「哪个对话、何时、用什么工具、创建了哪个文件、当时用户说了什么」；而「用途」额外结合交付说明、助手原话和文件内容特征。确定性抽取比在后台再调用一次模型更可追溯、无需额外配置，也不会把推断伪装成用户原话。

对每个文件，「用途」按以下优先级取，并在右栏「生成依据」中说明：

1. **显式交付说明**（来自 `present` 的 `description` / `deliverables/presented`）——标注「有明确说明」；
2. **助手在对话中解释该文件用途的句子**——标注「有明确说明」，来源写「助手在对话中的说明」；只接受点名了该文件、且含有用途表述的句子（如「负责……/用于……/implements…」），像「Next I'll patch X」这样的计划或工具操作句会被忽略。若助手没有合适的说明，在本轮/后续回复中找一段作为参考展示，不用它冒充用途；
3. **按文件名、类型和写入内容特征的规则推断**——标注「可推断」；证据不足时（无法识别文件类型/角色）标注「仅创建事实」。例如文件名中的 `check`/`测试`、`统计`/`report` 给出用途方向，代码开头注释、Markdown 开头段落、JSON 的 `description` 字段给出内容线索。没有模型补写。

「是什么」由扩展名/类型和结构特征组成：代码的行数、函数与类数量；Markdown 的标题；JSON 的顶层字段；JSONL / CSV 的行列结构；配置文件顶层键；纯文本行数。行数和结构来自本次对话中**最近一次完整写入**的内容，不把后续补丁片段误当成全文，因此可能早于文件当前的最新版本。「为什么创建」取该文件首次创建/修改所在轮次的用户请求，并引用原文；没有用户文本请求时明确写出这一点。所有推断都在右栏用中文标签和「生成依据」小节与原始记录区分开。

### 已知边界

- 只跟踪上述文件工具和 `present`。用 `pwsh` / shell 命令直接生成的文件不会进入索引，除非之后被 `present` 展示（DSH 的 `workspace/changes` 事件在持久化日志里只有轮次，没有文件清单）。
- 本次对话之前就已存在、之后被 `edit` / `apply_patch` 修改的文件会以「修改」出现；只读取或只被 shell 引用的文件不算。
- 插件读取会话时会检查文件当前是否仍在磁盘上；已删除、移动或当前无法访问的文件不再出现在列表和数量中（右侧「刷新」可重新检测）。若文件恰好在打开前被删除，`/open` 会返回 `artifact_not_found` 错误，不会打开任意路径。
- 仅读取工具调用中的内容摘录与 diff，不解析二进制、不索引目录、不做语义向量检索。
- 工作区归属优先用 `workspaceRegistry`，回退到会话 `cwd`；极老或没有工作区记录的会话会显示为按 `cwd` 生成的虚拟工作区。

## 开发与测试

如果机器上有 Node.js 22.19+：

```powershell
npm test
```

没有独立 Node.js 时，可以用 DSH 安装目录里的 Electron 可执行文件以 Node 模式运行（Windows 示例，路径按你的 DSH 安装位置替换）：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
$exe = '<DSH 安装目录>\DeepSeek Harness.exe'
& $exe '.\test\extract.test.mjs'
& $exe '.\test\host.test.mjs'
& $exe '.\test\client.test.mjs'
```

文件结构：

```text
dsh-artifact-atlas/
  index.js             宿主端：/api/artifact-atlas 路由、会话读取、工作区汇总、打开文件
  client.js            客户端：对话头部「产物」入口、弹窗、两个视图
  lib/extract.js       日志 → 产物索引与说明的确定性抽取
  cordis.patch.yml     插入 dsh-artifact-atlas 插件行
  package.json         DSH bundle 与 client 清单
  locale/zh.json       插件显示名与描述
  icon.svg             插件图标
  test/                三个无需安装依赖的测试（Node）
```

接口：

- `GET /api/artifact-atlas/session?id=<sessionId>&summary=1`：头部计数与当前会话摘要
- `GET /api/artifact-atlas/session?id=<sessionId>`：当前会话全部产物与说明
- `GET /api/artifact-atlas/workspaces?currentSessionId=<id>`：工作区列表与数量
- `GET /api/artifact-atlas/workspace?id=<workspaceId>`：工作区下按会话分组的产物
- `POST /api/artifact-atlas/open`：`{ sessionId, path, action?: "open" | "reveal" }`，仅打开本会话索引内的路径
