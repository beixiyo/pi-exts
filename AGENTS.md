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

## 验证命令

```bash
pnpm run typecheck
pnpm run test
```
