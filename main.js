var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// main.ts
var main_exports = {};
__export(main_exports, {
  default: () => MlxBrainstormPlugin
});
module.exports = __toCommonJS(main_exports);
var import_obsidian = require("obsidian");
var DEFAULT_SETTINGS = {
  mlxUrl: "http://localhost:8080",
  model: "mlx-community/Qwen3-4B-4bit",
  contextMode: "full",
  systemPrompt: "You are a thoughtful brainstorming partner. The user shares notes and asks questions inline. Be concise, intellectually honest, and generative. Match the register of the note.",
  responseStyle: "callout",
  maxContextChars: 1e5
};
async function mlxChat(settings, messages, onChunk, onDone, onError) {
  const body = JSON.stringify({
    messages,
    stream: true,
    max_tokens: 4096
  });
  let thinkBuf = "";
  let inThink = false;
  let thinkDone = false;
  function filterThink(chunk) {
    if (thinkDone) return chunk;
    thinkBuf += chunk;
    if (inThink) {
      const endIdx = thinkBuf.indexOf("</think>");
      if (endIdx !== -1) {
        thinkDone = true;
        inThink = false;
        const out2 = thinkBuf.slice(endIdx + 8).replace(/^\n+/, "");
        thinkBuf = "";
        return out2;
      }
      return "";
    }
    const OPEN = "<think>";
    if (thinkBuf.startsWith(OPEN)) {
      inThink = true;
      thinkBuf = thinkBuf.slice(OPEN.length);
      return "";
    }
    if (OPEN.startsWith(thinkBuf)) {
      return "";
    }
    thinkDone = true;
    const out = thinkBuf;
    thinkBuf = "";
    return out;
  }
  try {
    const response = await fetch(`${settings.mlxUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body
    });
    if (!response.ok || !response.body) {
      throw new Error(`MLX responded ${response.status}: ${await response.text()}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const lines = decoder.decode(value).split("\n").filter(Boolean);
      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        const data = line.slice(6).trim();
        if (data === "[DONE]") {
          onDone();
          return;
        }
        try {
          const json = JSON.parse(data);
          const content = json.choices?.[0]?.delta?.content;
          if (content) {
            const filtered = filterThink(content);
            if (filtered) onChunk(filtered);
          }
          if (json.choices?.[0]?.finish_reason === "stop") {
            onDone();
            return;
          }
        } catch {
        }
      }
    }
    onDone();
  } catch (err) {
    onError(err instanceof Error ? err : new Error(String(err)));
  }
}
function extractContext(editor, settings) {
  const cursor = editor.getCursor();
  const fullText = editor.getValue();
  const lines = fullText.split("\n");
  const questionLine = lines[cursor.line].trim();
  const question = questionLine.replace(/^%%Q:\s*/i, "").replace(/%%$/, "").replace(/^Q:\s*/i, "").trim();
  let context;
  if (settings.contextMode === "selection" && editor.somethingSelected()) {
    context = editor.getSelection();
  } else if (settings.contextMode === "above") {
    context = lines.slice(0, cursor.line).join("\n");
  } else {
    context = [
      ...lines.slice(0, cursor.line),
      ...lines.slice(cursor.line + 1)
    ].join("\n");
  }
  if (context.length > settings.maxContextChars) {
    context = "...[truncated]\n" + context.slice(-settings.maxContextChars);
  }
  return { context, question: question || questionLine };
}
function buildResponsePrefix(style, model) {
  const timestamp = (/* @__PURE__ */ new Date()).toLocaleTimeString("de-AT", { hour: "2-digit", minute: "2-digit" });
  const shortModel = model.includes("/") ? model.split("/").pop() : model;
  switch (style) {
    case "callout":
      return `
> [!ai]+ ${shortModel} \xB7 ${timestamp}
> `;
    case "hr":
      return `

---
**${shortModel} \xB7 ${timestamp}**

`;
    case "inline":
    default:
      return `

`;
  }
}
function formatChunkForStyle(chunk, style) {
  if (style === "callout") {
    return chunk.replace(/\n/g, "\n> ");
  }
  return chunk;
}
function buildResponseSuffix(style) {
  return style === "callout" ? "\n" : "\n\n";
}
var MlxBrainstormPlugin = class extends import_obsidian.Plugin {
  settings;
  activeRequest = null;
  async onload() {
    await this.loadSettings();
    this.addCommand({
      id: "ask-at-cursor",
      name: "Ask MLX (use current line as question)",
      editorCallback: (editor, view) => {
        this.runQuery(editor, view);
      },
      hotkeys: [{ modifiers: ["Mod", "Shift"], key: "Enter" }]
    });
    this.addCommand({
      id: "ask-prompt",
      name: "Ask MLX (type a question)",
      editorCallback: (editor, view) => {
        new QuestionModal(this.app, (question) => {
          this.runQueryWithQuestion(editor, view, question);
        }).open();
      },
      hotkeys: [{ modifiers: ["Mod", "Shift"], key: "o" }]
    });
    this.addCommand({
      id: "cancel-request",
      name: "Cancel ongoing MLX request",
      callback: () => {
        if (this.activeRequest) {
          this.activeRequest.abort();
          this.activeRequest = null;
          new import_obsidian.Notice("MLX request cancelled.");
        }
      }
    });
    this.addCommand({
      id: "list-models",
      name: "List available MLX models",
      callback: () => this.listModels()
    });
    this.addSettingTab(new MlxSettingTab(this.app, this));
  }
  async runQuery(editor, view) {
    const { context, question } = extractContext(editor, this.settings);
    await this.executeQuery(editor, question, context);
  }
  async runQueryWithQuestion(editor, view, question) {
    const fullContext = editor.getValue();
    const context = fullContext.length > this.settings.maxContextChars ? "...[truncated]\n" + fullContext.slice(-this.settings.maxContextChars) : fullContext;
    await this.executeQuery(editor, question, context);
  }
  async executeQuery(editor, question, context) {
    if (!question.trim()) {
      new import_obsidian.Notice("No question found. Place cursor on a question line or use Cmd+Shift+O.");
      return;
    }
    new import_obsidian.Notice(`Asking ${this.settings.model}\u2026`, 2e3);
    const messages = [
      { role: "system", content: this.settings.systemPrompt },
      {
        role: "user",
        content: context ? `Here is my note for context:

${context}

---

Question: ${question}` : question
      }
    ];
    const docEnd = { line: editor.lastLine(), ch: editor.getLine(editor.lastLine()).length };
    const prefix = buildResponsePrefix(this.settings.responseStyle, this.settings.model);
    editor.replaceRange(prefix, docEnd);
    let insertPos = {
      line: editor.lastLine(),
      ch: editor.getLine(editor.lastLine()).length
    };
    this.activeRequest = new AbortController();
    await mlxChat(
      this.settings,
      messages,
      (chunk) => {
        const formatted = formatChunkForStyle(chunk, this.settings.responseStyle);
        const currentEnd = {
          line: editor.lastLine(),
          ch: editor.getLine(editor.lastLine()).length
        };
        editor.replaceRange(formatted, currentEnd);
        editor.scrollIntoView({ from: currentEnd, to: currentEnd }, true);
      },
      () => {
        const suffix = buildResponseSuffix(this.settings.responseStyle);
        const end = {
          line: editor.lastLine(),
          ch: editor.getLine(editor.lastLine()).length
        };
        editor.replaceRange(suffix, end);
        this.activeRequest = null;
        new import_obsidian.Notice("Done.", 1500);
      },
      (err) => {
        if (err.name === "AbortError") return;
        new import_obsidian.Notice(`MLX error: ${err.message}`);
        console.error("MLX plugin error:", err);
        this.activeRequest = null;
      }
    );
  }
  async listModels() {
    try {
      const res = await (0, import_obsidian.requestUrl)({ url: `${this.settings.mlxUrl}/v1/models` });
      const models = res.json.data?.map((m) => m.id) ?? [];
      new ModelListModal(this.app, models, (selected) => {
        this.settings.model = selected;
        this.saveSettings();
        new import_obsidian.Notice(`Model switched to ${selected}`);
      }).open();
    } catch (e) {
      new import_obsidian.Notice("Could not reach MLX server. Is `mlx_lm.server` running?");
    }
  }
  async loadSettings() {
    const saved = await this.loadData();
    if (saved?.maxContextChars === 12e3) delete saved.maxContextChars;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
  }
  async saveSettings() {
    await this.saveData(this.settings);
  }
};
var QuestionModal = class extends import_obsidian.Modal {
  onSubmit;
  constructor(app, onSubmit) {
    super(app);
    this.onSubmit = onSubmit;
  }
  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "Ask MLX" });
    const input = contentEl.createEl("input", {
      type: "text",
      placeholder: "Your question\u2026"
    });
    input.style.cssText = "width:100%;font-size:1em;padding:8px;margin-top:8px;border-radius:4px;border:1px solid var(--background-modifier-border);background:var(--background-primary);color:var(--text-normal);";
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        this.close();
        this.onSubmit(input.value.trim());
      }
      if (e.key === "Escape") this.close();
    });
    setTimeout(() => input.focus(), 50);
  }
  onClose() {
    this.contentEl.empty();
  }
};
var ModelListModal = class extends import_obsidian.Modal {
  models;
  onSelect;
  constructor(app, models, onSelect) {
    super(app);
    this.models = models;
    this.onSelect = onSelect;
  }
  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "Available MLX Models" });
    if (this.models.length === 0) {
      contentEl.createEl("p", { text: "No models found." });
      return;
    }
    this.models.forEach((m) => {
      const btn = contentEl.createEl("button", { text: m });
      btn.style.cssText = "display:block;width:100%;margin:4px 0;padding:8px;text-align:left;cursor:pointer;border-radius:4px;border:1px solid var(--background-modifier-border);background:var(--background-secondary);color:var(--text-normal);";
      btn.addEventListener("click", () => {
        this.close();
        this.onSelect(m);
      });
    });
  }
  onClose() {
    this.contentEl.empty();
  }
};
var MlxSettingTab = class extends import_obsidian.PluginSettingTab {
  plugin;
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }
  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "MLX Brainstorm" });
    new import_obsidian.Setting(containerEl).setName("MLX server URL").setDesc("Base URL of your local mlx_lm.server instance").addText(
      (t) => t.setValue(this.plugin.settings.mlxUrl).onChange(async (v) => {
        this.plugin.settings.mlxUrl = v;
        await this.plugin.saveSettings();
      })
    );
    new import_obsidian.Setting(containerEl).setName("Model").setDesc("HuggingFace model ID passed to mlx_lm.server (e.g. mlx-community/Qwen3-4B-4bit)").addText(
      (t) => t.setPlaceholder("mlx-community/Qwen3-4B-4bit").setValue(this.plugin.settings.model).onChange(async (v) => {
        this.plugin.settings.model = v;
        await this.plugin.saveSettings();
      })
    );
    new import_obsidian.Setting(containerEl).setName("Context mode").setDesc("What to send as context with each question").addDropdown(
      (d) => d.addOption("full", "Full document").addOption("above", "Everything above cursor").addOption("selection", "Selected text only").setValue(this.plugin.settings.contextMode).onChange(async (v) => {
        this.plugin.settings.contextMode = v;
        await this.plugin.saveSettings();
      })
    );
    new import_obsidian.Setting(containerEl).setName("Response style").setDesc("How responses are inserted into the note").addDropdown(
      (d) => d.addOption("callout", "Callout block (> [!ai]+)").addOption("hr", "Horizontal rule separator").addOption("inline", "Inline (no decoration)").setValue(this.plugin.settings.responseStyle).onChange(async (v) => {
        this.plugin.settings.responseStyle = v;
        await this.plugin.saveSettings();
      })
    );
    new import_obsidian.Setting(containerEl).setName("Max context characters").setDesc("Truncate context to this many chars (most recent kept)").addText(
      (t) => t.setValue(String(this.plugin.settings.maxContextChars)).onChange(async (v) => {
        const n = parseInt(v);
        if (!isNaN(n)) {
          this.plugin.settings.maxContextChars = n;
          await this.plugin.saveSettings();
        }
      })
    );
    new import_obsidian.Setting(containerEl).setName("System prompt").setDesc("Persona/instructions sent to the model").addTextArea(
      (t) => t.setValue(this.plugin.settings.systemPrompt).onChange(async (v) => {
        this.plugin.settings.systemPrompt = v;
        await this.plugin.saveSettings();
      })
    );
  }
};
