import type {
	AgentEndEvent,
	AgentSettledEvent,
	AgentStartEvent,
	BeforeAgentStartEvent,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	SessionShutdownEvent,
	SessionStartEvent,
	ToolExecutionEndEvent,
	ToolExecutionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	createActivityDisplay,
	type ActivityDisplay,
} from "./activity/display.ts";
import { formatElapsedTime } from "./activity/timer.ts";
import {
	fallbackThinkingLabel,
	loadThinkingReader,
	type ThinkingReader,
} from "./activity/thinking-label.ts";
import {
	createQuietRenderPatcher,
	type QuietRenderPatcher,
} from "./render/index.ts";
import type { QuietScope } from "./render/assistant.ts";

const SHORTCUT = "f9";
/** Reasoning streams token by token; reading it on every token would parse the same text hundreds of times. */
const THINKING_DEBOUNCE_MS = 400;
const WHILE_THINKING_HINT = "What the model is reasoning about, while it has not called a tool yet.";
const FINAL_RESPONSE_INSTRUCTION =
	"Quiet activity hides text from assistant turns that call tools. After tool use finishes, provide a self-contained final response. Repeat any result or explanation the user needs from earlier tool-calling turns.";
const CONFIG_PATH = join(
	process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent"),
	"extension-data",
	"quiet-activity",
	"config.json",
);

type QuietMode = "enabled" | "disabled";
type QuietOption = "timer" | "live";

const OPTION_LABELS: Record<QuietOption, string> = {
	timer: "timer",
	live: "live view",
};

interface QuietState {
	mode: { current: QuietMode };
	/** "all" hides thinking and narration too; "tools" hides only tool rows. */
	scope: { current: QuietScope };
	timer: { enabled: boolean };
	live: { enabled: boolean };
	activity: ActivityDisplay;
	renderer: QuietRenderPatcher;
	startedAt?: number;
	runFailed: boolean;
}

interface Settings {
	mode: QuietMode;
	timerEnabled: boolean;
	liveEnabled: boolean;
	scope: QuietScope;
}

/** PI_QUIET_ACTIVITY_SCOPE=tools, or "scope": "tools" in the config file. */
function readScope(value: unknown): QuietScope | undefined {
	const candidate = typeof value === "string" ? value.trim().toLowerCase() : "";
	return candidate === "tools" || candidate === "all" ? candidate : undefined;
}

function loadSettings(): Settings {
	try {
		const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as {
			enabled?: unknown;
			timerEnabled?: unknown;
			liveEnabled?: unknown;
			scope?: unknown;
		};
		return {
			mode: config.enabled === false ? "disabled" : "enabled",
			timerEnabled: config.timerEnabled !== false,
			liveEnabled: config.liveEnabled === true,
			scope: readScope(process.env.PI_QUIET_ACTIVITY_SCOPE) ?? readScope(config.scope) ?? "all",
		};
	} catch {
		return {
			mode: "enabled",
			timerEnabled: true,
			liveEnabled: false,
			scope: readScope(process.env.PI_QUIET_ACTIVITY_SCOPE) ?? "all",
		};
	}
}

function saveSettings(state: QuietState): boolean {
	try {
		mkdirSync(dirname(CONFIG_PATH), { recursive: true });
		const settings = {
			enabled: state.mode.current === "enabled",
			timerEnabled: state.timer.enabled,
			liveEnabled: state.live.enabled,
			scope: state.scope.current,
		};
		writeFileSync(
			CONFIG_PATH,
			`${JSON.stringify(settings, null, 2)}\n`,
			"utf8",
		);
		return true;
	} catch {
		return false;
	}
}

function createState(): QuietState {
	const settings = loadSettings();
	const mode = { current: settings.mode };
	const timer = { enabled: settings.timerEnabled };
	const live = { enabled: settings.liveEnabled };
	const isEnabled = () => mode.current === "enabled";
	const scope = { current: settings.scope };
	return {
		mode,
		scope,
		timer,
		live,
		activity: createActivityDisplay(isEnabled, () => timer.enabled),
		renderer: createQuietRenderPatcher(
			isEnabled,
			() => live.enabled,
			() => scope.current,
		),
		runFailed: false,
	};
}

