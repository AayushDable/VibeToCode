# VibeToCode

*Vibe → code, or code + vibe → code. One key.*

> **VibeToCode is \*ba-dum-tss 🥁\* vibecoded, yet human reviewed.** Written with AI assistance, and the author reads the source before every release. It has no runtime dependencies, no telemetry, and talks only to the endpoint you configure.

Press a key, say what you want, and the code appears in your editor. No chat panel, no Keep/Undo step. If you don't like the result, press `Ctrl+Z`.

## How to use it

Click in the editor and press `Ctrl+I` (`Cmd+I` on Mac). A small box opens. What happens next depends on what you had selected.

| You have... | You type... | Result |
| --- | --- | --- |
| **Nothing selected** | what you need, e.g. `json string to object` | The code (`json.loads()`) is inserted at your cursor |
| **Code selected** | an instruction, e.g. `add a docstring`, `simplify`, `use a list comprehension` | The selection is replaced with the rewritten code |
| **A stub or comment selected** | nothing (leave the box empty and press Enter) | The selection is replaced with its implementation |

Press `Esc` to cancel. Your last instruction is pre-filled and selected, so you can tweak it or just type over it. Inserted code is re-indented to match the code it replaces, including tab-indented files.

## Two models: fast and strong

| Key | Mac | Model | Use it for |
| --- | --- | --- | --- |
| `Ctrl+I` | `Cmd+I` | **Fast** (`vibetocode.model`) | Everyday edits, instant answers |
| `Ctrl+Shift+I` | `Cmd+Shift+I` | **Strong** (`vibetocode.strongModel`) | Harder requests that need a smarter model |

- For the fast model, a low-latency **instruct or minimal-reasoning** model is recommended, so replies come back almost immediately. Reasoning models work too, they are just slower.
- The strong model has its own reasoning effort (`vibetocode.strongReasoningEffort`).
- Both models share the **same endpoint, API key and conversation**. Ask the fast model for a first version, then ask the strong model to improve it.
- The input box title shows which model you are talking to.
- If no strong model is set, `Ctrl+Shift+I` tells you and offers to open the setting. It never quietly uses the fast model.

## Conversation memory

Turn on `vibetocode.conversationMemory` (or run **VibeToCode: Toggle Conversation Memory**) and the model remembers your earlier requests and its own replies. Follow-ups like "now make it longer" or "add error handling" refer to what it just wrote. Memory is off by default; with it off, every request is independent.

