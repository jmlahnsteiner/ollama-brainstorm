# MLX Brainstorm

An Obsidian plugin that lets you ask questions directly inside your notes, answered in real time by a local LLM running via [mlx_lm.server](https://github.com/ml-explore/mlx-examples/tree/main/llms).

Responses stream inline into the document as the model generates them. No internet connection required — everything runs on your Mac.

---

## Requirements

- macOS with Apple Silicon (M1/M2/M3/M4)
- [mlx-lm](https://github.com/ml-explore/mlx-examples/tree/main/llms) installed (`pip install mlx-lm`)
- Obsidian 1.0+

---

## Setup

**1. Start the MLX server**

```bash
mlx_lm.server --model mlx-community/Qwen3-4B-4bit --port 8080
```

Replace the model with any MLX-compatible model from HuggingFace. The server must be running before you use the plugin.

**2. Build the plugin**

```bash
npm install
npm run build        # build once
# or
npm run dev          # watch mode — rebuilds main.js on every save to main.ts
```

**3. Install the plugin**

Copy `main.js` and `manifest.json` into your vault's plugin folder:

```
<your-vault>/.obsidian/plugins/mlx-brainstorm/
```

Then enable it in **Settings → Community plugins**.

**4. Configure**

Open **Settings → MLX Brainstorm** and confirm the server URL matches where you started `mlx_lm.server` (default: `http://localhost:8080`).

---

## Usage

### Ask a question at the cursor

1. Type your question on any line in a note
2. Press `Cmd+Shift+Enter`

The plugin sends the question plus the surrounding note as context, and streams the answer directly into the document.

### Ask a question via modal

Press `Cmd+Shift+O` to open a prompt. Type your question and press `Enter`. The full document is sent as context.

### Cancel a request

Open the command palette (`Cmd+P`) and run **Cancel ongoing MLX request** to stop mid-stream.

### Switch models

Run **List available MLX models** from the command palette to see what's available on your server and switch with a click.

---

## Question formats

The cursor-based command (`Cmd+Shift+Enter`) treats the current line as the question. It recognises these prefixes and strips them automatically:

| Format | Example |
|--------|---------|
| Plain line | `What are the key themes here?` |
| `Q:` prefix | `Q: What are the key themes here?` |
| Obsidian comment | `%%Q: What are the key themes here?%%` |

---

## Settings

| Setting | Default | Description |
|---------|---------|-------------|
| MLX server URL | `http://localhost:8080` | Base URL of your running `mlx_lm.server` |
| Model | `mlx-community/Qwen3-4B-4bit` | HuggingFace model ID |
| Context mode | Full document | What gets sent as context (see below) |
| Response style | Callout block | How answers are inserted into the note |
| Max context characters | 100,000 | Truncation limit (~25k tokens). Most recent content is kept. |
| System prompt | *(brainstorm partner)* | Instructions sent to the model before every conversation |

### Context modes

- **Full document** — sends the entire note, minus the question line
- **Everything above cursor** — sends only the lines above where your cursor is
- **Selected text only** — sends only what you have highlighted

### Response styles

- **Callout block** — wraps the answer in `> [!ai]+ ModelName · HH:MM` (default, easy to distinguish from your own writing)
- **Horizontal rule** — inserts `---` then the answer as plain text
- **Inline** — inserts the answer with no decoration

---

## Tips

- The server needs to be running before you query. If you get an error notice, check that `mlx_lm.server` is still up.
- Context is truncated from the **beginning** if it exceeds the character limit, so the most recent content always gets sent.
- The system prompt can be changed per-vault — useful if you want a different persona for different notebooks.
- Thinking tokens (internal `<think>` blocks emitted by Qwen3 and similar models) are automatically stripped from the output.

---

## Keyboard shortcuts

| Action | Shortcut |
|--------|----------|
| Ask using current line | `Cmd+Shift+Enter` |
| Ask with typed question | `Cmd+Shift+O` |
| Cancel request | Command palette |
