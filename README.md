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

> Polish & level up the [Pi coding agent](https://github.com/earendil-works/pi-coding-agent) — ACP agents, a statusline with provider quotas, Nerd Font tool & code icons, `ask_user` dialogs, a `/yank` picker, `$` / `#` completion, and a Tokyo Night theme.

## Before / After

<table>
  <tr>
    <th>Before — stock pi</th>
    <th>After — with <code>@jl-org/pi-exts</code></th>
  </tr>
  <tr>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/before.png" alt="stock pi" width="420" /></td>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/after.png" alt="pi with pi-exts" width="420" /></td>
  </tr>
</table>

## Install

```bash
pi install npm:@jl-org/pi-exts

# try it first without installing
pi -e npm:@jl-org/pi-exts
```

Add `@jl-org/pi-exts` to the `packages` array in `~/.pi/agent/settings.json`, or use `-l` to install into a single project (`.pi/settings.json`) instead:

```jsonc
{
  "packages": ["npm:@jl-org/pi-exts"]
}
```

### Local development

Install straight from a local checkout — pi loads the TypeScript sources directly (no build step), so edits take effect on `/reload`:

```bash
git clone https://github.com/beixiyo/pi-exts.git
pi install ./pi-exts          # add the local path to settings
pi -e ./pi-exts               # or try the working tree without saving
```

## Install only what you want

This package ships 12 extensions. Pick exactly the ones you want — three ways:

**1. Interactive** — after installing, toggle each extension on/off in `pi config`.

**2. Allowlist** — list only the extensions you want in `settings.json`:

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

**3. Exclude** — load everything except what you blacklist:

```jsonc
{
  "packages": [
    { "source": "npm:@jl-org/pi-exts", "extensions": ["!extensions/statusline/index.ts"] }
  ]
}
```

## Contents

| Extension | Adds | What it does |
|-----------|------|--------------|
| `ask-user` | `ask_user` tool | Sequential pop-up dialogs in one call — option list + custom answer, single/multi select, tidy Q/A results |
| `yank` | `/yank` | Pick and copy any reply, code block, or question — tree picker with mode cycling, expand/collapse, fuzzy filter |
| `rename` | `/rename` | Auto-name the session after the first turn (cheap model of your choice); `/rename <title>` to set manually |
| `status` | `/status` | Session info card (resume command, cwd, model, context usage) — auto-copied to the clipboard for handoff to another agent |
| `statusline` | footer | Colorful statusline: model, thinking level, git branch, extension statuses, context usage, provider quotas |
| `slash-anywhere` | completion | Trigger `/command` and skill completion mid-sentence (`$cmd` auto, `/cmd` + Tab manual) |
| `symbol-reference` | `#` completion | Reference project symbols with file locations through a replaceable CLI |
| `md-code-bg` | rendering | Colored background for markdown inline code |
| `acp` | `acp/*` models | Drive ACP v1 stdio agents from Pi, with streaming, permissions, and session resume |
| `tool-icons` | rendering | Nerd Font icons for Pi tool calls, MCP tools, and fenced code blocks |
| `tool-group` | rendering / `/tool-group` | Group consecutive tool & `codemode` calls between assistant text blocks with 3-level expand and auto-collapse after completion |
| `diff-highlight` | rendering | Syntax highlighting, full-bleed tinted rows, and word-level backgrounds for `edit` diffs |
| `pretty-cat` | theme | Tokyo Night–derived theme the bundled colors are tuned against |

All extension configuration lives under the top-level `"@jl-org/pi-exts"` key in `~/.pi/agent/settings.json` and is **entirely optional**

## Extensions

### ACP provider

Install and sign in to your ACP CLI, then configure it in your user `~/.pi/agent/settings.json`:

```jsonc
{
  "@jl-org/pi-exts": {
    "acp": {
      "agents": {
        "agy": {
          "command": "agy",
          "args": ["acp"],
          "autoApproveTools": false, // Manual; true or "allow_once" approves each request once; "allow_always" selects Always allow
          "env": {},                 // Optional: subprocess environment
          "timeoutMs": 15000,       // Optional: per setup or resume request
          "hooks": [
            { "events": ["tool_call_update"], "command": "node", "args": ["/path/to/acp-hook.mjs"] }
          ]
          // Add "authMethod" if needed; otherwise use the CLI's existing login.
        },
        "opencode": { "command": "opencode", "args": ["acp"] }
      }
    }
  }
}
```

- `/model`: select an advertised model. A `Backend default` entry is shown only when no model catalog is available. The catalog is cached for 24 hours.
- `/acp-refresh`: refresh the ACP model catalog now.
- `/resume`: reconnect if supported. `/tree` and `/fork` start a new ACP session without rolling back files.

`PI_ACP_AGENTS` overrides settings per agent; use `null` to disable an agent. If the configured approval option is unavailable, the request is cancelled. The backend determines the scope and persistence of `allow_always`.

**ACP hooks:** `events` matches `update.sessionUpdate`. Scripts run in the session directory and read one JSON line from stdin. A backend might report a completed edit like this:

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

`agentId` is the settings key; `sessionId` identifies the **ACP backend** session, not the Pi session. `update` is the SDK-validated [ACP `SessionUpdate`](https://agentclientprotocol.com/protocol/v1/prompt-turn). Fields vary by event: `status` and `content` above may be omitted or arrive separately. Correlate them by `toolCallId`. Hooks do not block the backend; don't use them to format files concurrently.

### ask_user

<!-- screenshot: the dialog with ? header, multi-select checkboxes, None of the above, custom answer input, and compact key hints -->
![ask_user](https://github.com/beixiyo/pi-exts/releases/download/media/ask-user.png)

The agent gets an `ask_user` tool for clarifying requirements and decisions before acting on assumptions. It investigates facts available in code or docs itself and asks about remaining uncertainties. Pass related questions together in `questions: [...]`; answers return as a Q/A list.

- **Key hints** use compact symbols: `^` = Ctrl, `⌥` = Alt, `⇧` = Shift, `⌘` = Super, `↵` = Enter. Keys are highlighted; descriptions stay dim.
- **Input** wraps automatically; **Shift+Enter / Ctrl+J** inserts a newline. Ordinary **←/→** moves the cursor; **↑/↓** moves through options (or through text when there is no list).
- **Alt+←/→** revisits questions while preserving text and selections. **Enter** confirms the current answer; on the last question it submits the batch, or returns to a question needing confirmation. Edited answers require reconfirmation.
- With `multiple: true`, **Tab** toggles choices and **Enter** submits checked choices plus custom text. An exclusive **None of the above** choice is automatically appended. Enter without any choice or custom text shows a warning instead of canceling; explicitly checking None returns `(none selected)`.
- Free-input questions still accept empty text. **Esc** cancels and returns only still-confirmed answers; unanswered questions and cancellation are never treated as approval. Non-interactive modes (`-p` / RPC / JSON) return an error instead of opening a dialog.

```jsonc
// ~/.pi/agent/settings.json — optional
{
  "@jl-org/pi-exts": {
    "askUser": {
      "placeholder": "Custom answer (empty = use selection)" // editor hint when the tool call omits one
    }
  }
}
```

### /yank

<!-- screenshot: the picker in answers mode with expanded code blocks -->
![/yank](https://github.com/beixiyo/pi-exts/releases/download/media/yank.png)

Pick content from the conversation and copy it — exactly as it was written.

- **Tab** cycles three modes: **answers** (each reply), **codes** (all code blocks flat), **questions** (each user message)
- **→ / ←** expand or collapse a reply's code blocks (answers mode)
- **Type** to fuzzy-filter by label and description
- **↑↓** move · **enter** copy · **esc** cancel (mouse clicks supported)

```jsonc
// ~/.pi/agent/settings.json — optional
{
  "@jl-org/pi-exts": {
    "yank": {
      "maxTurns": 20,          // max turns listed per role
      "maxUnits": 300,         // max list items in total
      "previewWidth": 48,      // first-line preview width in columns
      "maxVisible": 12,        // picker rows visible at once
      "defaultMode": "answers" // answers | codes | questions
    }
  }
}
```

### /rename

Names the session automatically after the first turn settles, using a cheap model of your choice (never overwrites an existing name). `/rename <title>` names it directly; `/rename` regenerates from the recent conversation.

```jsonc
// ~/.pi/agent/settings.json — optional; omit to follow pi's default model
{
  "@jl-org/pi-exts": {
    "autoRename": {
      "model": "zai/glm-5.3-flash", // "provider/model" or "provider/model:thinking"
      "thinkingLevel": "minimal", // off | minimal | low | medium | high | xhigh | max
      "maxLen": 24                // max title length in characters
    }
  }
}
```

### /status

<!-- screenshot: the session status card with the resume command highlighted -->
![/status](https://github.com/beixiyo/pi-exts/releases/download/media/status.png)

Appends a persistent card to the transcript (not sent to the LLM) with session name, ID, session file, a ready-to-paste resume command, cwd, git branch, model, and context usage. The same info is automatically copied to the clipboard — paste it into another agent or a fresh session to pick up where you left off.

```jsonc
// ~/.pi/agent/settings.json — optional
{
  "@jl-org/pi-exts": {
    "statusCard": {
      "copyToClipboard": true // auto-copy the plain-text version when /status runs
    }
  }
}
```

### Statusline

<!-- screenshot: full-width footer with model/thinking/branch on the left, context% + quotas on the right, extension statusRow below, and session-name badge on the input border -->
![statusline](https://github.com/beixiyo/pi-exts/releases/download/media/statusline.png)

A declarative footer: left/right segment lists, per-segment colors (theme color, truecolor hex, or `auto` for usage-based coloring), provider quotas refreshed in the background, and a session-name badge embedded in the input border (delegates to the existing editor — works with [pi-vim](https://www.npmjs.com/package/pi-vim)).

Main-row segments — left: `model`, `thinking`, `branch`, `sessionName`; right: `context`, `quota` (expands to that provider's quota segments). Quota providers: GLM Coding Plan (zai), OpenAI Codex subscription (ChatGPT sign-in, via the same `/wham/usage` endpoint as codex CLI's `/status`), OpenRouter, DeepSeek, OpenAI (admin key). Only the current model's provider quota is fetched and shown; switching models refetches immediately.

To debug a missing quota: start pi with `QUOTA_DEBUG=1` and check `/tmp/quota-debug.log` (per-provider ok/failed/no-credential lines with server code+msg)

`contextStyle` — how the context segment is rendered: `pct-used` (default, `ctx 42% 84K` — percentage plus absolute tokens), `pct` (`ctx 42% used`), `pct-total` (`ctx 42%/200K`), `used-total` (`ctx 84K/200K`). `labels` — override the built-in English texts (`ctx`, `used`, `thinking`, `noModel`) for your locale; quota `% used` suffixes follow `labels.used` too.

```jsonc
// ~/.pi/agent/settings.json — optional; this is the full default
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
      "labels": {                            // built-in texts, override per locale
        "ctx": "ctx", "used": "used", "thinking": "thinking", "noModel": "no-model"
      },
      "autoLevels": {                       // 'auto' coloring: normal is a palette cycled per segment; warn/danger are unified alert colors
        "warnAt": 70, "dangerAt": 90,
        "normal": ["#4aa5f0", "#6dc7a8", "#42b3c2", "#98c379"], "warn": "#e5c07b", "danger": "#c24038"
      },
      "separator": { "left": " · ", "right": "  ", "color": "#7f848e" },
      "statusRow": { "enabled": true, "color": "muted" },  // dedicated extension-status row (footer line 2)
      "hiddenStatusKeys": [],               // extension status keys to hide from the status row (none by default)
      "quotaRefreshMs": 60000,              // quota refresh throttle
      "badge": {                            // session-name badge on the input border
        "enabled": true,
        "bg": "#4aa5f0",                    // fg defaults to auto-contrast
        "maxWidth": null                    // null = follow editor width
      }
    }
  }
}
```

### Slash anywhere

<!-- screenshot: typing mid-sentence with "$" triggering the command autocomplete -->
![slash anywhere](https://github.com/beixiyo/pi-exts/releases/download/media/slash-anywhere.png)

pi only offers command completion when `/` starts the line. This adds mid-sentence completion: type `$cmd` after a space to trigger automatically, or `/cmd` + Tab manually. The `$` channel suggests **skills only** by default (`autoSources`); the `/` + Tab channel suggests everything (commands, prompts, skills). Line-leading `/` command-name and argument completion keeps pi's built-in behavior; the exception is a later `$cmd` token on such a line, which the mid-sentence auto channel serves first (e.g. referencing another skill after a completed one).

```jsonc
// ~/.pi/agent/settings.json — optional
{
  "@jl-org/pi-exts": {
    "slashAnywhere": {
      "autoTriggerChars": ["$"],    // single symbols that auto-trigger; '/' always works via Tab
      "autoSources": ["skill"]     // what the "$" channel suggests: extension | prompt | skill, any combination
    }
  }
}
```

### Project symbol references

<!-- screenshot: typing "#p" triggering project symbol completion with kind, file location, and detail -->
![symbol reference](https://github.com/beixiyo/pi-exts/releases/download/media/symbol-reference.png)

Type `#create` at the start of a line or after whitespace to query project symbols after an 80ms pause. A bare `#` does not query. Selecting a candidate inserts a reference such as `#createDebug lib/debug.ts:12`. Candidates show kind, location and detail.

Uses the `vv-mcp` CLI from [vv-mcp.nvim](https://github.com/beixiyo/vv-mcp.nvim), available on PATH. You can replace it with your own tool:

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

- `command` contains the executable followed by separate arguments; no shell evaluation. Supports `{cwd}` (session directory), `{query}` (without `#`) and `{limit}`. Commands and arguments support leading `~` / `~/` and `$VAR` / `${VAR}` expansion. Unset variables stay unchanged; `$$` escapes `$`. Query text is not expanded
- `insertTemplate` supports `{name}`, `{path}`, `{line}`, `{character}`, `{kind}`, `{container}` and `{detail}`. Absolute file paths become relative to the session directory
- Custom tools print a JSON array on stdout: `[{"name":"createDebug","path":"lib/debug.ts","line":12,"character":17,"kind":"Function"}]`. `name`, `path` and `line` are required; positions are **1-based**, `character` defaults to 1, and description fields are optional. Also accepts vv-mcp's `{ "symbols": { "file path": [{ "name": "…", "range": "12:17-12:28", "kind": "Function" }] } }`. Entries without a usable location are skipped rather than assigned an invented line
- Empty results: `[]` or `{"symbols":{}}`. Report failures using a nonzero exit code with stderr details. Failures show no candidates and at most one warning per session; subsequent input can retry
- Configure in `~/.pi/agent/settings.json` or a trusted project's `.pi/settings.json`

### Tool icons

<!-- screenshot: Nerd Font icons for file edits, shell commands, codemode summaries, and fenced code blocks -->
![tool icons](https://github.com/beixiyo/pi-exts/releases/download/media/tool-icons.png)

Decorates native Pi tool headers, ACP tool cards, MCP tools (`mcp__*`), and assistant markdown code blocks with Nerd Font icons (`vv-icons` data).

- **File tools** (`read`, `write`, `edit`): match filenames and extensions (e.g. `package.json`, `.ts`, `.rs`).
- **Shell commands** (`bash`, `powershell`): resolve the first executable after stripping `cd` / `export` / inline env assignments / `#` comments (e.g. `git`, `gh`, `pnpm`, `bun`, `vitest`, `node`, `python`, `docker`), stripping `$ ` when matched and falling back to `sh` otherwise.
- **`ask_user` & `codemode`**: `ask_user` shows `?`; `codemode` appends deduplicated icons of its inner tool calls to the title line.
- **Code blocks**: assistant fenced code blocks display a colored language icon and label above the opening fence.

> Requires a Nerd Font in your terminal. Disable if glyphs render as missing boxes:

```jsonc
// ~/.pi/agent/settings.json — optional
{
  "@jl-org/pi-exts": {
    "toolIcons": {
      "enabled": true
    }
  }
}
```

### Tool & thinking grouping (`tool-group`)

<table>
  <tr>
    <th>Before — stock timeline</th>
    <th>After — <code>tool-group</code> (collapsed + level 2/3)</th>
  </tr>
  <tr>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/tool-group-before.png" alt="stock pi tool and thinking timeline" width="420" /></td>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/tool-group-after.png" alt="pi with tool-group folding" width="420" /></td>
  </tr>
</table>

Groups consecutive tool calls (including `edit`, `write`, `codemode`, and MCP tools) and thinking blocks in-place along the transcript timeline, starting a fresh section whenever non-empty assistant prose, a user message, or an error appears. Leaves `registerToolRenderer` untouched, so `tool-icons`, `diff-highlight`, and third-party renderers continue working unchanged:

- **Three-level disclosure**: collapsed 1-line summary (with `vv-icons` glyphs, thought counts, and nested `codemode` counts) ↔ click summary for an interleaved 1-line list of thoughts and calls ↔ click any row to open its native Pi card or full thinking Markdown inline
- **Live while running, folded when done**: shows active running calls and streaming thoughts live, then folds them automatically once finished; standalone thoughts above prose fold to a clickable 1-line bar and stay synced with `Ctrl+T`
- **Keyboard & command**: `Ctrl+O` toggles expansion globally; `/tool-group toggle | expand | collapse | thinking | status` works without a mouse

```jsonc
// ~/.pi/agent/settings.json — all fields optional
{
  "@jl-org/pi-exts": {
    "toolGroup": {
      "enabled": true,
      "defaultCollapsed": true,          // collapse settled groups to a 1-line summary
      "runningBehavior": "show-running", // "show-running" | "expand-group" | "collapse"
      "minGroupSize": 1,                 // consecutive calls needed to form a group (1..50; default 1 keeps single calls compact too)
      "soloFoldTools": ["codemode"],     // tools that still fold alone when minGroupSize > 1
      "alwaysVisibleTools": ["ask_user"],// tools kept ungrouped that split adjacent groups
      "keepErrorsVisible": true,         // show 1-line error preview under collapsed groups
      "foldThinking": true,              // fold thinking blocks (absorbed into tool groups or 1-line above prose)
      "thinkingRunningBehavior": "show", // "show" (live while streaming, fold when done) | "collapse"
      "absorbThinking": true,            // merge thinking from tool-only steps into their tool group
      "showThinkingCount": true,         // show thought count in group summary headers
      "showThinkingPreview": true,       // show summary preview text on collapsed thinking rows
      "expandNativeOnMemberOpen": false, // also expand Pi's full output when opening level 3
      "showIcons": true,                 // show vv-icons Nerd Font glyphs (defaults to toolIcons.enabled)
      "showDuration": true,              // show elapsed duration on headers and rows
      "showCodemodeChildren": true,      // surface nested codemode call counts
      "maxSummaryItems": 5,              // max tool kinds shown on header (1..20)
      "maxCodemodeSummaryItems": 4,      // max nested tool kinds shown in codemode summary (1..20)
      "paddingY": 1,                     // vertical padding rows inside fold bars (0..3; default 1, matching Pi cards)
      "colors": {                        // theme bg token | hex/oklch/okhsl | "transparent"
        "headerBg": "selectedBg",        // collapsed / open header bar background
        "errorHeaderBg": "toolErrorBg",  // header & preview background when calls failed
        "listBg": "customMessageBg",     // level-2 expanded list drawer background
        "thinkingBg": "customMessageBg"  // standalone thinking bar background
      },
      "commandName": "tool-group"        // slash command name; set false to disable
    }
  }
}
```

### Diff syntax highlighting

<table>
  <tr>
    <th>Before — stock diff</th>
    <th>After — <code>diff-highlight</code></th>
  </tr>
  <tr>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/diff-highlight-before.png" alt="stock pi diff" width="420" /></td>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/diff-highlight-after.png" alt="pi with diff-highlight" width="420" /></td>
  </tr>
</table>

Adds syntax highlighting and clean full-bleed diff shading to the built-in `edit` tool without replacing its execution logic:

- **Neutral card background**: replaces the green `toolSuccessBg` card background with a neutral `toolPendingBg` surface (`cardBg` is configurable).
- **Full-bleed rows + word-level tint**: added/removed lines span the full card width with subtle tinted backgrounds (`vv-git.nvim` dark defaults; auto-blended for light themes), with stronger word-level highlights on changed tokens — keeping syntax foreground colors intact.
- **Hunk-aware & safe**: highlights old/new hunks separately to preserve multi-line comments and strings within each hunk, sanitizes embedded terminal escape sequences, preserves whitespace on wrap, and stays grapheme-safe for Emoji and combining characters.

```jsonc
// ~/.pi/agent/settings.json — all fields optional
{
  "@jl-org/pi-exts": {
    "diffHighlight": {
      "enabled": true,
      "appearance": "auto",          // "auto" | "dark" | "light"
      "cardBg": "toolPendingBg",     // theme bg token | hex/oklch/okhsl | "native" | "transparent"
      "fallbackBg": "transparent",   // "transparent" | "card" | theme bg token | color
      "fullBleed": true,             // extend diff row background across horizontal padding
      "dark": {
        "addLine": "#323C33",
        "delLine": "#2D1615",
        "addWord": "#3E5633",
        "delWord": "#621D21"
      },
      "light": {                     // optional explicit colors; otherwise mixed from theme bg
        "lineMix": 0.12,
        "wordMix": 0.28
      },
      "wordDiff": {
        "enabled": true,
        "minSimilarity": 0.25,       // skip word highlights on unrelated lines (0..1)
        "maxTokens": 240,            // per-side LCS token budget (1..1000)
        "pairing": "equal"           // "equal" | "none"
      },
      "tabWidth": 3,                 // tab expansion width (1..16)
      "indentWrappedLines": true,
      "syntax": {
        "enabled": true,
        "plainFg": "text",
        "contextFg": "toolDiffContext",
        "filenames": {},             // e.g. { ".myrc": "bash", "Dockerfile": false }
        "extensions": {}             // e.g. { "mts": "typescript", "txt": false }
      }
    }
  }
}
```

### Inline code background

Renders markdown inline `` `code` `` with a colored background block. Fenced code blocks are untouched. See the Before/After comparison at the top for the effect.

> Note: relies on ANSI passthrough in pi's markdown pipeline. If a pi update breaks it, the extension simply has no effect.

```jsonc
// ~/.pi/agent/settings.json — optional
{
  "@jl-org/pi-exts": {
    "mdCodeBg": {
      "enabled": true,
      "fg": "#42b3c2",   // text color
      "bg": "#313244"    // background color
    }
  }
}
```

## Theme: pretty-cat

The package ships the **pretty-cat** theme — a Tokyo Night–derived palette that the statusline and inline-code defaults are tuned against. Select it in `/settings`, or:

```jsonc
// ~/.pi/agent/settings.json
{
  "theme": "pretty-cat"
}
```

Don't want it? Use `pi config` or filter it out:

```jsonc
{ "source": "npm:@jl-org/pi-exts", "themes": [] }
```

## Configuration scope

All extension settings live under the top-level `"@jl-org/pi-exts"` key in `~/.pi/agent/settings.json` (global) and `<project>/.pi/settings.json` (merged per second-level extension key, so overriding one extension in a project does not wipe other global extension configs). After editing, run `/reload` or restart pi. Invalid values fall back to defaults — a broken config never breaks the footer or commands.

## Privacy & security

- **Reads**: `settings.json`, `auth.json` (read-only — quota providers look up their own API keys), session data via pi APIs.
- **Network**: only provider quota/billing endpoints (z.ai / bigmodel.cn, chatgpt.com/backend-api, openrouter.ai, api.deepseek.com, api.openai.com), and only for providers whose keys exist in `auth.json`. Plus one LLM call per session for auto-rename, using your configured model.
- **Symbol CLI**: completion executes a configured local program; only use trusted commands. The default vv-mcp may start a managed Neovim instance
- **Writes**: extensions themselves write nothing outside pi's own session-name API. Clipboard writes happen only on explicit actions (`/yank`, `/status`) — with OSC 52 forwarding when inside tmux.
- Quota endpoints need specific key types (e.g. OpenRouter/OpenAI management keys); if absent, the segment is simply skipped.

## Other packages I use daily

| Package | What it does |
|---------|--------------|
| [`pi-mcp-adapter`](https://www.npmjs.com/package/pi-mcp-adapter) | MCP (Model Context Protocol) adapter — use any MCP server with pi |
| [`pi-subagents`](https://www.npmjs.com/package/pi-subagents) | Delegation and scripted multi-agent workflows |
| [`pi-vim`](https://www.npmjs.com/package/pi-vim) | Vim-style modal editing for pi's editor |
| [`@ff-labs/pi-fff`](https://www.npmjs.com/package/@ff-labs/pi-fff) | FFF-powered fuzzy file and content search |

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
