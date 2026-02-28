import {
	App,
	Editor,
	MarkdownView,
	Modal,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	requestUrl,
} from "obsidian";

// ── Settings ────────────────────────────────────────────────────────────────

interface OllamaSettings {
	ollamaUrl: string;
	model: string;
	contextMode: "full" | "selection" | "above";
	systemPrompt: string;
	responseStyle: "callout" | "inline" | "hr";
	maxContextChars: number;
}

const DEFAULT_SETTINGS: OllamaSettings = {
	ollamaUrl: "http://localhost:11434",
	model: "qwen3",
	contextMode: "full",
	systemPrompt:
		"You are a thoughtful brainstorming partner. The user shares notes and asks questions inline. Be concise, intellectually honest, and generative. Match the register of the note.",
	responseStyle: "callout",
	maxContextChars: 12000,
};

// ── Ollama API ───────────────────────────────────────────────────────────────

interface OllamaMessage {
	role: "system" | "user" | "assistant";
	content: string;
}

async function ollamaChat(
	settings: OllamaSettings,
	messages: OllamaMessage[],
	onChunk: (token: string) => void,
	onDone: () => void,
	onError: (err: Error) => void
): Promise<void> {
	const body = JSON.stringify({
		model: settings.model,
		messages,
		stream: true,
	});

	try {
		// Obsidian's requestUrl doesn't support streaming — we use fetch directly
		const response = await fetch(`${settings.ollamaUrl}/api/chat`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body,
		});

		if (!response.ok || !response.body) {
			throw new Error(`Ollama responded ${response.status}: ${await response.text()}`);
		}

		const reader = response.body.getReader();
		const decoder = new TextDecoder();

		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			const lines = decoder.decode(value).split("\n").filter(Boolean);
			for (const line of lines) {
				try {
					const json = JSON.parse(line);
					if (json.message?.content) onChunk(json.message.content);
					if (json.done) {
						onDone();
						return;
					}
				} catch {
					// partial JSON chunk, ignore
				}
			}
		}
		onDone();
	} catch (err) {
		onError(err instanceof Error ? err : new Error(String(err)));
	}
}

// ── Context extraction ───────────────────────────────────────────────────────

function extractContext(editor: Editor, settings: OllamaSettings): { context: string; question: string } {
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

function buildResponsePrefix(style: OllamaSettings["responseStyle"], model: string): string {
	const timestamp = new Date().toLocaleTimeString("de-AT", { hour: "2-digit", minute: "2-digit" });
	switch (style) {
		case "callout":
			return `\n> [!ai]+ ${model} · ${timestamp}\n> `;
		case "hr":
			return `\n\n---\n**${model} · ${timestamp}**\n\n`;
		case "inline":
		default:
			return `\n\n`;
	}
}

function formatChunkForStyle(chunk: string, style: OllamaSettings["responseStyle"]): string {
	if (style === "callout") {
		// Each newline in a callout needs "> " prefix
		return chunk.replace(/\n/g, "\n> ");
	}
	return chunk;
}

function buildResponseSuffix(style: OllamaSettings["responseStyle"]): string {
	return style === "callout" ? "\n" : "\n\n";
}

// ── Main Plugin ──────────────────────────────────────────────────────────────

export default class OllamaBrainstormPlugin extends Plugin {
	settings: OllamaSettings;
	private activeRequest: AbortController | null = null;

	async onload() {
		await this.loadSettings();

		// Command: ask question at cursor
		this.addCommand({
			id: "ask-at-cursor",
			name: "Ask Ollama (use current line as question)",
			editorCallback: (editor: Editor, view: MarkdownView) => {
				this.runQuery(editor, view);
			},
			hotkeys: [{ modifiers: ["Mod", "Shift"], key: "Enter" }],
		});

		// Command: ask with custom prompt via modal
		this.addCommand({
			id: "ask-prompt",
			name: "Ask Ollama (type a question)",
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
			name: "Cancel ongoing Ollama request",
			callback: () => {
				if (this.activeRequest) {
					this.activeRequest.abort();
					this.activeRequest = null;
					new Notice("Ollama request cancelled.");
				}
			},
		});

		// Command: list available models
		this.addCommand({
			id: "list-models",
			name: "List available Ollama models",
			callback: () => this.listModels(),
		});

		this.addSettingTab(new OllamaSettingTab(this.app, this));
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

		const messages: OllamaMessage[] = [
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

		await ollamaChat(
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
				new Notice(`Ollama error: ${err.message}`);
				console.error("Ollama plugin error:", err);
				this.activeRequest = null;
			}
		);
	}

	async listModels() {
		try {
			const res = await requestUrl({ url: `${this.settings.ollamaUrl}/api/tags` });
			const models: string[] = res.json.models?.map((m: { name: string }) => m.name) ?? [];
			new ModelListModal(this.app, models, (selected) => {
				this.settings.model = selected;
				this.saveSettings();
				new Notice(`Model switched to ${selected}`);
			}).open();
		} catch (e) {
			new Notice("Could not reach Ollama. Is it running?");
		}
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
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
		contentEl.createEl("h3", { text: "Ask Ollama" });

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
		contentEl.createEl("h3", { text: "Available Ollama Models" });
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

class OllamaSettingTab extends PluginSettingTab {
	plugin: OllamaBrainstormPlugin;

	constructor(app: App, plugin: OllamaBrainstormPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		containerEl.createEl("h2", { text: "Ollama Brainstorm" });

		new Setting(containerEl)
			.setName("Ollama URL")
			.setDesc("Base URL of your local Ollama instance")
			.addText((t) =>
				t
					.setValue(this.plugin.settings.ollamaUrl)
					.onChange(async (v) => {
						this.plugin.settings.ollamaUrl = v;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Model")
			.setDesc("Model name as shown in `ollama list`")
			.addText((t) =>
				t
					.setPlaceholder("qwen3")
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
						this.plugin.settings.contextMode = v as OllamaSettings["contextMode"];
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
						this.plugin.settings.responseStyle = v as OllamaSettings["responseStyle"];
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