- **Context indicator.** While memory is on, the status bar (bottom right) shows how full the context is, for example `12.4k / 32k · 91% cached`. Click it to clear memory, set the context size, or turn memory off. It turns warning-colored from 70%. The numbers come from the token usage your server reports; if it reports none, the figure is an estimate marked `~`. The cached share appears when the provider reports it.
- **Full context.** Set `vibetocode.memoryContextTokens` to your model's context size. When the conversation would use more than 80% of it, the middle is dropped and the start and the latest edits are kept. It trims in one go to about 70%, so the start of each request stays identical (friendly to provider prompt caches) until the next trim.
- **Re-selected code.** If you select exactly the code the model wrote last (indentation doesn't matter), it isn't sent a second time.
- **Clearing.** **VibeToCode: Clear Memory** starts fresh. History lives in memory only and is gone when the window reloads. Only the final code is remembered, never the reasoning.
- **Two models, one memory.** Both models read and write the same conversation. Token counts are calibrated per model, but the context limit is one setting, so set it to the smaller of your two models' windows.

## Long code

Rewriting a long selection normally means the model types the whole thing back for every small change, and reply tokens are the expensive ones. When you select **more than 100 lines** (`vibetocode.longCodeLines`) and give an instruction, VibeToCode switches to **anchored parts**:

- The code is split into parts. A part starts with an **anchor comment** (`# @part load-file: reads a file`, in the comment style of your language) and runs until the next anchor. Anchors are what the model uses to find a part, instead of line numbers that change with every edit.
- **No anchors yet?** The model is asked first to add them: comments only, parts of about 15 to 40 lines. The extension checks that nothing but `@part` comments were added and that no part is too long (anything missing goes back to the model), and then does your edit on the anchored code. The anchors stay in your code, so the next request can skip this step.
- The model is shown the code once and replies with only the parts that change: `@@ replace load-file .. main` (the id of the part and the id of the part after it, which the extension checks), `@@ insert after main .. END`, `@@ delete load-file .. main`. The extension applies them itself and puts the full result in your editor. Parts the model did not touch stay exactly as they were.
- With conversation memory on, the code stays in the conversation. Select the same code again (the result you just got, unchanged) and only your instruction is sent, plus the list of parts with their sizes. If you changed the code by hand, or it has been trimmed out of the context, it is sent in full again.
- If the model wants to read first, it can reply `@@ view load-file` (or `@@ view` for all of it) and gets the current text back.
- Nothing is applied until the whole edit checks out; a wrong part id or a wrong "next part" is shown to the model together with the real list of parts. A repeated id is renamed (`load-file-2`).
- Without memory it still saves reply tokens, but the code is sent every time.

A part may be at most 60% of `vibetocode.longCodeLines` lines (60 by default). Set `vibetocode.longCodeLines` to `0` to turn this off. It only applies to "selection + instruction"; stubs (empty box) and the quick box work as before. A model that cannot follow the format gives an error after four tries and changes nothing, so use the strong model for it or turn the setting off.

## Agent Observer

A debug sidebar that shows what the extension is doing, as a chat. Run **VibeToCode: Open Agent Observer** from the Command Palette (`Ctrl+Shift+P`). An eye icon appears in the activity bar and recording starts. **VibeToCode: Close Agent Observer** stops it, forgets everything and hides the icon. To bind a key, add a `vibetocode.openObserver` entry to your keybindings.

For every request it shows, as it streams in:

- **What you asked**, and the **decisions** the extension made, with reasons: long-code mode or not, annotating or not, "snapshot matches, sending only your instruction (256 characters instead of 2404)", "sending the code in full because 1 line changed since the snapshot (a manual edit or an undo)", "context full, dropped 3 exchanges", "snapshot trimmed away, resending".
- **What was sent**: a token bar split into system prompt, examples, history and the request itself, and a button to see every message exactly as the server received it.
- **The model's reply**: reasoning, the raw text, what cleanup turned it into, token usage, cache share and time to first token.
- **Edits** in long-code mode: the annotate tries, which parts were replaced, inserted or deleted, which edits were rejected and why, and each retry or `@@ view` request.
- **The result**: what went into the editor, or why nothing did (failed, cancelled, file changed).
- **Right now**: memory, context fill, models and stored snapshots.

*Copy log* and *Open log* export everything as Markdown. The observer keeps your code, prompts and replies in memory while it is on (the status bar says "Observing"). Your API key is never recorded. Nothing is written to disk, and it is gone when the window reloads. `vibetocode.observerMaxRuns` sets how many requests are kept. When it is closed it costs nothing.

## Reasoning models

Replies stream in. While a reasoning model thinks, its reasoning scrolls in the status bar (bottom right) and the code is inserted once it is written. Click the status bar item, or run **VibeToCode: Show Reasoning**, to read the full thinking. Click Cancel on the notification to stop. Both `reasoning` / `reasoning_content` fields and inline `<think>` tags are understood.

## Setup

1. Run **VibeToCode: Set API Key** from the Command Palette and paste your key. It is stored in your OS keychain, not in a settings file. Local servers on your own network don't need one.
2. Set the endpoint and models in settings (search `vibetocode`):
   - `vibetocode.apiBase`: defaults to OpenRouter. Also works with Ollama, llama.cpp, OpenAI and any other OpenAI-style endpoint, e.g. `http://localhost:11434/v1`.
   - `vibetocode.model`: your fast model.
   - `vibetocode.strongModel`: your strong model (optional).

### Using a model on another machine over Tailscale

Plain `http://` is normally refused for anything that is not on your own machine or private network. If your model runs on another device on your [Tailscale](https://tailscale.com) network (for example Ollama on a home server):

1. Turn on `vibetocode.allowTailscale` in your settings. It is off by default.
2. Set `vibetocode.apiBase` to the device's Tailscale address, for example `http://my-pc.tailnet-name.ts.net:11434/v1` or `http://100.101.102.103:11434/v1`.

Short names such as `http://my-pc:11434` are not accepted. Use the full `.ts.net` name or the `100.x.x.x` address. Like other local addresses, Tailscale devices do not need an API key.

## Settings

| Setting | Meaning |
| --- | --- |
| `vibetocode.apiBase` | OpenAI-style endpoint, e.g. `http://localhost:11434/v1` or `https://openrouter.ai/api/v1` |
| `vibetocode.allowTailscale` | Allow plain `http://` to Tailscale devices (`100.64.0.0/10` addresses and `*.ts.net` names). Off by default |
| `vibetocode.model` | Fast model, used by `Ctrl+I` |
| `vibetocode.strongModel` | Strong model, used by `Ctrl+Shift+I`. Same endpoint and key as the fast model |
| `vibetocode.reasoningEffort` | How hard the fast model thinks: `minimal`, `low`, `medium`, `high`, or any value your provider supports. Empty = model default. Quick way: **VibeToCode: Set Reasoning Effort** |
| `vibetocode.strongReasoningEffort` | Same, for the strong model only. Empty = model default (the fast model's value is not reused). Quick way: **VibeToCode: Set Strong Reasoning Effort** |
| `vibetocode.conversationMemory` | Remember earlier requests and replies (off by default) |
| `vibetocode.memoryContextTokens` | Your model's context size; the middle of the conversation is dropped past 80% of it (default 32000) |
| `vibetocode.longCodeLines` | Selections longer than this many lines (with an instruction) are worked on in anchored parts (`@part` comments are added if missing). `0` = off (default 100) |
| `vibetocode.showMemoryStatus` | Show the context indicator while memory is on (default on) |
| `vibetocode.showReasoning` | Show streaming reasoning in the status bar |
| `vibetocode.timeoutSeconds` | Give up after this long with no data from the model (default 120) |
| `vibetocode.temperature` | Sampling temperature; `-1` omits it (some reasoning models reject it) |
| `vibetocode.implementMaxTokens` | Optional cap on reply length. `0` (default) = no cap; keep it `0` for reasoning models |
| `vibetocode.systemPrompt` | Prompt for the quick box (nothing selected) |
| `vibetocode.implementPrompt` | Prompt for implementing a selected stub |
| `vibetocode.rewritePrompt` | Prompt for rewriting a selection with your instruction |
| `vibetocode.copyQueryToClipboard` | Also copy what you type in the box |

## Keyboard shortcuts

`Ctrl+I` and `Ctrl+Shift+I` replace VS Code's default bindings for those keys while the editor has focus. If they clash with something you use, rebind them under Keyboard Shortcuts (`VibeToCode: Ask` and `VibeToCode: Ask (Strong Model)`). On Linux, `Ctrl+Shift+I` is Format Document by default, so rebind either one.

## Privacy and security

- Your query, or the code you have selected, is sent to the endpoint you configure and nowhere else. With a hosted provider like OpenRouter that means it leaves your machine, so don't select secrets or private code.
- No telemetry.
- The reply is inserted as text. It is never executed. Review it before running it.
- Settings are user-level only, so a project's `.vscode/settings.json` cannot redirect your requests or key.
- Plain `http://` is refused for anything except localhost and private-network addresses. If you use [Tailscale](https://tailscale.com), turn on `vibetocode.allowTailscale` to also allow Tailscale devices (`100.64.0.0/10` addresses and `*.ts.net` names). It is off by default.
- Requests time out when the model goes silent for 120 seconds (configurable).

## Disclaimer

- **AI output can be wrong.** Review every change before you keep or run it.
- **Use version control.** The extension only replaces the text you selected, in a single edit you can undo with `Ctrl+Z`, but it is still your job to check the result and keep backups.
- **Use at your own risk.** This software is provided "as is", without warranty of any kind, as described in the MIT license. The author is not liable for any loss or damage arising from its use.
- **Not affiliated.** VibeToCode is an independent project. It is not affiliated with or endorsed by OpenAI, OpenRouter, Ollama, or any other provider. Their names are used only to describe compatible endpoints.

## Development

```
npm test
npx @vscode/vsce package
```

## License

MIT