function applySettings(state: QuietState, ctx: ExtensionContext): void {
	state.renderer.refresh();
	state.activity.refresh(ctx);

	if (!saveSettings(state)) {
		ctx.ui.notify(`Could not save ${CONFIG_PATH}`, "warning");
	}
}

function changeMode(
	state: QuietState,
	mode: QuietMode,
	ctx: ExtensionContext,
): void {
	state.mode.current = mode;
	applySettings(state, ctx);
}

function toggle(state: QuietState, ctx: ExtensionContext): void {
	changeMode(
		state,
		state.mode.current === "enabled" ? "disabled" : "enabled",
		ctx,
	);
}

function handleCommand(
	state: QuietState,
	args: string,
	ctx: ExtensionContext,
): void {
	const command = args.trim().toLowerCase();
	const [name, ...rest] = command.split(/\s+/);
	if (name === "timer" || name === "live") {
		handleOptionCommand(state, name, rest.join(" "), ctx);
		return;
	}
	switch (command || "toggle") {
		case "status":
			ctx.ui.notify(
				`Quiet activity is ${state.mode.current}. Timer is ${onOff(state.timer)}. Live view is ${onOff(state.live)}. Toggle: ${SHORTCUT}`,
			);
			return;
		case "on":
			changeMode(state, "enabled", ctx);
			return;
		case "off":
			changeMode(state, "disabled", ctx);
			return;
		case "toggle":
			toggle(state, ctx);
			return;
		default:
			ctx.ui.notify(
				"Usage: /quiet-activity [on|off|toggle|status], or /quiet-activity [timer|live] [on|off|toggle|status]",
				"warning",
			);
	}
}

function onOff(option: { enabled: boolean }): string {
	return option.enabled ? "on" : "off";
}

function handleOptionCommand(
	state: QuietState,
	name: QuietOption,
	args: string,
	ctx: ExtensionContext,
): void {
	const option = state[name];
	switch (args || "toggle") {
		case "status":
			ctx.ui.notify(
				`Quiet activity ${OPTION_LABELS[name]} is ${onOff(option)}.`,
			);
			return;
		case "on":
			option.enabled = true;
			break;
		case "off":
			option.enabled = false;
			break;
		case "toggle":
			option.enabled = !option.enabled;
			break;
		default:
			ctx.ui.notify(
				`Usage: /quiet-activity ${name} [on|off|toggle|status]`,
				"warning",
			);
			return;
	}
	applySettings(state, ctx);
}

