# Pi Extensions 开发约束

## 依赖更新（每次写插件前先执行）

本仓库 `package.json` 中 `devDependencies` 的 `@earendil-works/pi-ai`、`@earendil-works/pi-coding-agent`、`@earendil-works/pi-tui` 使用 `"latest"`（`peerDependencies` 为 `"*"`）

**每次开始开发、重构或排查插件前，先执行一次依赖更新，避免基于过时类型和旧 API 写代码：**

```bash
pnpm up @earendil-works/pi-ai @earendil-works/pi-coding-agent @earendil-works/pi-tui --latest
```

更新后检查全局 `pi --version` 是否与 `node_modules/@earendil-works/pi-coding-agent/package.json` 版本一致，再运行 `pnpm run check`（`typecheck` + `vitest`）

## 本地 Pi 文档位置

查阅 Pi 扩展 API、事件、TUI 组件或变更记录时，优先直接读本地文档与类型定义，不要凭记忆猜测：

- **项目内（推荐，与当前依赖版本同步）**：`node_modules/@earendil-works/pi-coding-agent/docs/`
  - 文档索引：`docs/index.md`
  - 扩展 API 完整手册：`docs/extensions.md`
  - 自定义 Provider：`docs/custom-provider.md`
  - 上下文与压缩：`docs/compaction.md`
  - 版本变更：`node_modules/@earendil-works/pi-coding-agent/CHANGELOG.md`
  - 类型定义：`node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts`
- **全局安装版定位命令**：
  ```bash
  dirname $(dirname $(dirname $(readlink -f $(which pi))))/docs
  ```

## 运行模式与环境标识（TUI / RPC / ACP）

| 场景 | `ctx.mode` | `ctx.hasUI` | 说明与可用 UI 能力 |
| --- | --- | --- | --- |
| 交互终端（`pi`） | `'tui'` | `true` | 完整 TUI：`custom()`、全部 `set*` / `addAutocompleteProvider`、`register*Renderer`、`registerMarkdownTransformer`、`appendEntry` 展示卡片、`getEditorText()` |
| RPC / ACP 客户端（`pi --mode rpc`、`pi-acp` / Tern） | `'rpc'` | **`true`** | 仅基础对话框与消息流：`select`、`confirm`、`input`、`editor`、`notify`、`sendMessage({ display: true })`、`setSessionName()`、工具与斜杠命令。<br>`custom()` 返回 `undefined`；`setStatus` / `setWidget` / `setFooter` / `setHeader` / `setEditorComponent` / `addAutocompleteProvider` 无效或被宿主丢弃；`register*Renderer` / `registerMarkdownTransformer` 不执行；`appendEntry` 展示卡片不渲染；`getEditorText()` 恒返回 `""` |
| 单次非交互（`pi -p`） | `'print'` | `false` | 无 UI（`noOpUIContext`），短命进程 |
| JSON 事件流（`pi --mode json`） | `'json'` | `false` | 无 UI（`noOpUIContext`），`stdout` 为 NDJSON 事件流 |

**另一类 ACP 标识（Pi 作为客户端调用外部 ACP 模型）**：当用户在 Pi 中使用 `extensions/acp` 提供的模型时，标识为 `ctx.model?.provider === 'acp'`（`model_select` 中为 `event.model.provider === 'acp'`）。该模式下远端 ACP 进程自行管理对话和工具，不能调用 Pi 侧注册的工具，且仅接收 `role === 'user'` 消息（忽略 `custom` 消息）。该场景可与 `ctx.mode === 'rpc'` 叠加（如 Tern → `pi-acp` → `acp/agy`）

### 开发插件注意事项

- **不要用 `ctx.hasUI` 判断是否处于 TUI**：RPC 模式下 `ctx.hasUI` 同样为 `true`
  - 依赖 `custom()`、`setWidget`、`setStatus`、`setFooter`、`addAutocompleteProvider`、`getEditorText()`、`appendEntry` 展示卡片或 TUI 渲染器的逻辑，必须判断 `ctx.mode === 'tui'`
  - 只依赖 `select` / `confirm` / `input` / `editor` / `notify` 的逻辑，判断 `ctx.hasUI` 即可同时兼容 TUI 与 RPC/ACP
- **扩展入口顶层拿不到 `ctx.mode`**：模式判断放在 `session_start`、命令 `handler`、工具 `execute` 等带 `ctx` 的回调中；非 TUI 下不要启动纯 UI 刷新定时器或维护 TUI 专用事件状态，避免 RPC 空转
- **不要直接向 `process.stdout` 写入任意内容**：`rpc` 与 `json` 模式中 `stdout` 是协议通道，调试输出、告警或 OSC 52 控制序列都不能落到 `stdout`（告警走 `ctx.ui.notify` 或 `process.stderr`）
- **TUI 专属功能不要在 RPC 下强行做粗糙降级**：如宿主已有原生替代或无协议载体（如 `changes`、`yank`、`tool-group`），非 TUI 下直接跳过追踪并在命令里明确提示 `requires TUI mode`

## 验证命令

```bash
pnpm run typecheck
pnpm run test
```
