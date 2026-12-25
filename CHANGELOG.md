# Changelog

## 1.2.0 - 2026-12-26

### 新增

- **ACP 运行中插话**：回复期间发送新消息时，支持插话的后端（如 Claude / Codex / Antigravity）会立即接管并继续，无需等整轮结束
- **RPC / ACP 宿主兼容**：`ask_user` 与 ACP 表单在非 TUI 客户端（如 `pi-acp` / Tern）下自动降级为原生选择与输入对话框

### 变更

- **`ask_user` 与 ACP 表单**：选项支持显示说明文字，清晰区分预设勾选与自定义输入；ACP 表单中的伴随自定义字段会合并到同一题展示
- **非 TUI 模式保护**：`/changes`、`/tool-group`、`/yank` 等 TUI 专属扩展在 RPC / 非交互模式下跳过追踪并给出提示；非 TTY 下禁用 OSC 52 远程剪贴板，避免污染 `stdout`

## 1.1.1 - 2026-12-20

### 变更

- **`/bg` 完成通知**：Pi 空闲时立即跟进，忙时等排队消息处理完再合并跟进一次
- **状态栏**：添加更多着色
- **`/bg clear`**：只隐藏已结束的任务并清除未读数，不取消待发通知

### 修复

- **重复唤醒**：Pi 主动停止任务或在任务结束后读过日志，不再收到重复通知。按 `Esc` 中断回复时，已积压的结果会显示并写入会话，不再触发新回复
- **`/schedule`**：修复定时任务与后台完成通知同时触发时，误将后台通知的回复结果记入定时任务历史的问题

## 1.1.0 - 2026-12-19

### 新增

- **`/changes`**：点击回复下方的摘要查看本轮改动，也可查看整个会话或 Git 工作区的改动
- **`/bg`**：后台运行命令，在底部面板查看日志、停止或重跑任务。Pi 默认定期检查自己启动的任务，结束后自动跟进。可按任务 ID 开关检查
- **`/schedule`**：支持一次性提醒、重复任务和定时检查待办清单。任务按会话保存，同一会话只由一个窗口执行

### 变更

- **代码对比**：宽屏双栏显示修改前后的代码，窄屏自动切换为单栏
- **界面提示**：状态栏支持局部配色，例如只标红后台任务的失败计数。统一 `ask_user` 和 `/yank` 的快捷键提示样式

## 1.0.0 - 2026-12-16

### 破坏性变更(BREAKING)

- **配置命名空间隔离 / Scoped Settings Namespace**：所有配置统一迁移至 `settings.json` 顶级键 `"@jl-org/pi-exts"` 下，不再读取旧顶层键（All extension settings have moved under the top-level `"@jl-org/pi-exts"` key in `settings.json`; legacy top-level keys are no longer read.）

### 新增

- **工具与思考分组折叠（`tool-group`）**：按对话正文分段合并连续工具（含 `codemode`）与思考过程；支持三层展开（全宽底色汇总条 / 1 行清单 / 原生卡片）、运行中显示跑完自动折叠、失败摘要直达、`Ctrl+O`/`Ctrl+T` 联动与 `/tool-group` 命令，通过 `settings.json` 的 `"@jl-org/pi-exts".toolGroup` 配置

### 变更

- **ACP 折叠样式统一**：复用共享折叠条样式

### 修复

- **`md-code-bg`**：按消息表面恢复主题前景/背景色，修复用户消息中行内代码后背景断层与文字变色

## 0.8.0 - 2026-12-15

### 新增

- **Diff 语法高亮**：为内置工具的 diff 提供按 hunk 语法高亮、中性卡片底色、全宽单层增删行底。支持通过 `settings.json`.`diffHighlight` 完整配置深浅色板、外层底色、词级策略、Tab 宽度与语言映射
- **`ask_user` 外部编辑器与补全**：支持 `Ctrl+g` 打开外部编辑器以及 `@` / `$` / `/` 会话补全

### 变更

- 更新中英文 README 对比截图，补充 `diff-highlight` 对比演示与配置说明

## 0.7.5 - 2026-12-08

### 修复

- 修复 `edit` 工具图标与 `/status` 路径缩写，更新文档截图

## 0.7.4 - 2026-12-07

### 新增

- 代码块显示 icon


## 0.7.3 - 2026-12-04

### 新增

- **Codemode 工具图标**：标题随子调用实时更新，按图标去重

### 变更

- **`ask_user` 图标**：扳手替换为问号 `?`
- Pi 依赖更新至 1.8.0

## 0.7.2 - 2026-11-30

### 新增

- 添加更丰富的 Nerd Font icon

## 0.7.1 - 2026-11-28

### 新增

- **ACP `agy` 订阅额度与周重置**：新增 `lib/quota/agy.ts`，通过 `agy --print /usage --output-format json` 在 statusline 展示 `5h`、`wk` 用量等信息

### 变更

- **终端阻塞状态（OSC 7501）**：ACP 权限审批补充 `blockedKind: 'permission'`，`ask_user` 与 ACP 表单问答补充 `blocked: { kind: 'question', message }`
- **statusline 配额按模型隔离**：`fetchQuotas(provider?, modelId?)` 与 `QuotaSegment.modelId` 支持按模型过滤

### 修复

- **ACP 工具快照工作目录**：旧版无锚点快照渲染器改用 `ctx?.cwd`（缺省回退 `process.cwd()`）

