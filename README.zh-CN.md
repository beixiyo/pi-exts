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

> 让 [Pi 编码代理](https://github.com/earendil-works/pi-coding-agent)更好看、更好用：ACP 接入、带厂商配额的状态栏、Nerd Font 工具与代码块图标、`ask_user` 弹窗、`/yank` 复制、句中 `$` / `#` 补全与 Tokyo Night 主题

## 安装前后对比

<table>
  <tr>
    <th>Before — 原生 pi</th>
    <th>After — 安装 <code>@jl-org/pi-exts</code></th>
  </tr>
  <tr>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/before.png" alt="原生 pi" width="420" /></td>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/after.png" alt="安装 pi-exts" width="420" /></td>
  </tr>
</table>

## 安装

```bash
pi install npm:@jl-org/pi-exts

# 先试用，不写入配置
pi -e npm:@jl-org/pi-exts
```

也可以把 `@jl-org/pi-exts` 加进 `~/.pi/agent/settings.json` 的 `packages` 数组；加 `-l` 则只装进单个项目（`.pi/settings.json`）：

```jsonc
{
  "packages": ["npm:@jl-org/pi-exts"]
}
```

## 本地开发

直接从本地 clone 安装——pi 直接加载 TypeScript 源码（无构建步骤），改完 `/reload` 即生效：

```bash
git clone https://github.com/beixiyo/pi-exts.git
pi install ./pi-exts          # 本地路径写入 settings
pi -e ./pi-exts               # 或临时试跑工作区，不落盘
```

## 只启用部分扩展

本包含 12 个扩展，三种方式精确控制启用哪些：

**1. 交互式** —— 安装后在 `pi config` 里逐个开关

**2. 白名单** —— 在 `settings.json` 里只列出想要的扩展：

```jsonc
{
  "packages": [
    {
      "source": "npm:@jl-org/pi-exts",
      "extensions": ["extensions/yank/index.ts", "extensions/statusline/index.ts"]
    }
  ]
}
```

**3. 排除法** —— 全量加载，黑名单排除：

```jsonc
{
  "packages": [
    { "source": "npm:@jl-org/pi-exts", "extensions": ["!extensions/statusline/index.ts"] }
  ]
}
```

## 内容一览

| 扩展 | 提供 | 功能 |
|------|------|------|
| `ask-user` | `ask_user` 工具 | 一次调用依次弹窗提问——选项 + 自定义答案、单选/多选，规整 Q/A 结果返回 |
| `yank` | `/yank` | 选择并复制回复/代码块/问题——树形选择器，支持模式切换、展开收起、模糊过滤 |
| `rename` | `/rename` | 首轮对话后自动命名会话（可用低成本模型）；`/rename <标题>` 手动命名 |
| `status` | `/status` | 会话信息卡片（恢复命令、工作目录、模型、上下文用量）——自动复制到剪贴板，方便其他 Agent 接力 |
| `statusline` | footer | 彩色状态栏：模型、思考级别、git 分支、扩展状态、上下文用量、厂商配额 |
| `slash-anywhere` | 补全 | 句中触发 `/命令` 与 skill 补全（`$cmd` 自动、`/cmd` + Tab 手动） |
| `symbol-reference` | `#` 补全 | 输入项目符号名，插入带文件位置的引用；CLI 可替换 |
| `md-code-bg` | 渲染 | markdown 行内代码背景色 |
| `acp` | `acp/*` 模型 | 在 Pi 中驱动 ACP v1 stdio agent，支持流式输出、权限审批和会话恢复 |
| `tool-icons` | 渲染 | 为 Pi 原生工具、MCP 工具和代码块加 Nerd Font 图标 |
| `tool-group` | 渲染 / `/tool-group` | 按对话正文分段合并工具调用与 `codemode`，三层展开、运行中显示、跑完自动折叠 |
| `diff-highlight` | 渲染 | 为 `edit` 工具的 diff 提供语法高亮、中性底色全宽行底与词级背景高亮 |

所有配置统一放在 `~/.pi/agent/settings.json` 的 `"@jl-org/pi-exts"` 顶级对象下，**全部可省略**

## 各扩展说明

### ACP Provider

安装并登录 ACP CLI，然后在用户级 `~/.pi/agent/settings.json` 中配置：

```jsonc
{
  "@jl-org/pi-exts": {
    "acp": {
      "agents": {
        "agy": {
          "command": "agy",
          "args": ["acp"],
          "autoApproveTools": false, // false 手动；true 或 "allow_once" 每次选仅本次允许；"allow_always" 始终允许
          "env": {},                 // 可选：子进程环境变量
          "timeoutMs": 15000, // 可选：单个设置或恢复请求的超时（毫秒）
          "hooks": [
            { "events": ["tool_call_update"], "command": "node", "args": ["/path/to/acp-hook.mjs"] }
          ]
          // 如需指定认证方式，添加 "authMethod"；默认沿用 CLI 登录
        },
        "opencode": { "command": "opencode", "args": ["acp"] }
      }
    }
  }
}
```

- `/model`：选后端公布的具体模型；没有可用目录时显示 `Backend default`。模型目录缓存 24 小时
- `/acp-refresh`：立即刷新 ACP 模型列表
- `/resume`：后端支持时续聊；`/tree` 回溯或 `/fork` 后开启新 ACP 会话，不回滚文件

`PI_ACP_AGENTS` 可按 agent 覆盖配置，值为 `null` 可禁用该 agent。自动审批只选指定选项；后端未提供则取消。`allow_always` 的生效范围和持久化由后端决定

**ACP Hooks**：`events` 匹配 `update.sessionUpdate`。脚本在会话目录下运行，从 stdin 读取一行 JSON。例如后端上报编辑完成时可能收到：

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
      { "type": "diff", "path": "/workspace/demo/main.ts", "oldText": "before", "newText": "after" }
    ]
  }
}
```

`agentId` 是配置里的键，`sessionId` 是 **ACP 后端**的会话 ID，不是 Pi 会话 ID。`update` 是 SDK 校验后的 [ACP `SessionUpdate`](https://agentclientprotocol.com/protocol/v1/prompt-turn)，字段随事件而变。上例的 `status` 和 `content` 都可能缺省，也可能分开上报；需要时按 `toolCallId` 合并。脚本不会阻塞后端，不要用它并发格式化文件

### ask_user

<!-- screenshot: ? 图标头部、多选复选框、None of the above、自定义输入框与紧凑符号提示 -->
![ask_user](https://github.com/beixiyo/pi-exts/releases/download/media/ask-user.png)

agent 获得一个 `ask_user` 工具：遇到需求、行为、范围、偏好、取舍或权限不明确时，先提问再执行，不擅自猜测。代码、文档可查的事实先自行核实，仍有疑问再问。相关问题通过 `questions: [...]` 批量提出，返回规整 Q/A 结果

- **快捷键提示**采用紧凑符号：`^` = Ctrl、`⌥` = Alt、`⇧` = Shift、`⌘` = Super、`↵` = Enter；快捷键高亮，描述淡灰
- **输入框**自动折行，**Shift+Enter / Ctrl+J** 插入换行；普通 **←/→** 移动光标，**↑/↓** 切换选项（没有列表时移动文本光标）
- **Alt+←/→** 切题，保留文本、勾选和光标状态；**Enter** 确认当前题，最后一题尝试提交整组。修改过的答案需要重新确认，有未确认题时自动返回补答
- **多选题**用 **Tab** 勾选、**Enter** 提交勾选项与自定义文本；底部自动添加互斥的 **None of the above**。未勾选且未输入时 Enter 只提示，不会取消或跳过；主动勾选「不选择」返回 `(none selected)`
- **纯输入题**仍允许空文本；**Esc** 取消时只返回仍有效的已确认答案，未回答或取消不代表同意。非交互模式（`-p` / RPC / JSON）返回错误而不是弹窗

```jsonc
// ~/.pi/agent/settings.json —— 可省略
{
  "@jl-org/pi-exts": {
    "askUser": {
      "placeholder": "Custom answer (empty = use selection)" // 工具调用未带 placeholder 时编辑器上方的提示
    }
  }
}
```

### /yank

<!-- screenshot: answers 模式下展开多代码块 -->
![/yank](https://github.com/beixiyo/pi-exts/releases/download/media/yank.png)

从会话中挑选内容复制——一字不差

- **Tab** 循环切换三种模式：**answers**（每轮回复）、**codes**（全部代码块平铺）、**questions**（每轮用户消息）
- **→ / ←** 展开收起回复下的代码块（answers 模式）
- **直接输入**按标签与描述模糊过滤
- **↑↓** 移动 · **enter** 复制 · **esc** 取消（支持鼠标点击）

```jsonc
// ~/.pi/agent/settings.json —— 可省略
{
  "@jl-org/pi-exts": {
    "yank": {
      "maxTurns": 20,          // 最多展示的消息轮数（各角色独立计数）
      "maxUnits": 300,         // 列表项总数上限
      "previewWidth": 48,      // 首行摘要显示宽度（列）
      "maxVisible": 12,        // 选择器一次可见行数
      "defaultMode": "answers" // answers | codes | questions
    }
  }
}
```

### /rename

首轮请求结束后自动命名会话，用你指定的低成本模型（绝不覆盖已有名称）。`/rename <标题>` 直接命名；`/rename` 按最近对话重新生成

```jsonc
// ~/.pi/agent/settings.json —— 可省略；缺省跟随 pi 默认模型
{
  "@jl-org/pi-exts": {
    "autoRename": {
      "model": "zai/glm-5.3-flash", // "provider/model" 或 "provider/model:thinking"
      "thinkingLevel": "minimal", // off | minimal | low | medium | high | xhigh | max
      "maxLen": 24                // 标题最大字符数
    }
  }
}
```

### /status

<!-- screenshot: 会话状态卡片与高亮恢复命令 -->
![/status](https://github.com/beixiyo/pi-exts/releases/download/media/status.png)

在聊天记录中追加一张持久卡片（不进 LLM 上下文）：会话名、Session ID、会话文件、可直接粘贴的恢复命令、工作目录、git 分支、模型、上下文用量。同等信息自动复制到剪贴板——粘贴给其他 Agent 或新会话，从上次中断处无缝接力

```jsonc
// ~/.pi/agent/settings.json —— 可省略
{
  "@jl-org/pi-exts": {
    "statusCard": {
      "copyToClipboard": true // /status 时自动复制等价纯文本
    }
  }
}
```

### Statusline

<!-- screenshot: 左侧 model/thinking/branch，右侧 context% + 配额，第二行扩展 statusRow 与边框会话名徽标 -->
![statusline](https://github.com/beixiyo/pi-exts/releases/download/media/statusline.png)

声明式状态栏：左右段落列表、逐段颜色（主题语义色 / 真彩 hex / 按用量自动变色的 `auto`）、后台节流刷新的厂商配额、嵌入输入框边框的会话名徽标（装饰现有编辑器，与 [pi-vim](https://www.npmjs.com/package/pi-vim) 兼容）

主行段落——左侧：`model`、`thinking`、`branch`、`sessionName`；右侧：`context`、`quota`（展开为当前厂商的配额段）。配额厂商：GLM Coding Plan（zai）、OpenAI Codex 订阅（ChatGPT 登录，走 codex CLI `/status` 同源的 `/wham/usage` 端点）、OpenRouter、DeepSeek、OpenAI（管理 key）。配额只拉取并显示当前模型 provider 的厂商，切换模型立即重拉

排查配额不显示：`QUOTA_DEBUG=1` 启动 pi 后查看 `/tmp/quota-debug.log`（记录各厂商成功/失败/缺凭证与服务端 code+msg）

`contextStyle` —— context 段的显示风格：`pct-used`（默认，`ctx 42% 84K`，百分比 + 已用绝对值）、`pct`（`ctx 42% used`）、`pct-total`（`ctx 42%/200K`）、`used-total`（`ctx 84K/200K`）。`labels` —— 覆盖内置英文文案（`ctx`、`used`、`thinking`、`noModel`），适配你的语言；配额段的「% used」后缀同样跟随 `labels.used`

```jsonc
// ~/.pi/agent/settings.json —— 可省略；以下即完整默认值
{
  "@jl-org/pi-exts": {
    "statusline": {
      "left": [
        { "type": "model", "color": "#4aa5f0" },
        { "type": "thinking", "color": "#c678dd" },
        { "type": "branch", "color": "#98c379" }
      ],
      "right": [
        { "type": "context", "color": "auto" },
        { "type": "quota", "color": "auto" }
      ],
      "contextStyle": "pct-used",           // pct | pct-used | pct-total | used-total
      "labels": {                            // 内置文案，可按语言覆盖
        "ctx": "ctx", "used": "used", "thinking": "thinking", "noModel": "no-model"
      },
      "autoLevels": {                       // 'auto' 变色：normal 为色板按段轮换，warn/danger 统一警报色
        "warnAt": 70, "dangerAt": 90,
        "normal": ["#4aa5f0", "#6dc7a8", "#42b3c2", "#98c379"], "warn": "#e5c07b", "danger": "#c24038"
      },
      "separator": { "left": " · ", "right": "  ", "color": "#7f848e" },
      "statusRow": { "enabled": true, "color": "muted" },  // 扩展状态独立行（footer 第二行）
      "hiddenStatusKeys": [],               // statusRow 要隐藏的扩展状态键（默认不隐藏）
      "quotaRefreshMs": 60000,              // 配额刷新节流（毫秒）
      "badge": {                            // 输入框边框的会话名徽标
        "enabled": true,
        "bg": "#4aa5f0",                    // fg 缺省按背景亮度自动取对比色
        "maxWidth": null                    // null = 跟随编辑器宽度
      }
    }
  }
}
```

### Slash anywhere

<!-- screenshot: 句中打 $ 触发 skill 补全 -->
![slash anywhere](https://github.com/beixiyo/pi-exts/releases/download/media/slash-anywhere.png)

pi 只在「行首打 /」时提供命令补全。本扩展加入句中补全：空白后打 `$cmd` 自动弹层，或 `/cmd` + Tab 手动触发。`$` 通道默认**只建议 skill**（可用 `autoSources` 调整）；`/` + Tab 手动通道始终建议全部（命令、prompt、skill）。行首 `/` 的命令名与参数补全保持 pi 内置行为；例外：行内后续打 `$cmd` 的句中自动通道优先生效（如 skill 补全产物后继续引用）

```jsonc
// ~/.pi/agent/settings.json —— 可省略
{
  "@jl-org/pi-exts": {
    "slashAnywhere": {
      "autoTriggerChars": ["$"],   // 自动触发符（单个符号）；/ 始终走 Tab 手动触发
      "autoSources": ["skill"]    // $ 通道补全什么：extension | prompt | skill 任意组合
    }
  }
}
```

### 项目符号引用

<!-- screenshot: 输入 #p 触发项目符号补全，显示类型、文件位置与签名详情 -->
![symbol reference](https://github.com/beixiyo/pi-exts/releases/download/media/symbol-reference.png)

在输入框行首或空白后输入 `#create`，停止输入 80ms 后查询项目符号。裸 `#` 不查询；选中后插入如 `#createDebug lib/debug.ts:12` 的纯引用。候选显示符号类型、位置、详情

