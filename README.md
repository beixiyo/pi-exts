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

> Review file changes, schedule tasks, copy code, and check usage in [Pi](https://github.com/earendil-works/pi-coding-agent). Choose from 15 extensions and one theme.

## Before and after

<table>
  <tr>
    <th>Before installation</th>
    <th>After installation</th>
  </tr>
  <tr>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/before.png" alt="stock Pi" width="420" /></td>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/after.png" alt="Pi with pi-exts" width="420" /></td>
  </tr>
</table>

## Install

```bash
pi install npm:@jl-org/pi-exts
```

- **Try it once:** `pi -e npm:@jl-org/pi-exts` leaves your settings unchanged.
- **Install for this project only:** `pi install npm:@jl-org/pi-exts -l`. Pi loads the package after you trust the project.
- **Pick individual features:** run `pi config` after installation to turn extensions and themes on or off.

<details>
<summary>Install manually or select extensions in settings</summary>

Choose one of these options in `~/.pi/agent/settings.json`. If you already have a `packages` array, add just the item inside it.

**Enable the whole package:**

```json
{ "packages": ["npm:@jl-org/pi-exts"] }
```

**Enable just two extensions:** the copy picker (`yank`) and the statusline (`statusline`).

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

**Enable everything except the statusline:** prefix its path with `!`.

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
<summary>Install or try a local checkout</summary>

```bash
git clone https://github.com/beixiyo/pi-exts.git
pnpm --dir ./pi-exts install
pi install ./pi-exts
```

To try it once, replace the last line with `pi -e ./pi-exts`. Pi loads TypeScript directly. After editing the source, type `/reload`. No build needed.

</details>

## Find a feature

| Extension | What you can do |
| --- | --- |
| [`changes`](#changes) | Use `/changes` to review edits by reply, session, or Git working tree |
| [`bg`](#bg) | Start a server with `/bg pnpm dev`. Open `/bg` to view output or stop tasks |
| [`schedule`](#schedule) | Set reminders or check a task list with `/schedule` |
| [`ask-user`](#ask_user) | Answer several questions in one dialog before Pi starts work |
| [`yank`](#yank) | Copy a reply, a code block, or your own message with `/yank` |
| [`rename`](#rename) | Let Pi name the session or set a title with `/rename` |
| [`status`](#status) | Get session details and a resume command with `/status` |
| [`statusline`](#statusline) | See the model, Git branch, context usage, and provider quota |
| [`slash-anywhere`](#mid-sentence-completion) | Complete a skill or command mid-sentence with `$` or `/` |
| [`symbol-reference`](#reference-project-code) | Type `#` and a name to reference a function or class by file and line |
| [`tool-icons`](#tool-and-code-icons) | Add icons to files, commands, and code blocks |
| [`tool-group`](#collapse-tool-calls-and-thinking) | Collapse consecutive tool calls into one line and click for details |
| [`diff-highlight`](#highlight-code-changes) | Compare old and new code and spot the words that changed |
| [`md-code-bg`](#inline-code-background) | Add a background color to inline code in replies |
| [`acp`](#acp) | Use Antigravity CLI, OpenCode, or another coding assistant inside Pi |
| [`pretty-cat` theme](#pretty-cat-theme) | Pick a Tokyo Night color scheme in `/settings` |

## Where settings go

Most features work out of the box. Set only the options you want to change, then type `/reload` or restart Pi.

> `settings.json` doesn’t support comments. **Remove `//` comments before pasting.**

- **All projects:** edit `~/.pi/agent/settings.json`. Keep entries such as `"yank"` and `"schedule"` inside a single `"@jl-org/pi-exts"` object.
- **One project:** edit `.pi/settings.json`. For example, a project’s `yank` section replaces the entire global `yank` section without affecting other extensions. ACP launch commands come only from user settings or environment variables.

## Using the extensions

### /changes

Click the summary below a reply to compare old and new code. If several files changed, pick one first. Files that ended up unchanged are left out.

![File changes below a reply](https://github.com/beixiyo/pi-exts/releases/download/media/changes-turn-bar.png)

Open `/changes` and press `Tab` to switch views:

| View | What it shows |
| --- | --- |
| `Last turn` | Only the latest reply’s changes. Empty if that reply changed nothing |
| `Session` | All changes since Pi first touched each file in this session |
| `Git` | All working tree changes, including your own. This view never stages or commits files |

![/changes interactive reviewer](https://github.com/beixiyo/pi-exts/releases/download/media/changes-viewer.png)

Press `/` to filter files, `Enter` to focus on the comparison, `v` to switch layouts, `e` to open a file in your editor, `y` to copy its path, or `r` to refresh.

<details>
<summary>Why is a change missing?</summary>

- The first two views work without Git. They track `edit` and `write`, including calls inside `codemode`, plus file changes reported by ACP. Edits made directly by a script may appear only in `Git`.
- For an earlier change, click the summary under that reply. Old comparisons may become unavailable after cache cleanup.
- `Diff budget exceeded` means the comparison was too expensive to display. The file stays listed. If a Git query fails, Pi shows a separate error. Press `r` to retry.
- `/changes status` shows file counts and cache size. `/changes clear` starts tracking this session from scratch without undoing any edits. `/changes prune` removes expired or excess cache entries.

</details>

<details>
<summary>Review panel, layout, and cache settings</summary>

```jsonc
{
  "@jl-org/pi-exts": {
    "changes": {
      "enabled": true,              // Track file changes
      "showTurnBar": true,          // Show a summary below each reply
      // The next two options default to the diffHighlight settings.
      "diffLayout": "auto",         // auto, split (side by side), or unified (one column)
      "splitMinWidth": 110,         // Width for automatic split view (60–300 columns)
      "maxInlineDiffRows": 20,      // Visible lines in an expanded comparison (4–80)
      "paddingY": 1,                // Blank lines above and below (0–3)
      "commandName": "changes",     // Command name; false disables the command
      "maxSessions": 30,            // Maximum cached sessions (1–500)
      "maxTotalBytes": 52428800,    // Total cache limit in bytes (50 MiB here)
      "ttlDays": 7,                 // Remove cached data after 1–365 idle days
      "maxFileBytes": 524288,       // Per-file limit in bytes (512 KiB here)
      "contextLines": 3,            // Unchanged lines before and after each edit (0–20)
      "showIcons": true,            // Show file icons; defaults to toolIcons.enabled
      "gitView": true,              // Show the read-only Git tab
      "defaultMode": "turn"         // Start on turn, session, or git
    }
  }
}
```

File copies and previous comparisons live in `~/.pi/agent/changes/`. Cleanup skips sessions still in use, so the cache may temporarily exceed its limits.

</details>

### /bg

Type `/bg pnpm dev` to start a server in the current directory and keep chatting. **When a task you started manually finishes, only you get notified.** Ask Pi to “run the tests in the background and explain any failures” and it can use the `bg` tool to continue automatically when the command exits.

| Type this | What it does |
| --- | --- |
| `/bg` | Open the task list in place of the input box. Select with `↑↓`, press `Enter` for logs, `Esc` to go back or close |
| `/bg pnpm run check` | Run a command in the background. Quotes and pipes work |
| `/bg list` | List tasks, IDs and the auto-check setting for each running task |
| `/bg logs <id>` | Open logs directly. Scroll with `↑↓` or page keys, press `f` to follow, `y` to copy the log path, `Esc` to close |
| `/bg update <id> autoCheck off` | Disable progress checks for this task. Use `on` to enable them without restarting the task |
| `/bg kill <id>` | Confirm to stop the task. In the panel, press `k` then `Enter` |
| `/bg clear` | Hide finished tasks and clear unread counts. Logs, pending notifications and running tasks are unaffected |

**Completion notifications:** Pi follows up immediately when idle. If busy, it waits for queued messages to finish and follows up once for the batch. Tasks Pi stopped or whose final logs it already read do not wake it again

After clearing the list, you can still use `/bg logs <id>` for tasks retained in this window. Pi keeps the last 100 finished tasks by ID, plus any awaiting notification.

**Progress checks:** Tasks started by Pi wake the model every 5 minutes by default. Checks are off by default for manual runs and reruns. Each check uses model quota. If Pi is busy, it waits until idle and checks all due tasks that are still running together.

For long-lived processes like dev servers, Pi can pass `autoCheck: false` at launch. You can also ask Pi to “turn off progress checks for task ab12” while it runs. The last change by you or Pi takes effect without restarting the task, changing its timeout or affecting completion notifications.

**Neither `/bg` nor the `bg` tool sets a timeout by default.** Pi can pass `timeoutSeconds` to the tool. For example, `timeoutSeconds: 120` stops the task and marks it as failed if it’s still running after two minutes.

Tasks belong to this window only. Closing the panel leaves them running. Reloading, switching sessions or quitting stops them. Resuming a session does not restart them. Select a finished task and press `r` to rerun it manually. IDs accept unique prefixes. If a shell command starts with `list`, `logs`, `update`, `kill`, `clear` or `help`, use `/bg -- <command>`.

<details>
<summary>Log location, cleanup and settings</summary>

Logs go to `~/.pi/agent/cache/bg/` (under `PI_CODING_AGENT_DIR` if set). At the size limit, Pi keeps recent output and lets the task continue. The first launch in a window cleans up expired logs, skipping files owned by live Pi processes.

```jsonc
{
  "@jl-org/pi-exts": {
    "bg": {
      "enabled": true,             // Enable /bg and the bg tool. Disable other plugins using the same name.
      "showStatus": true,          // Show running tasks and unread results in the footer.
      "checkIntervalSeconds": 300, // Progress check interval in seconds. User settings only.
      "maxLogBytes": 20971520,     // Per-task log limit in bytes, 1–128 MiB.
      "ttlDays": 7                 // Keep logs for 1–365 days. User settings only: cleanup spans projects.
    }
  }
}
```

</details>

### /schedule

Ask “Remind me to check the build in 20 minutes” or open `/schedule` and press `a` to add a task. **Tasks run only while the session is open in Pi.**

![/schedule manager](https://github.com/beixiyo/pi-exts/releases/download/media/schedule.png)

**`+5m` means once in 5 minutes. `5m` means every 5 minutes.**

| Type this | When it runs |
| --- | --- |
| `/schedule +20m Remind me to check the build` | Once, 20 minutes from now |
| `/schedule 5m Check build progress` | Every 5 minutes |
| `/schedule +5m /status` | Send the `/status` command in 5 minutes |
| `/schedule at 18:00 Summarize today's changes` | Once, at 18:00 today or tomorrow if it’s already past 18:00 |
| `/schedule daily 09:00 @file:.pi/tasks.md` | Every day at 09:00: read the checklist, work on pending tasks, and update progress |
| `/schedule weekdays 09:30 List PRs awaiting review` | Monday through Friday at 09:30 |

In the panel, select a task and press `Enter` to see recent runs and up to three upcoming times.

**`dispatched` means the command was sent, not that it succeeded.** For the `/status` example, look for the [status card](#status) in the chat to confirm it worked.

Tasks wait if Pi is busy, a dialog is open, or you have an unsent draft. If several runs are missed, Pi catches up once. By default, recurring tasks expire after 7 days and pause after 3 consecutive errors.

<details>
<summary>Show a countdown, pause, resume, run now, or delete a task</summary>

Use `/schedule widget on` for a countdown below the input box. In the panel, press `p` to pause or resume, `r` to run now, or `d` to delete.

You can also type commands. `/schedule list` shows active tasks. `/schedule list all` shows every task. Replace `<id>` below with the ID from the list.

- `/schedule pause <id>` pauses a task. `/schedule resume <id>` resumes it.
- `/schedule run <id>` requests an extra run. If Pi is busy, the task waits.
- `/schedule del <id>` deletes a task. `/schedule clear` removes only completed and expired tasks.

</details>

<details>
<summary>What happens if I quit Pi, switch sessions, or open two windows?</summary>

- `/resume` restores the session’s tasks. Switching branches with `/tree` does not rewind them. `/new`, `/fork`, and `/clone` start with no tasks, even in the same directory.
- Only the first window can manage and run tasks for a session. You can still chat in the second. To switch windows, close the first and reopen the session. `/reload` alone won’t do it.
- Send a chat message to save a new session. Tasks won’t persist if you only run local `/schedule` commands before quitting or start Pi with `--no-session`. Print (`-p`) and JSON modes don’t run tasks automatically.
- If Pi crashes between recording a run and sending it, that run can be missed. Check the result before running it manually. Old project task files are neither read nor deleted.

</details>

<details>
<summary>Schedule skills and prompt templates, or set a time with cron</summary>

Unlike extension commands such as `/status`, skills and prompt templates usually need an AI reply. Pi waits for the reply to finish before recording the result.

If you prefer cron, `30 9 * * 1-5` means the same as `weekdays 09:30`. Pi tries six fields (including seconds) before five. If the task starts with a number, use `::` to separate it from the time, as in `/schedule 0 9 * * * :: 1 item to check`.

</details>

<details>
<summary>Scheduled task settings</summary>

```jsonc
{
  "@jl-org/pi-exts": {
    "schedule": {
      "enabled": true,                    // Enable scheduling
      "commandName": "schedule",          // Command you type; false disables it
      "toolName": "schedule",             // Tool the AI calls; false disables it
      "maxJobs": 20,                      // Maximum active tasks (1–100)
      "minIntervalMs": 10000,             // Minimum repeat interval (1,000–3,600,000 ms)
      "defaultTtlMs": 604800000,          // Repeat expiry (ms): 7 days, max 365; 0 never expires
      "tickMs": 1000,                     // Check for due tasks every 500–10,000 ms
      "deferWhileTyping": true,           // Wait while there’s an unsent draft
      "pauseOnAbort": false,              // Esc stops this run; true also pauses future runs
      "maxConsecutiveErrors": 3,          // Pause after 1–50 errors in a row; 0 turns this off
      "allowRecurringFromTrigger": false, // Let a scheduled task create recurring tasks
      "expandCommands": true,             // Expand / commands, skills, and prompt templates
      "nlFallback": "agent",              // Unknown format: agent asks AI, error reports it
      "widget": "off",                    // Task list below input: off hides, compact shows
      "showStatus": true,                 // Show a countdown in the statusline
      "timezone": ""                      // Leave empty for local time, or use Asia/Shanghai
    }
  }
}
```

</details>

### ask_user

When Pi needs a decision, it can open an `ask_user` dialog. Pick an answer or type your own.

<!-- screenshot: the dialog with ? header, multi-select checkboxes, None of the above, custom answer input, and compact key hints -->
![ask_user](https://github.com/beixiyo/pi-exts/releases/download/media/ask-user.png)

- Move with `↑` / `↓`. For multiple choices, press `Tab` to check an option. Pick `None of the above` to select none.
- Press `Enter` to confirm an answer and submit on the last question. Switch questions with `Alt+←` / `Alt+→` without losing your input. Confirm edited answers again. Pi takes you back to any questions you missed.
- `Esc` cancels and returns only confirmed answers. Leaving a question unanswered does not mean yes.

<details>
<summary>Text input, multiple questions, and placeholder text</summary>

Text wraps automatically. Move the cursor with `←` / `→`. Insert a line break with `Shift+Enter` or `Ctrl+J`. When there’s no option list, `↑` / `↓` move between lines.

In key hints, `^` means Ctrl, `⌥` Alt, `⇧` Shift, `⌘` Super, and `↵` Enter.

The tool can ask several questions at once with `questions: [...]`. For multiple choice (`multiple: true`), submit checked options and custom text together. An empty submission prompts you to answer. `None of the above` returns `(none selected)`. Text-only questions accept an empty answer.

Dialogs require an interactive terminal. Calls in `-p`, RPC, or JSON mode return an error.

Set `placeholder` to change the hint shown when the tool doesn't supply one:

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

Want just one code block from a long reply? Type `/yank`, press `Tab` to switch to `codes`, pick the block, and press `Enter`.

<!-- screenshot: the picker in answers mode with expanded code blocks -->
![/yank](https://github.com/beixiyo/pi-exts/releases/download/media/yank.png)

- `Tab` cycles through `answers` (replies), `codes` (code blocks), and `questions` (your messages).
- In `answers`, press `→` to show a reply’s code blocks and `←` to hide them.
- Type to search labels and descriptions, then move with `↑` / `↓`. Press `Enter` or click to copy. `Esc` cancels.

<details>
<summary>Starting list, preview width, and item limits</summary>

```jsonc
{
  "@jl-org/pi-exts": {
    "yank": {
      "maxTurns": 20,             // Maximum questions and replies, counted separately
      "maxUnits": 300,            // Maximum items across all lists
      "previewWidth": 48,         // First-line preview width in columns
      "maxVisible": 12,           // Rows visible at once
      "defaultMode": "answers"    // Starting list: answers, codes, or questions
    }
  }
}
```

</details>

### /rename

After the first reply, Pi names the session using your first message. It leaves an existing title alone.

- `/rename Login issue` sets the title to “Login issue”.
- `/rename` generates a new title from the recent conversation.

<details>
<summary>Choose a separate model for titles</summary>

Pi uses its default model, or the current session model if no default is set. You can choose a less expensive model just for titles:

```jsonc
{
  "@jl-org/pi-exts": {
    "autoRename": {
      "model": "zai/glm-5.3-flash",    // Use provider/model or provider/model:thinking
      "thinkingLevel": "minimal",      // Thinking: off, minimal, low, medium, high, xhigh, max
      "maxLen": 24                     // Maximum title length in characters
    }
  }
}
```

</details>

### /status

Type `/status` to see the session name, ID, file, working directory, Git branch, model, and context usage. To continue in another terminal, run the command on the `Resume` line. If there’s no command yet, send a message to save the session.

<!-- screenshot: the session status card with the resume command highlighted -->
![/status](https://github.com/beixiyo/pi-exts/releases/download/media/status.png)

The card stays in the chat and isn't sent to the model. Pi copies the entire card as text by default. Set `copyToClipboard` to `false` to turn that off.

```json
{ "@jl-org/pi-exts": { "statusCard": { "copyToClipboard": true } } }
```

### Statusline

The left side shows your model, thinking level, and Git branch. The right shows context usage and your provider’s quota. For example, `ctx 42% 84K` means you’ve used about 84,000 tokens, or 42% of the model’s context window.

<!-- screenshot: full-width footer with model/thinking/branch on the left, context% + quotas on the right, extension statusRow below, and session-name badge on the input border -->
![statusline](https://github.com/beixiyo/pi-exts/releases/download/media/statusline.png)

Switching models refreshes the quota for the new model. The session name appears on the input border and works with [pi-vim](https://www.npmjs.com/package/pi-vim).

<details>
<summary>Which services are supported? Why is my quota missing?</summary>

- Supports GLM Coding Plan (zai), Codex subscriptions (ChatGPT sign-in), OpenRouter, DeepSeek, and the OpenAI API. For Antigravity CLI models connected via ACP, Pi checks usage through `agy`.
- OpenRouter balance checks require a management key (`OPENROUTER_MANAGEMENT_KEY`). OpenAI API costs for the current month require an admin key (`OPENAI_ADMIN_KEY`). Missing permissions or failed requests leave that item blank.
- To troubleshoot, start Pi with `QUOTA_DEBUG=1 pi` and check `/tmp/quota-debug.log`.

</details>

<details>
<summary>Statusline layout, colors, and usage formats</summary>

```jsonc
{
  "@jl-org/pi-exts": {
    "statusline": {
      "left": [              // Display order; the left also accepts sessionName
        // Use a theme color name or hex value
        { "type": "model", "color": "#4aa5f0" },
        { "type": "thinking", "color": "#c678dd" },
        { "type": "branch", "color": "#98c379" }
      ],
      "right": [             // Use auto for usage-based colors on the right
        { "type": "context", "color": "auto" },
        { "type": "quota", "color": "auto" }
      ],
      // pct-used  → ctx 42% 84K     pct        → ctx 42% used
      // pct-total → ctx 42%/200K    used-total → ctx 84K/200K
      "contextStyle": "pct-used",
      "labels": {              // Custom labels; quota also uses the used label
        "ctx": "ctx", "used": "used", "thinking": "thinking", "noModel": "no-model"
      },
      "autoLevels": {          // Colors for items set to auto
        "warnAt": 70, "dangerAt": 90,     // Switch to warn at 70% usage and danger at 90%
        "normal": ["#4aa5f0", "#6dc7a8", "#42b3c2", "#98c379"],  // Rotate below warnAt
        "warn": "#e5c07b",
        "danger": "#c24038"
      },
      // Separators and their color on each side
      "separator": { "left": " · ", "right": "  ", "color": "#7f848e" },
      // Show extension updates on a second row
      "statusRow": { "enabled": true, "color": "muted" },
      "hiddenStatusKeys": [],     // Names to hide from the second row
      "quotaRefreshMs": 60000,    // Minimum time between quota checks in ms (60 seconds)
      "badge": {                  // Session name on the input border
        "enabled": true,
        "bg": "#4aa5f0",          // Background; omit fg for automatic text contrast
        "maxWidth": null          // null uses the input width
      }
    }
  }
}
```

</details>

### Mid-sentence completion

Look up a command without going back to the start of your message. After a space, type:

- `$cmd` to see matching skills automatically. For example, `Use $rev` finds skills with `rev` in their names.
- `/cmd` followed by `Tab` to see matching extension commands, prompt templates, and skills.

<!-- screenshot: typing mid-sentence with "$" triggering the command autocomplete -->
![slash anywhere](https://github.com/beixiyo/pi-exts/releases/download/media/slash-anywhere.png)

Selecting an item inserts `/command-name` in your sentence. **It doesn’t run the command.** At the start of a line, `/` still uses Pi’s built-in command and argument completion.

<details>
<summary>Change the trigger and suggestion types</summary>

```jsonc
{
  "@jl-org/pi-exts": {
    "slashAnywhere": {
      "autoTriggerChars": ["$"],  // One symbol per entry; mid-sentence / still needs Tab
      "autoSources": ["skill"]    // Combine skill, extension, and prompt
    }
  }
}
```

</details>

### Reference project code

Type `#create` at the start of a line or after a space to see matching names, types, and file locations. Select a function to insert a reference like `#createDebug lib/debug.ts:12`. A lone `#` doesn’t start a search.

<!-- screenshot: typing "#p" triggering project symbol completion with kind, file location, and detail -->
![symbol reference](https://github.com/beixiyo/pi-exts/releases/download/media/symbol-reference.png)

By default, Pi uses `vv-mcp` from [vv-mcp.nvim](https://github.com/beixiyo/vv-mcp.nvim). Make sure you can run it in your terminal. Custom search commands from project settings only run in trusted projects.

<details>
<summary>Tune search or use your own command-line tool</summary>

```jsonc
{
  "@jl-org/pi-exts": {
    "symbolReference": {
      "enabled": true,       // Enable # completion
      "debounceMs": 80,      // Wait this many ms after typing stops
      "timeoutMs": 30000,    // Search timeout in ms
      "maxResults": 50,      // Maximum number of results
      // Programs and arguments support leading ~ or ~/, $VAR and ${VAR}. Use $$ for a literal $.
      // Unset variables and query text stay as written.
      "command": [           // Program followed by individual arguments; no shell
        "vv-mcp", "lsp",
        "--operation", "workspace_symbols",
        "--uri", "{cwd}",              // Session directory
        "--query", "{query}",          // Query without the #
        "--output-format", "json",
        "--max-results", "{limit}"     // Result limit
      ],
      // {path} is relative to the session directory.
      // Also available: {character}, {kind}, {container}, {detail}
      "insertTemplate": "#{name} {path}:{line}"
    }
  }
}
```

Custom tools print a JSON array to standard output, for example:

```json
[{"name":"createDebug","path":"lib/debug.ts","line":12,"character":17,"kind":"Function"}]
```

`name`, `path`, and `line` are required. Lines and columns start at 1. `character` defaults to 1. Results without a usable location are skipped. The `vv-mcp` format also works:

```json
{ "symbols": { "lib/debug.ts": [{ "name": "createDebug", "range": "12:17-12:28", "kind": "Function" }] } }
```

For no results, print `[]` or `{"symbols":{}}`. For errors, exit with a nonzero code and write details to standard error. Pi warns at most once per session. Keep typing to retry.

</details>

### Tool and code icons

Files get icons based on their names or extensions, such as `package.json`, `.ts`, and `.rs`. For `cd app && pnpm test`, Pi skips `cd` and shows the `pnpm` icon. Unknown commands use `sh`. Code blocks get a language name and icon.

<!-- screenshot: Nerd Font icons for file edits, shell commands, codemode summaries, and fenced code blocks -->
![tool icons](https://github.com/beixiyo/pi-exts/releases/download/media/tool-icons.png)

Icons work with Pi, ACP, and MCP tools. `ask_user` shows a `?`. `codemode` shows one icon for each distinct tool it calls.

Seeing boxes instead of icons? Select a Nerd Font in your terminal or change `enabled` to `false`.

```json
{ "@jl-org/pi-exts": { "toolIcons": { "enabled": true } } }
```

### Collapse tool calls and thinking

Follow tools and thinking live. When they finish, Pi folds consecutive steps into one line. Click the summary to see the list, then click a step for details. A new message or error starts a new group.

<table>
  <tr>
    <th>Before grouping</th>
    <th>Grouped, with details open</th>
  </tr>
  <tr>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/tool-group-before.png" alt="stock Pi tool and thinking timeline" width="420" /></td>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/tool-group-after.png" alt="Pi with tool-group folding" width="420" /></td>
  </tr>
</table>

- `Ctrl+O` expands or collapses tool output. `Ctrl+T` toggles thinking.
- `/tool-group` or `/tool-group toggle` toggles all groups. Replace `toggle` with `expand`, `collapse`, `thinking`, or `status` to open groups, close them, toggle thinking, or see counts.

<details>
<summary>Grouping, expansion, and colors</summary>

```jsonc
{
  "@jl-org/pi-exts": {
    "toolGroup": {
      "enabled": true,                     // Group tool calls
      "defaultCollapsed": true,            // Collapse groups when finished
      // show-running shows active tools only; expand-group opens the whole group;
      // collapse keeps the group closed.
      "runningBehavior": "show-running",
      "minGroupSize": 1,                   // Calls needed to form a group (1–50)
      "soloFoldTools": ["codemode"],       // Fold these tools even on their own
      "alwaysVisibleTools": ["ask_user"],  // Always show these tools separately
      "keepErrorsVisible": true,           // Keep a one-line error visible when folded
      "foldThinking": true,                // Fold completed thinking
      "thinkingRunningBehavior": "show",   // While thinking: show live or collapse
      "absorbThinking": true,              // Include thinking in tool groups
      "showThinkingCount": true,           // Count thoughts in the summary
      "showThinkingPreview": true,         // Preview folded thinking
      "expandNativeOnMemberOpen": false,   // Open the full output with the tool
      "showIcons": true,                   // Show icons; defaults to toolIcons.enabled
      "showDuration": true,                // Show elapsed time
      "showCodemodeChildren": true,        // Count calls made inside codemode
      "maxSummaryItems": 5,                // Tool types in each summary (1–20)
      "maxCodemodeSummaryItems": 4,        // Tool types in a codemode summary (1–20)
      "paddingY": 1,                       // Blank lines above and below (0–3)
      // Use theme colors, #RRGGBB, oklch, okhsl, or transparent
      "colors": {
        "headerBg": "selectedBg",          // Group header background
        "errorHeaderBg": "toolErrorBg",    // Error header and summary background
        "listBg": "customMessageBg",       // Expanded list background
        "thinkingBg": "toolPendingBg"      // Background for standalone thinking
      },
      "commandName": "tool-group"          // Command name; false disables the command
    }
  }
}
```

</details>

### Highlight code changes

When Pi uses `edit`, different backgrounds mark added and removed lines. A stronger shade highlights the words that changed. This also works when you open `edit` inside a tool group.

<table>
  <tr>
    <th>Original comparison</th>
    <th>With highlighting</th>
  </tr>
  <tr>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/diff-highlight-before.png" alt="stock Pi diff" width="420" /></td>
    <td><img src="https://github.com/beixiyo/pi-exts/releases/download/media/diff-highlight-after.png" alt="Pi with diff-highlight" width="420" /></td>
  </tr>
</table>

With at least 110 columns available, the old code appears on the left and the new code on the right. Narrower windows use one column.

![Side-by-side comparison in a wide window](https://github.com/beixiyo/pi-exts/releases/download/media/diff-highlight-split.png)

<details>
<summary>Layout, colors, and language detection</summary>

```jsonc
{
  "@jl-org/pi-exts": {
    "diffHighlight": {
      "enabled": true,                   // Highlight edits
      "layout": "auto",                  // auto, split (side by side), or unified (one column)
      "splitMinWidth": 110,              // Width for automatic split view (60–300 columns)
      "appearance": "auto",              // auto follows the theme, or choose dark or light
      // Backgrounds accept theme colors, #RRGGBB, oklch, okhsl, or transparent.
      "cardBg": "toolPendingBg",         // Card background; native restores the original
      "fallbackBg": "transparent",       // Background outside the card; card uses the same color
      "fullBleed": true,                 // Extend line backgrounds to both edges
      "dark": {                          // Dark theme backgrounds
        "addLine": "#323C33",            // Added lines
        "delLine": "#2D1615",            // Removed lines
        "addWord": "#3E5633",            // Added words
        "delWord": "#621D21"             // Removed words
      },
      "light": {                         // Light themes can also set the four colors above
        "lineMix": 0.12,                 // Line tint strength
        "wordMix": 0.28                  // Word tint strength
      },
      "wordDiff": {
        "enabled": true,                 // Highlight changed words
        "minSimilarity": 0.25,           // Skip pairs below this similarity (0–1)
        "maxTokens": 240,                // Skip lines over this many words or symbols (1–1,000)
        "pairing": "equal"               // equal: match only equal line counts; none: disable
      },
      "tabWidth": 3,                     // Spaces per tab (1–16)
      "indentWrappedLines": true,        // Align wrapped lines with the code indentation
      // Also covers Markdown, .env.*, and <script> and <style> in HTML, Vue, and Svelte.
      "syntax": {
        "enabled": true,                 // Enable syntax highlighting
        "plainFg": "text",               // Added and removed text without syntax highlighting
        "contextFg": "toolDiffContext",  // Unchanged text without syntax highlighting
        // Set a language by filename or extension. Use false to disable highlighting.
        "filenames": {},                 // Example: {".myrc":"bash","Dockerfile":false}
        "extensions": {}                 // Example: {"mts":"typescript","txt":false}
      }
    }
  }
}
```

</details>

### Inline code background

Give inline code like `npm test` a background color without changing code blocks. See [before and after](#before-and-after). `fg` sets the text color and `bg` the background.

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

With ACP (Agent Client Protocol), you can use other coding assistants inside Pi, see their output live, and approve tool requests. To try OpenCode:

1. Install OpenCode and sign in from your terminal.
2. Add the following to `~/.pi/agent/settings.json`.
3. In Pi, type `/reload` and choose a model under `acp` in `/model`.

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

Pi caches the model list for 24 hours. If you see only `Backend default`, use that model or refresh the list with `/acp-refresh`.

`/resume` reconnects if the assistant supports it. Switching branches with `/tree` or using `/fork` starts a new ACP session without reverting files.

<details>
<summary>Configure agy and OpenCode together, permissions, and scripts</summary>

```jsonc
{
  "@jl-org/pi-exts": {
    "acp": {
      "agents": {
        "agy": {
          // Use the CLI login by default, or select a method with authMethod.
          "command": "agy",         // Program to run
          "args": ["acp"],          // Launch arguments
          // false asks each time. true or "allow_once" picks “Allow once” for every request.
          // "allow_always" picks “Always allow”. The assistant decides the scope and duration.
          // Pi cancels the request if the selected option isn’t available.
          "autoApproveTools": false,
          "env": {},                // Environment variables for the program
          "timeoutMs": 15000,       // Timeout per connection or resume request in ms
          "hooks": [                // Run scripts on events; omit hooks to skip them
            {
              "events": ["tool_call_update"],    // Events that trigger the script
              "command": "node",                 // Script runner
              "args": ["/path/to/acp-hook.mjs"]  // Use your own script path
            }
          ]
        },
        "opencode": { "command": "opencode", "args": ["acp"] }
      }
    }
  }
}
```

Set `PI_ACP_AGENTS` to override individual entries by name. For example, `{"agy":null}` disables only `agy`.

</details>

<details>
<summary>What data does an ACP script receive?</summary>

When `events` matches `update.sessionUpdate`, Pi runs the script in the session’s working directory and sends one line of JSON to standard input. A completed edit might look like this:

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

`agentId` is the name in your settings. `sessionId` belongs to the external assistant, not Pi. In an [ACP update](https://agentclientprotocol.com/protocol/v1/prompt-turn), `status` and `content` can be absent or arrive separately. Match them by `toolCallId`.

The assistant doesn’t wait for scripts to finish. Don’t have them rewrite a file the assistant is still editing.

</details>

## pretty-cat theme

Choose `pretty-cat` in `/settings` or put `theme` at the top level of `settings.json`. This Tokyo Night theme matches the default statusline and inline code colors.

```json
{ "theme": "pretty-cat" }
```

To skip the theme, turn it off in `pi config` or replace the package’s entry in the `packages` array with:

```json
{ "source": "npm:@jl-org/pi-exts", "themes": [] }
```

## Privacy and permissions

- **Model requests:** automatic naming sends your first message to the title model. Running `/rename` without a title uses recent conversation text. Scheduled tasks can call tools and change files just like a normal request. Check the instructions before scheduling them.
- **Local programs:** ACP, scripts, and `#` completion run programs you configure. Use only commands you trust. The default `vv-mcp` tool may start Neovim.
- **Background tasks:** `bg` and `/bg` run shell commands with your local permissions, not in a sandbox. Commands and logs can contain sensitive data. The model can read task output.
- **Clipboard:** `/yank`, `/status` (by default), and `y` in `/bg` and `/changes` copy text. Check local paths and session details before sharing.

<details>
<summary>Local files and quota checks</summary>

- The extensions read Pi settings and session records. Pi stores the title and scheduled tasks in the session. A temporary lock file beside it prevents duplicate runs across windows. Pi caches model lists in `~/.pi/agent/acp-catalog/` and file comparisons in `~/.pi/agent/changes/`.
- The statusline checks only the current provider. It uses credentials from `auth.json` or the relevant environment variable and never changes `auth.json`. Providers include `api.z.ai`, `open.bigmodel.cn`, `chatgpt.com/backend-api/wham/usage`, `openrouter.ai`, `api.deepseek.com`, and `api.openai.com`. For `agy`, it runs the CLI’s `/usage` command.
- Inside tmux, the extensions use OSC 52 to send copied text to your terminal.

</details>

## Other packages I use

| Package | What it does |
| --- | --- |
| [`pi-subagents`](https://www.npmjs.com/package/pi-subagents) | Delegate tasks to several assistants or script the order of work |
| [`pi-vim`](https://www.npmjs.com/package/pi-vim) | Use Vim keys in Pi’s input box |
| [`@ff-labs/pi-fff`](https://www.npmjs.com/package/@ff-labs/pi-fff) | Fuzzy-search filenames and file contents |

Add the packages you want to the `packages` array in `settings.json`:

```json
{
  "packages": [
    "npm:pi-subagents",
    "npm:pi-vim",
    "npm:@ff-labs/pi-fff"
  ]
}
```