## 0.7.0 - 2026-11-27

### 新增

- **ACP 后端接入**：支持权限选择、共享 ask-user 表单和会话更新 hooks
- **工具图标**：ACP、Pi 原生和 MCP 工具使用 Nerd Font 图标；识别语言命令和 GitHub CLI，文件操作按扩展名区分

## 0.6.0 - 2026-11-11

### 新增

- **项目符号引用**：在行首或空白后输入 `#符号名`，防抖查询项目符号

## 0.5.0 - 2026-10-18

### 新增

- **statusline 扩展状态独立行**：其他扩展经 `setStatus` 发布的状态渲染在 footer 第二行（`statusRow` 配置）
- **配额拉取调试日志**：`QUOTA_DEBUG=1` 启动 pi 后，各厂商配额拉取的成功/失败/缺凭证写入 `/tmp/quota-debug.log`

### 变更

- **statusline 移除左段 `extensionStatus`**：由 `statusRow` 取代（breaking：旧配置中的该段会被丢弃，请改用 `statusRow`）
- **statusline 默认不再隐藏 `mcp` 状态键**：该键来自需单独安装的 mcp 插件时代，内置 pi 已不发布；`hiddenStatusKeys` 缺省为空，交由用户决定

### 修复

- **slash-anywhere 补全产物后无法二次触发**：补全产物「/命令 」使整行以 `/` 开头，其后继续打 `$` 被行首 `/` 委托分支吞掉；引号路径（`@"a b $x`）与子斜杠路径（`~/Doc`、`$docs/`）交还内置文件补全（仅内置认可的边界开引号让路，正文孤引号不抑制 `$` 补全），配置 `/` 为触发符被忽略（`/` 始终走 Tab 手动通道）


## 0.4.1 - 2026-10-10

### 修复

- **slash-anywhere 换行后行首补全**：多行输入时换行后的行首打 `$` 无法触发 skill 补全

## 0.4.0 - 2026-10-07

### 新增

- **ask_user 多行编辑**：输入框自动折行，支持 `Shift+Enter` / `Ctrl+J` 换行
- **ask_user 回退修改**：`Alt+←/→` 切换题目并保留文本、光标和勾选状态
- **ask_user 显式空选**：多选题底部自动添加互斥的 `None of the above`

### 变更

- **ask_user 提问指引**：精简工具描述并补充系统提示规则
- **ask_user 快捷键提示**：采用紧凑符号（`^` / `⌥` / `⇧` / `⌘` / `↵`）
- **ask_user 取消结果**：仅返回仍有效的已确认答案并保留原始题号

### 修复

- 多选题未勾选且未输入时直接按 Enter，不再误判为取消并中止整组问卷
- 切题或继续编辑后，过期的异步剪贴板结果不再写回草稿

## 0.3.0 - 2026-09-21

### 新增

- **ask_user 弹窗图片粘贴**：ctrl+v（`app.clipboard.pasteImage`）与主输入框对齐——剪贴板图片落盘为 `pi-clipboard-<uuid>.<ext>` 后插入路径作为答案，无图片回退粘贴文本
- **statusline context 段风格与文案定制**：`contextStyle` 四种显示风格（`pct` / `pct-used`（默认，百分比 + 已用 tokens）/ `pct-total` / `used-total`）；`labels` 覆盖内置英文文案（`ctx` / `used` / `thinking` / `noModel`），quota 段的「% used」后缀同样跟随 `used`
- **rename 回答式输出兕底**：`looksLikeReply` 识别模型把会话素材当成对自己的请求而作答（如「我无法访问…」「I can't…」开头）时放弃命名而非落入错误标题

### 变更

- rename：标题生成 prompt 加角色防线（`<transcript>` 包装 + 显式声明素材非请求、不回应不执行）

## 0.2.0 - 2026-09-20

### 新增

- **OpenAI Codex 订阅配额**：新增 `openai-codex` adapter（ChatGPT 登录的 OAuth 凭证），走 codex CLI `/status` 同源的 `chatgpt.com/backend-api/wham/usage` 端点，产出周/5h 窗口用量段与重置倒计时（plus 套餐为 5h 主窗 + 周副窗，pro 套餐 primary 即周窗）
- `lib/quota` 抽出 `parse.ts` 公共解析工具（`asObject` / `asNumber` / `fmtDuration`），各 adapter 复用

### 变更

- **配额跟随当前模型**：statusline 的 quota 段只拉取并显示当前模型 provider 的厂商配额（此前为全量拉取全部有凭证厂商，多窗口显示相同数据）；切换模型立即绕过节流重拉，新数据落地前的间隙不显示旧厂商段
- `ProviderAdapter.fetchQuota` 签名改为接收 `ProviderCredential` 对象（API key 或 OAuth access token、accountId、过期时刻），凭证解析支持 auth.json 的 OAuth 结构（`access` / `accountId` / `expires`）
- `fetchQuotas(provider?)` 支持按 pi provider id 定向拉取；缺省拉全部（供调试/脚本使用）

### 修复

- `openai-codex` OAuth 凭证此前不被凭证解析识别（只认 `entry.key`），现可正常产出配额段

## [0.1.0] - 2026-09-19

初始发布：statusline（声明式彩色 footer + 厂商配额）、ask_user 对话框、`/yank` 剪贴板拾取、会话自动命名、句中斜杠补全、Tokyo Night 主题
