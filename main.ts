import {
	App,
	Editor,
	MarkdownView,
	Modal,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
} from "obsidian";

// ── Settings ────────────────────────────────────────────────────────────────

interface MlxSettings {
	mlxUrl: string;
	model: string;
	contextMode: "full" | "selection" | "above";
	systemPrompt: string;
	responseStyle: "callout" | "inline" | "hr";
	maxContextChars: number;
}

const DEFAULT_SETTINGS: MlxSettings = {
	mlxUrl: "http://localhost:8080",
	model: "mlx-community/Qwen3-4B-4bit",
	contextMode: "full",
	systemPrompt:
		"You are a thoughtful brainstorming partner. The user shares notes and asks questions inline. Be concise, intellectually honest, and generative. Match the register of the note.",
	responseStyle: "callout",
	maxContextChars: 100000,
};

// ── MLX API (OpenAI-compatible) ──────────────────────────────────────────────

interface MlxMessage {
	role: "system" | "user" | "assistant";
	content: string;
}

async function mlxChat(
	settings: MlxSettings,
	messages: MlxMessage[],
	onChunk: (token: string) => void,
	onDone: () => void,
	onError: (err: Error) => void
): Promise<void> {
	const body = JSON.stringify({
		messages,
		stream: true,
		max_tokens: 4096,
	});

	// Strip <think>…</think> blocks that Qwen3 and similar models emit before answering
	let thinkBuf = "";
	let inThink = false;
	let thinkDone = false;

	function filterThink(chunk: string): string {
		if (thinkDone) return chunk;
		thinkBuf += chunk;

		// Inside the think block — wait for closing tag
		if (inThink) {
			const endIdx = thinkBuf.indexOf("</think>");
			if (endIdx !== -1) {
				thinkDone = true;
				inThink = false;
				const out = thinkBuf.slice(endIdx + 8).replace(/^\n+/, "");
				thinkBuf = "";
				return out;
			}
			return "";
		}

		const OPEN = "<think>";

		// Buffer is a confirmed opening tag
		if (thinkBuf.startsWith(OPEN)) {
			inThink = true;
			thinkBuf = thinkBuf.slice(OPEN.length);
			return "";
		}

		// Buffer is still a valid prefix of "<think>" — keep buffering
		if (OPEN.startsWith(thinkBuf)) {
			return "";
		}

		// Definitely not a think block — flush everything
		thinkDone = true;
		const out = thinkBuf;
		thinkBuf = "";
		return out;
	}

	try {
		// Obsidian's requestUrl doesn't support streaming — we use fetch directly
		const response = await fetch(`${settings.mlxUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body,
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
					// partial or malformed SSE chunk, ignore
				}
			}
		}
		onDone();
	} catch (err) {
		onError(err instanceof Error ? err : new Error(String(err)));
	}
}

// ── Context extraction ───────────────────────────────────────────────────────

function extractContext(editor: Editor, settings: MlxSettings): { context: string; question: string } {
	const cursor = editor.getCursor();
	const fullText = editor.getValue();
	const lines = fullText.split("\n");

	// Current line is the question
	const questionLine = lines[cursor.line].trim();

	// Strip trigger prefix if present (e.g. "%%Q: what do you think?%%" or "Q: ...")
	const question = questionLine
		.replace(/^%%Q:\s*/i, "")
		.replace(/%%$/, "")
		.replace(/^Q:\s*/i, "")
		.trim();

	let context: string;

	if (settings.contextMode === "selection" && editor.somethingSelected()) {
		context = editor.getSelection();
	} else if (settings.contextMode === "above") {
		// Everything above the cursor line
		context = lines.slice(0, cursor.line).join("\n");
	} else {
		// Full document minus the question line itself
		context = [
			...lines.slice(0, cursor.line),
			...lines.slice(cursor.line + 1),
		].join("\n");
	}

	// Trim to max chars (from the end, keeping most recent context)
	if (context.length > settings.maxContextChars) {
		context = "...[truncated]\n" + context.slice(-settings.maxContextChars);
	}

	return { context, question: question || questionLine };
}

// ── Response formatting ──────────────────────────────────────────────────────

function buildResponsePrefix(style: MlxSettings["responseStyle"], model: string): string {
	const timestamp = new Date().toLocaleTimeString("de-AT", { hour: "2-digit", minute: "2-digit" });
	// Use just the short model name after the last "/" for display
	const shortModel = model.includes("/") ? model.split("/").pop()! : model;
	switch (style) {
		case "callout":
			return `\n> [!ai]+ ${shortModel} · ${timestamp}\n> `;
		case "hr":
			return `\n\n---\n**${shortModel} · ${timestamp}**\n\n`;
		case "inline":
		default:
			return `\n\n`;
	}
}

function formatChunkForStyle(chunk: string, style: MlxSettings["responseStyle"]): string {
	if (style === "callout") {
		// Each newline in a callout needs "> " prefix
		return chunk.replace(/\n/g, "\n> ");
	}
	return chunk;
}

function buildResponseSuffix(style: MlxSettings["responseStyle"]): string {
	return style === "callout" ? "\n" : "\n\n";
}

// ── Main Plugin ──────────────────────────────────────────────────────────────

export default class MlxBrainstormPlugin extends Plugin {
	settings: MlxSettings;
	private activeRequest: AbortController | null = null;

	async onload() {
		await this.loadSettings();

		// Command: ask question at cursor
		this.addCommand({
			id: "ask-at-cursor",
			name: "Ask MLX (use current line as question)",
			editorCallback: (editor: Editor, view: MarkdownView) => {
				this.runQuery(editor, view);
			},
			hotkeys: [{ modifiers: ["Mod", "Shift"], key: "Enter" }],
		});

		// Command: ask with custom prompt via modal
		this.addCommand({
			id: "ask-prompt",
			name: "Ask MLX (type a question)",
			editorCallback: (editor: Editor, view: MarkdownView) => {
				new QuestionModal(this.app, (question) => {
					this.runQueryWithQuestion(editor, view, question);
				}).open();
			},
			hotkeys: [{ modifiers: ["Mod", "Shift"], key: "o" }],
		});

		// Command: cancel ongoing request
		this.addCommand({
			id: "cancel-request",
			name: "Cancel ongoing MLX request",
			callback: () => {
				if (this.activeRequest) {
					this.activeRequest.abort();
					this.activeRequest = null;
					new Notice("MLX request cancelled.");
				}
			},
		});

		// Command: list available models
		this.addCommand({
			id: "list-models",
			name: "List available MLX models",
			callback: () => this.listModels(),
		});

		this.addSettingTab(new MlxSettingTab(this.app, this));
	}

	async runQuery(editor: Editor, view: MarkdownView) {
		const { context, question } = extractContext(editor, this.settings);
		await this.executeQuery(editor, question, context);
	}

	async runQueryWithQuestion(editor: Editor, view: MarkdownView, question: string) {
		const fullContext = editor.getValue();
		const context =
			fullContext.length > this.settings.maxContextChars
				? "...[truncated]\n" + fullContext.slice(-this.settings.maxContextChars)
				: fullContext;
		await this.executeQuery(editor, question, context);
	}

	private async executeQuery(editor: Editor, question: string, context: string) {
		if (!question.trim()) {
			new Notice("No question found. Place cursor on a question line or use Cmd+Shift+O.");
			return;
		}

		new Notice(`Asking ${this.settings.model}…`, 2000);

		const messages: MlxMessage[] = [
			{ role: "system", content: this.settings.systemPrompt },
			{
				role: "user",
				content: context
					? `Here is my note for context:\n\n${context}\n\n---\n\nQuestion: ${question}`
					: question,
			},
		];

		// Insert response prefix at end of document
		const docEnd = { line: editor.lastLine(), ch: editor.getLine(editor.lastLine()).length };
		const prefix = buildResponsePrefix(this.settings.responseStyle, this.settings.model);
		editor.replaceRange(prefix, docEnd);

		// Track insertion point
		let insertPos = {
			line: editor.lastLine(),
			ch: editor.getLine(editor.lastLine()).length,
		};

		this.activeRequest = new AbortController();

		await mlxChat(
			this.settings,
			messages,
			(chunk) => {
				const formatted = formatChunkForStyle(chunk, this.settings.responseStyle);
				const currentEnd = {
					line: editor.lastLine(),
					ch: editor.getLine(editor.lastLine()).length,
				};
				editor.replaceRange(formatted, currentEnd);
				// Scroll to follow the stream
				editor.scrollIntoView({ from: currentEnd, to: currentEnd }, true);
			},
			() => {
				const suffix = buildResponseSuffix(this.settings.responseStyle);
				const end = {
					line: editor.lastLine(),
					ch: editor.getLine(editor.lastLine()).length,
				};
				editor.replaceRange(suffix, end);
				this.activeRequest = null;
				new Notice("Done.", 1500);
			},
			(err) => {
				if (err.name === "AbortError") return;
				new Notice(`MLX error: ${err.message}`);
				console.error("MLX plugin error:", err);
				this.activeRequest = null;
			}
		);
	}

	async listModels() {
		try {
			const res = await fetch(`${this.settings.mlxUrl}/v1/models`);
			const json = await res.json();
			const models: string[] = json.data?.map((m: { id: string }) => m.id) ?? [];
			new ModelListModal(this.app, models, (selected) => {
				this.settings.model = selected;
				this.saveSettings();
				new Notice(`Model switched to ${selected}`);
			}).open();
		} catch (e) {
			new Notice("Could not reach MLX server. Is `mlx_lm.server` running?");
		}
	}

	async loadSettings() {
		const saved = await this.loadData();
		// Bump stale default (12000) to new default on upgrade
		if (saved?.maxContextChars === 12000) delete saved.maxContextChars;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}
}

// ── Modals ───────────────────────────────────────────────────────────────────

class QuestionModal extends Modal {
	private onSubmit: (question: string) => void;

	constructor(app: App, onSubmit: (question: string) => void) {
		super(app);
		this.onSubmit = onSubmit;
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.createEl("h3", { text: "Ask MLX" });

		const input = contentEl.createEl("input", {
			type: "text",
			placeholder: "Your question…",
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
}

class ModelListModal extends Modal {
	private models: string[];
	private onSelect: (model: string) => void;

	constructor(app: App, models: string[], onSelect: (model: string) => void) {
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
}

// ── Settings Tab ─────────────────────────────────────────────────────────────

class MlxSettingTab extends PluginSettingTab {
	plugin: MlxBrainstormPlugin;

	constructor(app: App, plugin: MlxBrainstormPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		containerEl.createEl("h2", { text: "MLX Brainstorm" });

		new Setting(containerEl)
			.setName("MLX server URL")
			.setDesc("Base URL of your local mlx_lm.server instance")
			.addText((t) =>
				t
					.setValue(this.plugin.settings.mlxUrl)
					.onChange(async (v) => {
						this.plugin.settings.mlxUrl = v;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Model")
			.setDesc("HuggingFace model ID passed to mlx_lm.server (e.g. mlx-community/Qwen3-4B-4bit)")
			.addText((t) =>
				t
					.setPlaceholder("mlx-community/Qwen3-4B-4bit")
					.setValue(this.plugin.settings.model)
					.onChange(async (v) => {
						this.plugin.settings.model = v;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Context mode")
			.setDesc("What to send as context with each question")
			.addDropdown((d) =>
				d
					.addOption("full", "Full document")
					.addOption("above", "Everything above cursor")
					.addOption("selection", "Selected text only")
					.setValue(this.plugin.settings.contextMode)
					.onChange(async (v) => {
						this.plugin.settings.contextMode = v as MlxSettings["contextMode"];
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Response style")
			.setDesc("How responses are inserted into the note")
			.addDropdown((d) =>
				d
					.addOption("callout", "Callout block (> [!ai]+)")
					.addOption("hr", "Horizontal rule separator")
					.addOption("inline", "Inline (no decoration)")
					.setValue(this.plugin.settings.responseStyle)
					.onChange(async (v) => {
						this.plugin.settings.responseStyle = v as MlxSettings["responseStyle"];
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Max context characters")
			.setDesc("Truncate context to this many chars (most recent kept)")
			.addText((t) =>
				t
					.setValue(String(this.plugin.settings.maxContextChars))
					.onChange(async (v) => {
						const n = parseInt(v);
						if (!isNaN(n)) {
							this.plugin.settings.maxContextChars = n;
							await this.plugin.saveSettings();
						}
					})
			);

		new Setting(containerEl)
			.setName("System prompt")
			.setDesc("Persona/instructions sent to the model")
			.addTextArea((t) =>
				t
					.setValue(this.plugin.settings.systemPrompt)
					.onChange(async (v) => {
						this.plugin.settings.systemPrompt = v;
						await this.plugin.saveSettings();
					})
			);
	}
}