function register(pi: ExtensionAPI, state: QuietState): void {
	pi.registerShortcut(SHORTCUT, {
		description: "Toggle quiet activity / normal agent output",
		handler: (ctx: ExtensionContext) => toggle(state, ctx),
	});
	pi.registerCommand("quiet-activity", {
		description:
			"Control quiet display, its timer, or live view: on, off, toggle, or status",
		handler: (args: string, ctx: ExtensionCommandContext): Promise<void> => {
			handleCommand(state, args, ctx);
			return Promise.resolve();
		},
	});
	// pi-thinking-steps parses the reasoning when it is installed, so this line
	// agrees with the thinking panel that extension draws.
	let readThinking: ThinkingReader = fallbackThinkingLabel;
	void loadThinkingReader()
		.then((reader) => {
			readThinking = reader;
		})
		.catch(() => {});
	/** The tail of the reasoning already shown, so an unchanged burst is not re-rendered. */
	let shownThinking = "";
	let pendingThinking: ReturnType<typeof setTimeout> | undefined;

	function scheduleThinkingLabel(ctx: ExtensionContext, text: string): void {
		if (pendingThinking !== undefined) clearTimeout(pendingThinking);
		pendingThinking = setTimeout(() => {
			pendingThinking = undefined;
			const key = text.slice(-400);
			if (key === shownThinking) return;
			shownThinking = key;
			state.activity.thinking(ctx, readThinking(text));
		}, THINKING_DEBOUNCE_MS);
		pendingThinking.unref?.();
	}

	pi.on("session_start", (_event: SessionStartEvent, ctx: ExtensionContext) => {
		if (ctx.mode === "tui") state.renderer.install();
		state.activity.reset(ctx);
	});
	pi.on(
		"before_agent_start",
		(event: BeforeAgentStartEvent, ctx: ExtensionContext) => {
			const enabled = ctx.mode === "tui" && state.mode.current === "enabled";
			// Structured sections preserve Pi's transcript-backed prompt updates and
			// cached prefixes instead of forcing a replacement of the whole prompt.
			const sections = event.systemPromptOptions?.sections;
			if (sections) {
				if (enabled) {
					sections.quiet_activity = FINAL_RESPONSE_INSTRUCTION;
				} else {
					delete sections.quiet_activity;
				}
				return;
			}
			// Compatibility with Pi versions predating structured prompt options.
			if (enabled) {
				return {
					systemPrompt: `${event.systemPrompt}\n\n${FINAL_RESPONSE_INSTRUCTION}`,
				};
			}
		},
	);
	pi.on("agent_start", (_event: AgentStartEvent, ctx: ExtensionContext) => {
		// Retries and boundary-requested continuations belong to the same run.
		state.startedAt ??= Date.now();
		state.renderer.startRun(state.startedAt);
		state.activity.reset(ctx, state.startedAt);
	});
	pi.on("agent_end", (event: AgentEndEvent) => {
		// Each retry attempt ends with agent_end; the last one before settling counts.
		const last = event.messages.at(-1);
		state.runFailed = last?.role === "assistant" && last.stopReason === "error";
	});
	pi.on(
		"tool_execution_start",
		(event: ToolExecutionStartEvent, ctx: ExtensionContext) => {
			shownThinking = "";
			state.activity.start(event, ctx);
		},
	);
	pi.on(
		"tool_execution_end",
		(event: ToolExecutionEndEvent, ctx: ExtensionContext) =>
			state.activity.end(event, ctx),
	);
	pi.on("message_update", (event: unknown, ctx: ExtensionContext) => {
		if (!thinkingLabelsEnabled()) return;
		if (ctx.mode !== "tui" || state.mode.current !== "enabled") return;
		const text = thinkingTextOf((event as { message?: unknown }).message);
		if (!text) return;
		scheduleThinkingLabel(ctx, text);
	});
	pi.on("agent_settled", (event: AgentSettledEvent, ctx: ExtensionContext) => {
		state.activity.clear(ctx);
		shownThinking = "";
		const startedAt = state.startedAt;
		state.startedAt = undefined;
		// Pi 1.1+ distinguishes cancellation from successful settlement. An
		// aborted run may have no new final component; never annotate an old answer.
		// Cancelled and failed runs also stay expanded in live view until the next
		// run completes.
		if (ctx.mode !== "tui" || event.aborted) return;
		if (!state.runFailed) state.renderer.foldRun();
		if (startedAt !== undefined) {
			const elapsed = formatElapsedTime(Date.now() - startedAt);
			state.renderer.finish(ctx.ui.theme.fg("dim", `Worked for ${elapsed}`));
		}
		// Pi does not repaint after agent_settled; this requests a render while idle.
		ctx.ui.setWorkingVisible(true);
	});
	pi.on(
		"session_shutdown",
		(_event: SessionShutdownEvent, ctx: ExtensionContext) => {
			state.activity.restore(ctx);
			state.renderer.uninstall();
			state.startedAt = undefined;
			state.runFailed = false;
		},
	);
}

export default function quietActivityExtension(pi: ExtensionAPI): void {
	register(pi, createState());
}

/**
 * The reasoning blocks of a streaming assistant message, or an empty string.
 * Providers differ on the field name, so both spellings are read.
 */
export function thinkingTextOf(message: unknown): string {
	const content = (message as { content?: unknown } | undefined)?.content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const { type, thinking, text } = block as {
			type?: string;
			thinking?: string;
			text?: string;
		};
		if (type !== "thinking") continue;
		const value = thinking ?? text;
		if (value) parts.push(value);
	}
	return parts.join("\n\n");
}

/** PI_QUIET_ACTIVITY_THINKING=0 keeps the line free of reasoning. */
export function thinkingLabelsEnabled(): boolean {
	const value = (process.env.PI_QUIET_ACTIVITY_THINKING ?? "").trim().toLowerCase();
	return !(value === "0" || value === "false" || value === "off" || value === "no");
}
