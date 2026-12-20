# @jl-org/pi-exts

<div align="center">
  <a href="./README.md">English</a> · <a href="./README.zh-CN.md">中文</a>
</div>

<div align="center">
  <img alt="pi" src="https://img.shields.io/badge/Pi-Extension-4D9ABF?logo=pi&logoColor=white" />
  <img alt="npm-version" src="https://img.shields.io/npm/v/@jl-org/pi-exts?color=red&logo=npm" />
  <img alt="npm-download" src="https://img.shields.io/npm/dm/@jl-org/pi-exts?logo=npm" />
  <img alt="License" src="https://img.shields.io/npm/l/@jl-org/pi-exts?color=blue" />
  <img alt="typescript" src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white" />
  <img alt="github" src="https://img.shields.io/badge/GitHub-181717?logo=github&logoColor=white" />
</div>

> 给 [Pi 编程助手](https://github.com/earendil-works/pi-coding-agent) 加上文件改动对比、定时任务、代码复制和用量显示。15 个扩展可以单独开关，另附一款主题

## 安装前后对比

<table>
  <tr>
    <th>安装前</th>
    <th>安装后</th>
  </tr>
  <tr>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/before.png" alt="原生 Pi" width="420" /></td>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/after.png" alt="安装 pi-exts" width="420" /></td>
  </tr>
</table>

## 安装

```bash
pi install npm:@jl-org/pi-exts
```

- 只试用一次：`pi -e npm:@jl-org/pi-exts`，不改配置
- 只装到当前项目：`pi install npm:@jl-org/pi-exts -l`。信任项目后生效
- 只用部分功能：安装后运行 `pi config`，逐个开关扩展和主题

<details>
<summary>手动安装，或只启用指定扩展</summary>

在 `~/.pi/agent/settings.json` 里任选一种写法。已有 `packages` 时，只添加数组里的那一项

**启用整个包：**

```json
{ "packages": ["npm:@jl-org/pi-exts"] }
```

**只启用两个扩展：** 复制回复（`yank`）和状态栏（`statusline`）

```json
{
  "packages": [
    {
      "source": "npm:@jl-org/pi-exts",
      "extensions": ["extensions/yank/index.ts", "extensions/statusline/index.ts"]
    }
  ]
}
```

**只排除状态栏：** 在路径前加 `!`

```json
{
  "packages": [
    {
      "source": "npm:@jl-org/pi-exts",
      "extensions": ["!extensions/statusline/index.ts"]
    }
  ]
}
```

</details>

<details>
<summary>从源码安装或试用</summary>

```bash
git clone https://github.com/beixiyo/pi-exts.git
pnpm --dir ./pi-exts install
pi install ./pi-exts
```

只想临时试用，把最后一行换成 `pi -e ./pi-exts`。Pi 直接加载 TypeScript，改完源码后输入 `/reload` 即可，无需构建

</details>

## 功能一览

| 扩展 | 怎么用 |
| --- | --- |
| [`changes`](#changes) | 用 `/changes` 看上次回复、整个会话或 Git 工作区改了什么 |
| [`bg`](#bg) | 用 `/bg pnpm dev` 在后台启动服务，输入 `/bg` 查看输出或停止任务 |
| [`schedule`](#schedule) | 用 `/schedule` 设置提醒、定时检查任务清单 |
| [`ask-user`](#ask_user) | 让 Pi 在动手前弹窗询问，一次回答多个问题 |
| [`yank`](#yank) | 用 `/yank` 复制回复、代码块或自己的提问 |
| [`rename`](#rename) | 让 Pi 自动起标题，或用 `/rename` 手动改名 |
| [`status`](#status) | 用 `/status` 查看会话信息，复制恢复会话的命令 |
| [`statusline`](#状态栏) | 在底部查看模型、Git 分支、上下文用量和服务商配额 |
| [`slash-anywhere`](#句中补全) | 在句子中用 `$` 或 `/` 补全技能和命令 |
| [`symbol-reference`](#引用项目代码) | 输入 `#` 加名称，插入函数或类的文件路径和行号 |
| [`tool-icons`](#工具与代码块图标) | 给文件、命令和代码块加图标 |
| [`tool-group`](#折叠工具调用和思考过程) | 把连续的工具调用折成一行，点开看详情 |
| [`diff-highlight`](#代码改动高亮) | 对照修改前后的代码，突出显示改过的词 |
| [`md-code-bg`](#行内代码背景) | 给回复中的行内代码加底色 |
| [`acp`](#acp) | 在 Pi 里使用 Antigravity CLI、OpenCode 等编程助手 |
| [`pretty-cat` 主题](#pretty-cat-主题) | 在 `/settings` 里切换到 Tokyo Night 风格的配色 |

## 配置写在哪

大多数功能装好就能用。只填想改的选项，保存后输入 `/reload` 或重启 Pi

> `settings.json` 不支持注释。**复制配置前，请先去掉 `//` 注释**

- **所有项目**：编辑 `~/.pi/agent/settings.json`。已有 `"@jl-org/pi-exts"` 时，把 `"yank"`、`"schedule"` 等放在同一个对象里
- **当前项目**：编辑 `.pi/settings.json`。例如项目里的 `yank` 会整段替换全局的 `yank`，不影响其他扩展。ACP 启动命令只读用户配置和环境变量

## 各扩展用法

### /changes

点击回复下方的改动摘要，查看修改前后的代码。改了多个文件时，先选文件。改完又恢复原样的文件不会列出

![回复下方的文件改动摘要](https://github.com/beixiyo/pi-exts/releases/download/media/changes-turn-bar.png)

输入 `/changes` 打开面板，按 `Tab` 切换：

| 页面 | 显示什么 |
| --- | --- |
| `Last turn` | 只看上一次回复改了什么。上次没改文件，这里就为空 |
| `Session` | 本次会话的累计改动。每个文件都和 Pi 第一次修改前的版本对比 |
| `Git` | 整个工作区的变动，包括你自己改的内容。只读，不暂存或提交 |

![/changes 交互式审阅面板](https://github.com/beixiyo/pi-exts/releases/download/media/changes-viewer.png)

按 `/` 搜文件，`Enter` 放大对比，`v` 切换布局，`e` 用编辑器打开文件，`y` 复制路径，`r` 刷新

<details>
<summary>为什么找不到某次改动？</summary>

- 不用 Git 也能看前两页。它们记录 `edit`、`write`（包括 `codemode` 里的调用）和 ACP 报告的文件改动。脚本直接改的文件可能只在 `Git` 页看到
- 想看更早的修改，点那次回复下的摘要。缓存清理后，旧对比可能无法打开
- `Diff budget exceeded` 表示这次对比太复杂，Pi 只列文件，不显示代码。Git 查询失败时会单独报错，按 `r` 重试
- `/changes status` 查看文件数和缓存大小；`/changes clear` 让本会话重新开始记录，不会撤销文件修改；`/changes prune` 清理过期或超限的缓存

</details>

<details>
<summary>改动面板、显示方式和缓存设置</summary>

```jsonc
{
  "@jl-org/pi-exts": {
    "changes": {
      "enabled": true,              // 跟踪文件改动
      "showTurnBar": true,          // 在回复下方显示改动摘要
      // 下两项省略时沿用 diffHighlight 的设置
      "diffLayout": "auto",         // 布局：auto 自动、split 双栏、unified 单栏
      "splitMinWidth": 110,         // 自动切换到双栏的宽度（60–300 列）
      "maxInlineDiffRows": 20,      // 展开摘要后最多显示多少行（4–80）
      "paddingY": 1,                // 上下各留几行空白（0–3）
      "commandName": "changes",     // 命令名；设为 false 关闭命令
      "maxSessions": 30,            // 最多缓存多少个会话（1–500）
      "maxTotalBytes": 52428800,    // 缓存总上限，单位为字节（这里是 50 MiB）
      "ttlDays": 7,                 // 会话闲置几天后清理缓存（1–365）
      "maxFileBytes": 524288,       // 单个文件副本上限，单位为字节（这里是 512 KiB）
      "contextLines": 3,            // 改动前后各显示几行原文（0–20）
      "showIcons": true,            // 显示文件图标，省略时跟随 toolIcons.enabled
      "gitView": true,              // 显示只读 Git 页
      "defaultMode": "turn"         // 默认页：turn 本轮、session 本会话、git 工作区
    }
  }
}
```

文件副本和历史对比保存在 `~/.pi/agent/changes/`。清理时会跳过仍在使用的会话，所以可能暂时超出上限

</details>

### /bg

输入 `/bg pnpm dev`，服务就会在当前目录启动，你可以继续聊天。**手动启动的任务结束时只通知你**；让 Pi「在后台跑测试，结束后分析失败原因」，它会用 `bg` 工具启动，结束后自动接着处理

| 输入 | 作用 |
| --- | --- |
| `/bg` | 在底部输入框位置打开任务列表，`↑↓` 选择，`Enter` 看日志，`Esc` 返回或关闭 |
| `/bg pnpm run check` | 后台运行命令，支持引号和管道 |
| `/bg list` | 列出任务、ID 和运行中任务的自动检查开关 |
| `/bg logs <id>` | 直接打开日志，`↑↓` 或翻页键滚动，`f` 跟随最新输出，`y` 复制日志路径，`Esc` 关闭 |
| `/bg update <id> autoCheck off` | 关闭这个任务的自动检查。把 `off` 换成 `on` 即可开启，不重启任务 |
| `/bg kill <id>` | 确认后停止。面板里按 `k` 再按 `Enter` 也可以 |
| `/bg clear` | 隐藏已结束的任务并清除未读数，不删日志、不取消待发通知、不停止运行中的任务 |

**完成通知**：Pi 启动的任务结束时，空闲就立即跟进，忙时等排队消息处理完再合并跟进一次

清空列表后，仍可用 `/bg logs <id>` 查看本窗口保留的任务。最近 100 条已结束记录可按 ID 查询，待通知的任务不占这个限额

**自动检查**：Pi 启动的任务默认每 5 分钟唤醒模型检查进度，手动启动或重跑的任务默认关闭。检查会消耗模型额度。Pi 正忙时，等它空闲后再把到期且仍在运行的任务合并检查一次

开发服务器等常驻任务，启动时可以让 Pi 传 `autoCheck: false`。运行中也可以直接说「关闭任务 ab12 的自动检查」。你和 Pi 修改的是同一个开关，以最后一次设置为准，不影响进程、超时或结束通知

**`/bg` 命令和 `bg` 工具默认都不限时。** Pi 调用工具时可以指定 `timeoutSeconds`。例如，`timeoutSeconds: 120` 表示任务运行满 2 分钟还没结束，就停止任务并标记为失败

任务只属于当前窗口。关闭面板不会停止任务，`/reload`、切换会话或退出会停止任务。恢复会话时不会自动重启。选中已结束的任务，按 `r` 可手动重跑。ID 可以只写能唯一匹配的前几位。命令以 `list`、`logs`、`update`、`kill`、`clear` 或 `help` 开头时，用 `/bg -- <命令>`

<details>
<summary>日志位置、自动清理和配置</summary>

日志保存在 `~/.pi/agent/cache/bg/`（设置了 `PI_CODING_AGENT_DIR` 时跟随该目录）。超过上限会滚动保留最近输出，不会停止任务。每个窗口首次启动任务时清理过期日志，跳过所属 Pi 进程仍在运行的文件

```jsonc
{
  "@jl-org/pi-exts": {
    "bg": {
      "enabled": true,             // 启用 /bg 命令和 bg 工具；与其他同名插件二选一
      "showStatus": true,          // 底部显示运行中和未读结果的数量
      "checkIntervalSeconds": 300, // 自动检查间隔（秒），仅读取用户配置
      "maxLogBytes": 20971520,     // 每个任务的日志上限，单位字节，范围 1–128 MiB
      "ttlDays": 7                 // 保留天数（1–365），跨项目清理，只读用户配置
    }
  }
}
```

</details>

### /schedule

直接说「20 分钟后提醒我看构建结果」，或输入 `/schedule`，按 `a` 新建任务。**任务只在这个会话打开时运行**

![/schedule 定时任务管理面板](https://github.com/beixiyo/pi-exts/releases/download/media/schedule.png)

**`+5m` 是 5 分钟后执行一次，`5m` 是每 5 分钟执行一次**

| 直接输入 | 什么时候执行 |
| --- | --- |
| `/schedule +20m 提醒我看构建结果` | 20 分钟后，只提醒一次 |
| `/schedule 5m 检查构建进度` | 每 5 分钟检查一次 |
| `/schedule +5m /status` | 5 分钟后发送 `/status` 命令 |
| `/schedule at 18:00 总结今天的改动` | 下次到 18:00 时执行一次 |
| `/schedule daily 09:00 @file:.pi/tasks.md` | 每天 9 点读清单、做任务并更新进度 |
| `/schedule weekdays 09:30 查看待审的 PR` | 周一到周五早上 9:30 |

在面板里选中任务，按 `Enter` 看运行记录和接下来最多 3 次的执行时间

**`dispatched` 只表示命令已发出，不代表执行成功。** 例如，定时运行 `/status` 后，看看聊天里有没有出现[状态卡](#status)

如果 Pi 正忙、有弹窗或输入框里还有草稿，任务会等到空闲再执行。错过多次只补一次。重复任务默认 7 天后过期，连续失败 3 次会暂停

<details>
<summary>查看倒计时、暂停、恢复、立即执行和删除</summary>

输入 `/schedule widget on` 在输入框下方显示倒计时。面板中按 `p` 暂停或恢复、`r` 立即执行、`d` 删除

也可以直接输入命令。用 `/schedule list` 查看已启用的任务，`/schedule list all` 查看全部。把下面的 `<id>` 换成列表里的任务 ID

- `/schedule pause <id>` 暂停，`/schedule resume <id>` 恢复
- `/schedule run <id>` 额外执行一次，Pi 正忙时会排队
- `/schedule del <id>` 删除任务。`/schedule clear` 只清理已完成和已过期的任务

</details>

<details>
<summary>退出 Pi、切换会话或同时开两个窗口会怎样？</summary>

- `/resume` 回到原会话，任务也会恢复。`/tree` 切换分支不会回退任务。`/new`、`/fork` 和 `/clone` 都从空列表开始，即使目录相同也不共享任务
- 同一会话只在第一个窗口运行和管理任务，第二个窗口仍能聊天。要换窗口，先关闭第一个窗口，再重新打开会话。只输入 `/reload` 不会接管
- 新会话要先发一条聊天消息才会保存。只运行本地 `/schedule` 命令就退出，或用 `--no-session` 启动，任务都不会保留。打印模式（`-p`）和 JSON 模式不会自动执行任务
- 如果 Pi 在记下本次执行后、实际发送前崩溃，这一次可能漏掉。先检查结果，再决定是否手动补跑。旧版项目任务文件不会被读取或删除

</details>

<details>
<summary>定时使用技能和提示词模板，或用 cron 指定时间</summary>

与 `/status` 这类扩展命令不同，技能和提示词模板通常需要 AI 回复。Pi 会等回复结束再记录结果

如果习惯用 cron，`30 9 * * 1-5` 和 `weekdays 09:30` 都表示周一到周五早上 9:30。Pi 优先按 6 段（含秒）读取，再尝试 5 段。任务内容以数字开头时，用 `::` 分隔，例如 `/schedule 0 9 * * * :: 1 项待检查`

</details>

<details>
<summary>定时任务设置</summary>

```jsonc
{
  "@jl-org/pi-exts": {
    "schedule": {
      "enabled": true,                    // 启用定时任务
      "commandName": "schedule",          // 你输入的命令名；false 关闭命令
      "toolName": "schedule",             // AI 调用的工具名；false 关闭工具
      "maxJobs": 20,                      // 同时启用的任务数上限（1–100）
      "minIntervalMs": 10000,             // 最短重复间隔（1,000–3,600,000 毫秒）
      "defaultTtlMs": 604800000,          // 重复任务有效期（毫秒）：7 天，最长 365 天，0 不过期
      "tickMs": 1000,                     // 每隔多久检查一次（500–10,000 毫秒）
      "deferWhileTyping": true,           // 输入框有草稿时推迟执行
      "pauseOnAbort": false,              // 按 Esc 只停止本次；true 也暂停后续执行
      "maxConsecutiveErrors": 3,          // 连续失败几次后暂停（1–50）；0 不暂停
      "allowRecurringFromTrigger": false, // 允许定时任务创建新的重复任务
      "expandCommands": true,             // 识别以 / 开头的命令、技能和提示词模板
      "nlFallback": "agent",              // 时间格式不明时，agent 让 AI 解析，error 报错
      "widget": "off",                    // 输入框下方的任务列表：off 隐藏，compact 显示
      "showStatus": true,                 // 在状态栏显示倒计时
      "timezone": ""                      // 留空用本机时区，也可填 Asia/Shanghai
    }
  }
}
```

</details>

### ask_user

需要你做决定时，Pi 可以用 `ask_user` 弹窗提问。你可以选现成答案，也可以自己写

<!-- screenshot: ? 图标头部、多选复选框、None of the above、自定义输入框与紧凑符号提示 -->
![ask_user](https://github.com/beixiyo/pi-exts/releases/download/media/ask-user.png)

- `↑` / `↓` 选答案，多选时按 `Tab` 勾选。都不选就勾 `None of the above`（以上都不选）
- `Enter` 确认答案，最后一题确认后提交。`Alt+←` / `Alt+→` 切换问题，之前的输入会保留。改过的答案要重新确认，漏答会自动跳回
- `Esc` 取消，只保留已确认的答案。没回答不代表同意

<details>
<summary>输入快捷键、批量提问和提示文字</summary>

输入框自动换行。`←` / `→` 移动光标，`Shift+Enter` 或 `Ctrl+J` 插入换行。没有选项时，`↑` / `↓` 在文本行之间移动

按键提示中，`^` 是 Ctrl，`⌥` 是 Alt，`⇧` 是 Shift，`⌘` 是 Super，`↵` 是 Enter

工具可用 `questions: [...]` 一次提多题。多选题（`multiple: true`）可以同时提交选项和自填答案。留空按 `Enter` 会提示补答；选 `None of the above` 会返回 `(none selected)`。纯文本题可以留空

弹窗只在交互式终端中可用。`-p`、RPC 和 JSON 模式下调用会返回错误

工具没指定输入提示时，使用下面的 `placeholder`：

```json
{
  "@jl-org/pi-exts": {
    "askUser": {
      "placeholder": "Custom answer (empty = use selection)"
    }
  }
}
```

</details>

### /yank

想从长回复里只复制一段代码？输入 `/yank`，按 `Tab` 切到 `codes`，选中后按 `Enter`

<!-- screenshot: answers 模式下展开多代码块 -->
![/yank](https://github.com/beixiyo/pi-exts/releases/download/media/yank.png)

- `Tab` 在 `answers`（回复）、`codes`（代码块）和 `questions`（你的消息）之间切换
- 在 `answers` 中按 `→` 展开代码块，按 `←` 收起
- 直接打字，按标题和描述模糊搜索。用 `↑` / `↓` 移动。`Enter` 或鼠标点击复制，`Esc` 取消

<details>
<summary>默认列表、预览宽度和数量上限</summary>

```jsonc
{
  "@jl-org/pi-exts": {
    "yank": {
      "maxTurns": 20,             // 提问和回复各显示多少条
      "maxUnits": 300,            // 列表总条数上限
      "previewWidth": 48,         // 首行预览宽度（列）
      "maxVisible": 12,           // 同时显示的行数
      "defaultMode": "answers"    // 默认列表：answers 回复、codes 代码块、questions 提问
    }
  }
}
```

</details>

### /rename

第一次回复后，Pi 会根据你的第一条消息给会话起名，不会覆盖已有标题

- `/rename 登录页排查`：直接把标题改为「登录页排查」
- `/rename`：根据最近的对话重新起名

<details>
<summary>单独指定起标题的模型</summary>

默认用 Pi 的默认模型，未设置时用当前会话的模型。也可以单独选一个费用更低的模型：

```jsonc
{
  "@jl-org/pi-exts": {
    "autoRename": {
      "model": "zai/glm-5.3-flash",    // 格式：provider/model 或 provider/model:thinking
      "thinkingLevel": "minimal",      // 思考强度：off、minimal、low、medium、high、xhigh、max
      "maxLen": 24                     // 标题最多多少个字符
    }
  }
}
```

</details>

### /status

输入 `/status` 查看会话名、ID、文件路径、工作目录、Git 分支、模型和上下文用量。要在另一个终端继续，运行 `Resume` 那一行的命令。如果还没显示命令，先发一条消息保存会话

<!-- screenshot: 会话状态卡片与高亮恢复命令 -->
![/status](https://github.com/beixiyo/pi-exts/releases/download/media/status.png)

卡片留在聊天记录里，不发给模型。默认会把整张卡片的文字复制到剪贴板；不想自动复制，把 `copyToClipboard` 改为 `false`

```json
{ "@jl-org/pi-exts": { "statusCard": { "copyToClipboard": true } } }
```

### 状态栏

左侧显示模型、思考强度和 Git 分支，右侧显示上下文用量和当前服务商的配额。比如 `ctx 42% 84K` 表示已用约 8.4 万个 token，占当前模型上下文容量的 42%

<!-- screenshot: 左侧 model/thinking/branch，右侧 context% + 配额，第二行扩展 statusRow 与边框会话名徽标 -->
![statusline](https://github.com/beixiyo/pi-exts/releases/download/media/statusline.png)

切换模型时，Pi 会刷新对应的配额。会话名显示在输入框边框上，兼容 [pi-vim](https://www.npmjs.com/package/pi-vim)

<details>
<summary>支持哪些服务？为什么没显示配额？</summary>

- 支持 GLM Coding Plan（zai）、Codex 订阅（通过 ChatGPT 登录）、OpenRouter、DeepSeek 和 OpenAI API。使用 Antigravity CLI 的 ACP 模型时，通过 `agy` 查询用量
- OpenRouter 查余额需要管理密钥（`OPENROUTER_MANAGEMENT_KEY`），OpenAI API 查本月费用需要管理员密钥（`OPENAI_ADMIN_KEY`）。没有相应权限或查询失败时，不显示这一项
- 排查时用 `QUOTA_DEBUG=1 pi` 启动，查看 `/tmp/quota-debug.log`

</details>

<details>
<summary>状态栏布局、颜色和用量格式</summary>

```jsonc
{
  "@jl-org/pi-exts": {
    "statusline": {
      "left": [              // 按顺序显示，左侧还可加 sessionName
        // 颜色可用主题色名或十六进制值
        { "type": "model", "color": "#4aa5f0" },
        { "type": "thinking", "color": "#c678dd" },
        { "type": "branch", "color": "#98c379" }
      ],
      "right": [             // 右侧的用量和配额可用 auto 自动变色
        { "type": "context", "color": "auto" },
        { "type": "quota", "color": "auto" }
      ],
      // pct-used  → ctx 42% 84K     pct        → ctx 42% used
      // pct-total → ctx 42%/200K    used-total → ctx 84K/200K
      "contextStyle": "pct-used",
      "labels": {              // 自定义文字，配额也使用 used
        "ctx": "ctx", "used": "used", "thinking": "thinking", "noModel": "no-model"
      },
      "autoLevels": {          // color 为 auto 时按用量变色
        "warnAt": 70, "dangerAt": 90,     // 达到 70% 用 warn，达到 90% 用 danger
        "normal": ["#4aa5f0", "#6dc7a8", "#42b3c2", "#98c379"],  // 平时轮换使用
        "warn": "#e5c07b",
        "danger": "#c24038"
      },
      // 左、右两侧的分隔符和颜色
      "separator": { "left": " · ", "right": "  ", "color": "#7f848e" },
      // 第二行显示其他扩展的状态
      "statusRow": { "enabled": true, "color": "muted" },
      "hiddenStatusKeys": [],     // 填入要隐藏的扩展状态名
      "quotaRefreshMs": 60000,    // 查询配额的最短间隔（毫秒），默认 60 秒
      "badge": {                  // 输入框边框上的会话名
        "enabled": true,
        "bg": "#4aa5f0",          // 背景色；不填 fg 时自动选择文字颜色
        "maxWidth": null          // null 表示跟随输入框宽度
      }
    }
  }
}
```

</details>

### 句中补全

写到一半也能查命令，不必移回行首。在空格后输入：

- `$cmd`：自动列出匹配的技能。比如输入 `请用 $rev` 查找名称包含 `rev` 的技能
- `/cmd` 再按 `Tab`：列出匹配的扩展命令、提示词模板和技能

<!-- screenshot: 句中打 $ 触发 skill 补全 -->
![slash anywhere](https://github.com/beixiyo/pi-exts/releases/download/media/slash-anywhere.png)

选中后，Pi 把 `/命令名` 插入句子，**不会立即执行**。行首的 `/` 仍使用 Pi 原来的命令和参数补全

<details>
<summary>修改触发符和候选类型</summary>

```jsonc
{
  "@jl-org/pi-exts": {
    "slashAnywhere": {
      "autoTriggerChars": ["$"],  // 每项一个触发符；句中 / 仍需按 Tab
      "autoSources": ["skill"]    // 可组合 skill（技能）、extension（命令）、prompt（模板）
    }
  }
}
```

</details>

### 引用项目代码

在行首或空格后输入 `#create`，就能看到匹配的函数、类型和文件位置。选中后会插入类似 `#createDebug lib/debug.ts:12` 的文字。只打 `#` 不会搜索

<!-- screenshot: 输入 #p 触发项目符号补全，显示类型、文件位置与签名详情 -->
![symbol reference](https://github.com/beixiyo/pi-exts/releases/download/media/symbol-reference.png)

默认使用 [vv-mcp.nvim](https://github.com/beixiyo/vv-mcp.nvim) 提供的 `vv-mcp`。请确认终端能运行这个命令。项目里的自定义命令只在你信任该项目后生效

<details>
<summary>调整搜索，或换用自己的命令行工具</summary>

```jsonc
{
  "@jl-org/pi-exts": {
    "symbolReference": {
      "enabled": true,       // 启用 # 补全
      "debounceMs": 80,      // 停笔多久后开始搜索（毫秒）
      "timeoutMs": 30000,    // 单次搜索最多等待多久（毫秒）
      "maxResults": 50,      // 最多显示多少条结果
      // 命令和参数支持开头的 ~、~/ 和环境变量 $VAR、${VAR}，$$ 表示一个 $
      // 未定义的变量保留原文，查询词不做替换
      "command": [           // 首项是程序，后面每项是一个参数，不经过 Shell
        "vv-mcp", "lsp",
        "--operation", "workspace_symbols",
        "--uri", "{cwd}",              // 会话目录
        "--query", "{query}",          // 去掉 # 的查询词
        "--output-format", "json",
        "--max-results", "{limit}"     // 结果数量上限
      ],
      // {path} 相对于会话目录。还可用 {character}、{kind}、{container}、{detail}
      "insertTemplate": "#{name} {path}:{line}"
    }
  }
}
```

自定义工具向标准输出写入 JSON 数组，例如：

```json
[{"name":"createDebug","path":"lib/debug.ts","line":12,"character":17,"kind":"Function"}]
```

必须提供 `name`、`path`、`line`。行、列从 1 开始，省略 `character` 时默认为 1。没有有效位置的结果会被跳过。也支持 `vv-mcp` 的格式：

```json
{ "symbols": { "lib/debug.ts": [{ "name": "createDebug", "range": "12:17-12:28", "kind": "Function" }] } }
```

没找到时输出 `[]` 或 `{"symbols":{}}`。出错时用非零退出码，并把原因写到标准错误。每个会话最多提醒一次，继续输入可以重试

</details>

### 工具与代码块图标

文件按名称或扩展名显示图标，比如 `package.json`、`.ts` 和 `.rs`。对于 `cd app && pnpm test`，Pi 会跳过 `cd`，显示 `pnpm` 的图标。无法识别的命令用 `sh`。代码块上方会显示语言名和图标

<!-- screenshot: 文件编辑、Shell 命令、codemode 子调用汇总与围栏代码块的 Nerd Font 图标 -->
![tool icons](https://github.com/beixiyo/pi-exts/releases/download/media/tool-icons.png)

Pi、ACP 和 MCP 工具都支持图标。`ask_user` 显示 `?`，`codemode` 会列出它用过的工具图标，重复的只显示一次

图标变成方块时，请把终端字体换成 Nerd Font，或把 `enabled` 改为 `false`

```json
{ "@jl-org/pi-exts": { "toolIcons": { "enabled": true } } }
```

### 折叠工具调用和思考过程

工具运行时可以看到进度和思考内容，结束后连续的步骤会折成一行。点摘要看列表，再点其中一项看详情。遇到新消息或报错会另起一组

<table>
  <tr>
    <th>折叠前</th>
    <th>折叠后，点击查看详情</th>
  </tr>
  <tr>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/tool-group-before.png" alt="Pi 逐条显示工具和思考过程" width="420" /></td>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/tool-group-after.png" alt="安装 tool-group 后的分组折叠效果" width="420" /></td>
  </tr>
</table>

- `Ctrl+O` 展开或收起工具输出，`Ctrl+T` 切换思考内容的显示
- `/tool-group` 或 `/tool-group toggle` 切换所有分组。也可把 `toggle` 换成 `expand`（展开）、`collapse`（收起）、`thinking`（切换思考内容）或 `status`（查看统计）

<details>
<summary>分组、展开方式和配色设置</summary>

```jsonc
{
  "@jl-org/pi-exts": {
    "toolGroup": {
      "enabled": true,                     // 启用分组
      "defaultCollapsed": true,            // 运行结束后自动折叠
      // 运行中：show-running 只显示正在执行的工具，expand-group 展开整组，collapse 收起整组
      "runningBehavior": "show-running",
      "minGroupSize": 1,                   // 连续调用多少次才分组（1–50）
      "soloFoldTools": ["codemode"],       // 即使单独调用也折叠的工具
      "alwaysVisibleTools": ["ask_user"],  // 始终单独显示的工具
      "keepErrorsVisible": true,           // 折叠后仍显示一行错误摘要
      "foldThinking": true,                // 思考结束后自动折叠
      "thinkingRunningBehavior": "show",   // 思考时：show 实时显示，collapse 收起
      "absorbThinking": true,              // 把思考过程并入工具组
      "showThinkingCount": true,           // 摘要显示思考次数
      "showThinkingPreview": true,         // 折叠时预览思考内容
      "expandNativeOnMemberOpen": false,   // 点开工具时一并展开完整输出
      "showIcons": true,                   // 显示图标，省略时跟随 toolIcons.enabled
      "showDuration": true,                // 显示耗时
      "showCodemodeChildren": true,        // 显示 codemode 内部的工具调用次数
      "maxSummaryItems": 5,                // 摘要最多显示几种工具（1–20）
      "maxCodemodeSummaryItems": 4,        // codemode 摘要最多显示几种工具（1–20）
      "paddingY": 1,                       // 上下各留几行空白（0–3）
      // 可用主题色名、#RRGGBB、oklch、okhsl 或 transparent
      "colors": {
        "headerBg": "selectedBg",          // 分组标题背景
        "errorHeaderBg": "toolErrorBg",    // 报错时的标题和错误摘要背景
        "listBg": "customMessageBg",       // 展开后的列表背景
        "thinkingBg": "toolPendingBg"      // 独立思考摘要的背景
      },
      "commandName": "tool-group"          // 命令名；false 关闭命令
    }
  }
}
```

</details>

### 代码改动高亮

Pi 用 `edit` 改文件后，新增和删除的行会用不同底色标出，具体改过的词颜色更深。展开工具组里的 `edit` 也能看到

<table>
  <tr>
    <th>原来的对比</th>
    <th>启用高亮后</th>
  </tr>
  <tr>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/diff-highlight-before.png" alt="原生 Pi diff" width="420" /></td>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/diff-highlight-after.png" alt="安装 diff-highlight 后的 diff" width="420" /></td>
  </tr>
</table>

可用宽度达到 110 列时，左边显示修改前，右边显示修改后。窗口较窄时改用单栏

![宽屏并排显示修改前后的代码](https://github.com/beixiyo/pi-exts/releases/download/media/diff-highlight-split.png)

<details>
<summary>调整布局、配色和语言识别</summary>

```jsonc
{
  "@jl-org/pi-exts": {
    "diffHighlight": {
      "enabled": true,                   // 启用改动高亮
      "layout": "auto",                  // 布局：auto 自动、split 双栏、unified 单栏
      "splitMinWidth": 110,              // 自动切换到双栏的宽度（60–300 列）
      "appearance": "auto",              // 配色：auto 跟随主题、dark 深色、light 浅色
      // 背景可用主题色名、#RRGGBB、oklch、okhsl 或 transparent
      "cardBg": "toolPendingBg",         // 卡片背景；native 恢复原背景
      "fallbackBg": "transparent",       // 对比单独显示时的背景；card 跟随卡片
      "fullBleed": true,                 // 行背景铺到两侧边缘
      "dark": {                          // 深色主题的背景色
        "addLine": "#323C33",            // 新增行
        "delLine": "#2D1615",            // 删除行
        "addWord": "#3E5633",            // 新增的词
        "delWord": "#621D21"             // 删除的词
      },
      "light": {                         // 浅色主题也可以直接指定上面四种颜色
        "lineMix": 0.12,                 // 增删行底色的深浅
        "wordMix": 0.28                  // 改动词底色的深浅
      },
      "wordDiff": {
        "enabled": true,                 // 突出显示改过的词
        "minSimilarity": 0.25,           // 两行相似度低于此值就跳过（0–1）
        "maxTokens": 240,                // 每行最多比较多少个词或符号（1–1,000），超限跳过
        "pairing": "equal"               // equal 仅在增删行数相等时对比；none 关闭
      },
      "tabWidth": 3,                     // Tab 占几个空格（1–16）
      "indentWrappedLines": true,        // 折行后对齐代码缩进
      // 也支持 Markdown、.env.* 以及 HTML、Vue、Svelte 中的 <script> 和 <style>
      "syntax": {
        "enabled": true,                 // 启用语法高亮
        "plainFg": "text",               // 无语法高亮时，增删行的文字颜色
        "contextFg": "toolDiffContext",  // 无语法高亮时，未改动行的文字颜色
        // 按文件名或后缀指定语言，false 表示不高亮
        "filenames": {},                 // 例如 {".myrc":"bash","Dockerfile":false}
        "extensions": {}                 // 例如 {"mts":"typescript","txt":false}
      }
    }
  }
}
```

</details>

### 行内代码背景

给回复中的行内代码（如 `npm test`）加底色，不影响多行代码块。效果见[安装前后对比](#安装前后对比)。`fg` 是文字颜色，`bg` 是背景色

```json
{
  "@jl-org/pi-exts": {
    "mdCodeBg": {
      "enabled": true,
      "fg": "#42b3c2",
      "bg": "#313244"
    }
  }
}
```

### ACP

通过 ACP（Agent Client Protocol），你可以在 Pi 里使用其他编程助手，实时查看输出、确认工具权限。以 OpenCode 为例：

1. 先在终端安装并登录 OpenCode
2. 把下面的配置加到 `~/.pi/agent/settings.json`
3. 在 Pi 里输入 `/reload`，再用 `/model` 选择 `acp` 下的模型

```json
{
  "@jl-org/pi-exts": {
    "acp": {
      "agents": {
        "opencode": { "command": "opencode", "args": ["acp"] }
      }
    }
  }
}
```

模型列表缓存 24 小时。只看到 `Backend default` 时可以使用默认模型，或用 `/acp-refresh` 刷新列表

`/resume` 能否续聊取决于对方是否支持。`/tree` 切换分支或 `/fork` 会开启新的 ACP 会话，不会还原磁盘上的文件

<details>
<summary>同时配置 agy 和 OpenCode，设置权限和脚本</summary>

```jsonc
{
  "@jl-org/pi-exts": {
    "acp": {
      "agents": {
        "agy": {
          // 默认沿用命令行登录，也可用 authMethod 指定认证方式
          "command": "agy",         // 启动程序
          "args": ["acp"],          // 启动参数
          // false 每次询问；true 或 "allow_once" 每次自动选择“仅允许这一次”
          // "allow_always" 自动选择“始终允许”，范围和时长由助手决定
          // 如果助手没有提供对应选项，Pi 会取消请求
          "autoApproveTools": false,
          "env": {},                // 传给程序的环境变量
          "timeoutMs": 15000,       // 连接或恢复会话的超时（毫秒）
          "hooks": [                // 按事件运行脚本，不需要时删掉 hooks
            {
              "events": ["tool_call_update"],    // 触发脚本的事件
              "command": "node",                 // 运行脚本的程序
              "args": ["/path/to/acp-hook.mjs"]  // 换成自己的脚本路径
            }
          ]
        },
        "opencode": { "command": "opencode", "args": ["acp"] }
      }
    }
  }
}
```

环境变量 `PI_ACP_AGENTS` 可按名称覆盖配置。例如 `{"agy":null}` 只禁用 `agy`

</details>

<details>
<summary>ACP 脚本会收到什么数据？</summary>

当 `events` 匹配 `update.sessionUpdate` 时，Pi 在会话的工作目录运行脚本，通过标准输入传入一行 JSON。比如文件编辑完成时，可能收到：

```json
{
  "agentId": "agy",
  "cwd": "/workspace/demo",
  "sessionId": "session-42",
  "update": {
    "sessionUpdate": "tool_call_update",
    "toolCallId": "call-7",
    "status": "completed",
    "content": [
      {
        "type": "diff",
        "path": "/workspace/demo/main.ts",
        "oldText": "before",
        "newText": "after"
      }
    ]
  }
}
```

`agentId` 对应配置里的名字。`sessionId` 属于外部助手，不是 Pi 的会话 ID。[ACP 更新](https://agentclientprotocol.com/protocol/v1/prompt-turn)中的 `status` 和 `content` 可能省略或分开发送，可用 `toolCallId` 对应起来

脚本运行时助手会继续工作。不要让两者同时改写同一个文件

</details>

## pretty-cat 主题

在 `/settings` 里选择 `pretty-cat`，或把下面的 `theme` 放在 `settings.json` 最外层。主题基于 Tokyo Night，和状态栏、行内代码的默认配色一致

```json
{ "theme": "pretty-cat" }
```

不想加载主题？在 `pi config` 里关掉，或把 `packages` 数组中的安装项改为：

```json
{ "source": "npm:@jl-org/pi-exts", "themes": [] }
```

## 隐私与权限

- **模型请求**：自动起名会把第一条消息发给起标题的模型。单独输入 `/rename` 会用最近的对话。定时任务可以像普通请求一样调用工具、修改文件，创建前请确认任务内容
- **本地程序**：ACP、脚本和 `#` 补全会运行你配置的程序。只使用可信命令。默认的 `vv-mcp` 可能启动 Neovim
- **后台任务**：`bg` 和 `/bg` 按你的本机权限运行 Shell 命令，不是沙箱。命令和日志可能含敏感信息；模型可以读取任务输出
- **剪贴板**：`/yank`、`/status`（默认开启复制）、`/bg` 和 `/changes` 里的 `y` 会复制内容。分享前请检查本地路径和会话信息

<details>
<summary>本地文件和配额查询</summary>

- 扩展读取 Pi 的配置与会话记录。会话名和定时任务保存在会话里，旁边的临时锁文件防止两个窗口重复执行。模型列表和文件改动缓存分别放在 `~/.pi/agent/acp-catalog/` 和 `~/.pi/agent/changes/`
- 状态栏只向当前服务商查询配额，使用 `auth.json` 中的登录信息或对应环境变量，不会改写 `auth.json`。查询地址包括 `api.z.ai`、`open.bigmodel.cn`、`chatgpt.com/backend-api/wham/usage`、`openrouter.ai`、`api.deepseek.com` 和 `api.openai.com`。使用 `agy` 时通过它的 `/usage` 命令查询
- 在 tmux 中，扩展通过 OSC 52 把复制的内容交给终端

</details>

## 我常用的其他包

| 包 | 功能 |
| --- | --- |
| [`pi-subagents`](https://www.npmjs.com/package/pi-subagents) | 把任务分给多个助手，或用脚本安排执行顺序 |
| [`pi-vim`](https://www.npmjs.com/package/pi-vim) | 在 Pi 输入框使用 Vim 键位 |
| [`@ff-labs/pi-fff`](https://www.npmjs.com/package/@ff-labs/pi-fff) | 模糊搜索文件名和文件内容 |

把想用的包加到 `settings.json` 的 `packages` 数组里：

```json
{
  "packages": [
    "npm:pi-subagents",
    "npm:pi-vim",
    "npm:@ff-labs/pi-fff"
  ]
}
```