默认通过 [vv-mcp.nvim](https://github.com/beixiyo/vv-mcp.nvim) 的 `vv-mcp` CLI 查询，需要它在 PATH 中可用。也可换成自己的工具：

```json
{
  "@jl-org/pi-exts": {
    "symbolReference": {
      "enabled": true,
      "debounceMs": 80,
      "timeoutMs": 30000,
      "maxResults": 50,
      "command": ["vv-mcp", "lsp", "--operation", "workspace_symbols", "--uri", "{cwd}", "--query", "{query}", "--output-format", "json", "--max-results", "{limit}"],
      "insertTemplate": "#{name} {path}:{line}"
    }
  }
}
```

- `command` 第一项是可执行文件，其余为独立参数；不经 shell。支持 `{cwd}`（会话目录）、`{query}`（不含 `#`）、`{limit}`。命令和参数支持 `~`、`~/`、`$VAR`、`${VAR}` 展开；未定义变量保留原样，`$$` 表示字面 `$`，查询文本不展开
- `insertTemplate` 支持 `{name}`、`{path}`、`{line}`、`{character}`、`{kind}`、`{container}`、`{detail}`；绝对文件路径转成相对会话目录的路径
- 自定义工具在 stdout 输出 JSON 数组即可：`[{"name":"createDebug","path":"lib/debug.ts","line":12,"character":17,"kind":"Function"}]`。`name`、`path`、`line` 必填，行列 **1-based**；`character` 默认 1，其余描述字段可省略。也兼容 vv-mcp 的 `{ "symbols": { "文件路径": [{ "name": "…", "range": "12:17-12:28", "kind": "Function" }] } }`；无位置条目跳过，不伪造行号
- 空结果输出 `[]` 或 `{"symbols":{}}`；错误以非零退出码或 stderr 报告。失败不显示候选，每会话最多提醒一次；不缓存失败结果，后续输入仍可重试
- 配置位于 `~/.pi/agent/settings.json` 或可信项目的 `.pi/settings.json`

### 工具与代码块图标

<!-- screenshot: 文件编辑、Shell 命令、codemode 子调用汇总与围栏代码块的 Nerd Font 图标 -->
![tool icons](https://github.com/beixiyo/pi-exts/releases/download/media/tool-icons.png)

为 Pi 原生工具标题、ACP 工具卡片、MCP 工具（`mcp__*`）以及回复中的围栏代码块加上 Nerd Font 图标（基于 `vv-icons` 数据源）：

- **文件工具**（`read`、`write`、`edit`）：按特殊文件名与扩展名匹配图标（如 `package.json`、`.ts`、`.rs`）
- **Shell 命令**（`bash`、`powershell`）：自动跳过 `cd`、`export`、内联环境变量和 `#` 注释，按首个实际可执行名识别图标（如 `git`、`gh`、`pnpm`、`bun`、`vitest`、`node`、`python`、`docker`），命中时去掉 `$ `，未识别时回退为 `sh`
- **`ask_user` 与 `codemode`**：`ask_user` 显示 `?`；`codemode` 会在标题右侧实时追加去重后的子调用图标摘要
- **代码块图标**：assistant 回复中的围栏代码块上方自动显示彩色语言图标与语言名

> 终端需安装 Nerd Font；如果图标显示为方块可在配置中关闭：

```jsonc
// ~/.pi/agent/settings.json —— 可省略
{
  "@jl-org/pi-exts": {
    "toolIcons": {
      "enabled": true
    }
  }
}
```

### 工具与思考分组折叠（tool-group）

<table>
  <tr>
    <th>Before — 原生展开</th>
    <th>After — <code>tool-group</code>（折叠 + 展开第 2/3 层）</th>
  </tr>
  <tr>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/tool-group-before.png" alt="原生 pi 工具与思考平铺" width="420" /></td>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/tool-group-after.png" alt="安装 tool-group 后的分组折叠效果" width="420" /></td>
  </tr>
</table>

把连续的工具调用（含 `edit` / `write` / `codemode` / MCP 等）和思考过程按时间线原地合并折叠，中间一旦出现非空助手回答文字、用户消息或错误提示即自动断开新开区域；不改动单个工具的 `registerToolRenderer` 链，与 `tool-icons`、`diff-highlight` 及第三方扩展零冲突：

- **三层交互**：折叠态 1 行汇总（含思考计数、穿透 `codemode` 子调用计数与 `vv-icons` 图标）↔ 点击汇总行展开按时间顺序交错的每条 1 行清单 ↔ 点击某一行原地展开该工具原生卡片或完整思考正文
- **运行中显示，跑完自动折起**：工具默认露出正在运行中的条目、跑完自动收进汇总行；思考过程流式输出时实时显示，思考结束或正文出现后自动折成 1 行（点击原地展开/收起，并与 `Ctrl+T` 联动）
- **键盘与命令**：`Ctrl+O` 沿用 Pi 全局展开/收起语义；内置 `/tool-group toggle | expand | collapse | thinking | status`

```jsonc
// ~/.pi/agent/settings.json —— 全部字段可省略
{
  "@jl-org/pi-exts": {
    "toolGroup": {
      "enabled": true,
      "defaultCollapsed": true,          // 运行完成后默认折叠为 1 行汇总
      "runningBehavior": "show-running", // "show-running" | "expand-group" | "collapse"
      "minGroupSize": 1,                 // 连续 >= N 条合并成组（1..50；默认 1 让单条工具也紧凑折叠）
      "soloFoldTools": ["codemode"],     // 当 minGroupSize > 1 时，仍单独折叠的工具名列表
      "alwaysVisibleTools": ["ask_user"],// 永不进组、保持原样并切开前后分组的工具名列表
      "keepErrorsVisible": true,         // 折叠态下是否保留失败条目的单行错误摘要
      "foldThinking": true,              // 是否折叠思考过程（纯工具步骤合进组，独立思考原地折为 1 行）
      "thinkingRunningBehavior": "show", // "show"（思考中实时显示，结束即折）| "collapse"（思考中也折为 1 行）
      "absorbThinking": true,            // 纯工具步骤里的思考是否合并进所属工具组（避免切碎工具组）
      "showThinkingCount": true,         // 工具组汇总行是否显示思考次数（如 3 thoughts）
      "showThinkingPreview": true,       // 思考折叠行是否显示摘要预览文本
      "expandNativeOnMemberOpen": false, // 点开第 3 层原生卡片时是否同时展开 Pi 全量输出
      "showIcons": true,                 // 是否显示 vv-icons 图标（未配置时继承 toolIcons.enabled）
      "showDuration": true,              // 汇总行与清单行是否显示耗时
      "showCodemodeChildren": true,      // 是否穿透显示 codemode 内部子调用计数
      "maxSummaryItems": 5,              // 汇总行最多展示几种工具计数（1..20）
      "maxCodemodeSummaryItems": 4,      // codemode 括号内最多展示几种子工具计数（1..20）
      "paddingY": 1,                     // 折叠条上下内边距行数（0..3；默认 1，与 Pi 消息卡片一致）
      "colors": {                        // 支持主题背景 token | 颜色值(#RRGGBB/oklch/okhsl) | "transparent"
        "headerBg": "selectedBg",        // 正常/运行态折叠条背景
        "errorHeaderBg": "toolErrorBg",  // 有失败时的折叠条与错误摘要背景
        "listBg": "customMessageBg",     // 第 2 层展开清单抽屉背景
        "thinkingBg": "customMessageBg"  // 独立思考折叠条背景
      },
      "commandName": "tool-group"        // 斜杠命令名；设为 false 不注册命令
    }
  }
}
```

### Diff 语法高亮

<table>
  <tr>
    <th>Before — 原生 diff</th>
    <th>After — <code>diff-highlight</code></th>
  </tr>
  <tr>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/diff-highlight-before.png" alt="原生 pi diff" width="420" /></td>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/diff-highlight-after.png" alt="安装 diff-highlight 后的 diff" width="420" /></td>
  </tr>
</table>

为内置 `edit` 工具的 diff 展示层加上语法高亮与单层全宽着色（不接管工具执行逻辑）：

- **中性卡片底色**：去掉原本绿底 `toolSuccessBg`，改用中性 `toolPendingBg`（可通过 `cardBg` 自定义或恢复原生）
- **全宽单层行底 + 词级背景**：增/删行铺满卡片全宽，默认深色配色参照 `vv-git.nvim`（浅色主题自动混色），改动词叠一层稍深背景，完整保留语法高亮前景色
- **按 hunk 高亮与安全边界**：旧/新片段分别整块高亮以保留块内多行注释和字符串状态；入口净化终端控制序列、折行保留空白、词级分词按完整字素切分不拆开 Emoji 与组合字符

```jsonc
// ~/.pi/agent/settings.json —— 全部字段可省略
{
  "@jl-org/pi-exts": {
    "diffHighlight": {
      "enabled": true,
      "appearance": "auto",          // "auto" | "dark" | "light"
      "cardBg": "toolPendingBg",     // 主题背景 token | 颜色值(#RRGGBB/oklch/okhsl) | "native" | "transparent"
      "fallbackBg": "transparent",   // "transparent" | "card" | 主题背景 token | 颜色值
      "fullBleed": true,             // 增删行背景是否铺满左右 padding 全宽
      "dark": {
        "addLine": "#323C33",
        "delLine": "#2D1615",
        "addWord": "#3E5633",
        "delWord": "#621D21"
      },
      "light": {                     // 可显式指定四色，省略时按比例混入主题底色
        "lineMix": 0.12,
        "wordMix": 0.28
      },
      "wordDiff": {
        "enabled": true,
        "minSimilarity": 0.25,       // 低于阈值时跳过词级高亮（0..1）
        "maxTokens": 240,            // 单侧词级 LCS 预算上限（1..1000）
        "pairing": "equal"           // "equal" | "none"
      },
      "tabWidth": 3,                 // Tab 展开空格数（1..16）
      "indentWrappedLines": true,
      "syntax": {
        "enabled": true,
        "plainFg": "text",
        "contextFg": "toolDiffContext",
        "filenames": {},             // 如 { ".myrc": "bash", "Dockerfile": false }
        "extensions": {}             // 如 { "mts": "typescript", "txt": false }
      }
    }
  }
}
```

### 行内代码背景

markdown 行内 `` `代码` `` 以背景色渲染。fenced 代码块不受影响。效果见顶部安装前后对比图

> 注意：依赖 pi markdown 管线的 ANSI 透传行为。若 pi 更新后失效，扩展只是不再生效

```jsonc
// ~/.pi/agent/settings.json —— 可省略
{
  "@jl-org/pi-exts": {
    "mdCodeBg": {
      "enabled": true,
      "fg": "#42b3c2",   // 前景色
      "bg": "#313244"    // 背景色
    }
  }
}
```

## 主题：pretty-cat

包内附带 **pretty-cat** 主题——Tokyo Night 变体色板，statusline 与行内代码的默认配色均按它调校。在 `/settings` 里选择，或：

```jsonc
// ~/.pi/agent/settings.json
{
  "theme": "pretty-cat"
}
```

不想要主题？用 `pi config` 关掉，或直接过滤：

```jsonc
{ "source": "npm:@jl-org/pi-exts", "themes": [] }
```

## 配置作用域

所有扩展配置均位于 `settings.json` 的顶级键 `"@jl-org/pi-exts"` 下，从 `~/.pi/agent/settings.json`（全局）与 `<项目>/.pi/settings.json` 按二级扩展键合并读取（项目级仅覆盖同名扩展对象，不会冲掉全局的其他扩展配置）。修改后 `/reload` 或重启 pi 生效。非法值回退默认值——写错配置不会弄坏状态栏或命令

## 隐私与安全

- **读取**：`settings.json`、`auth.json`（只读——配额 adapter 只查自己的 API key）、经 pi API 读取会话数据
- **网络**：只访问厂商配额/计费端点（z.ai / bigmodel.cn、chatgpt.com/backend-api、openrouter.ai、api.deepseek.com、api.openai.com），且只对 `auth.json` 中存在凭证的厂商发起；外加每会话一次自动命名的 LLM 调用（用你配置的模型）
- **符号 CLI**：补全会执行配置的本地程序；请仅使用可信命令。默认 vv-mcp 可能启动受管 Neovim 实例
- **写入**：扩展自身除 pi 的会话命名 API 外不写任何文件。剪贴板写入仅发生在显式动作（`/yank`、`/status`）——tmux 内经 OSC 52 转发到真实终端
- 部分配额端点需要特定类型的 key（如 OpenRouter/OpenAI 管理 key）；没有就静默跳过该段

## 我日常在用的其他包

| 包 | 功能 |
|----|------|
| [`pi-mcp-adapter`](https://www.npmjs.com/package/pi-mcp-adapter) | MCP（Model Context Protocol）适配器——让 pi 接入任意 MCP 服务器 |
| [`pi-subagents`](https://www.npmjs.com/package/pi-subagents) | 委派与脚本化多 agent 工作流 |
| [`pi-vim`](https://www.npmjs.com/package/pi-vim) | pi 编辑器的 Vim 模态编辑 |
| [`@ff-labs/pi-fff`](https://www.npmjs.com/package/@ff-labs/pi-fff) | FFF 驱动的模糊文件与内容搜索 |

```jsonc
// ~/.pi/agent/settings.json
{
  "packages": [
    "npm:pi-mcp-adapter",
    "npm:pi-subagents",
    "npm:pi-vim",
    "npm:@ff-labs/pi-fff"
  ]
}
```
