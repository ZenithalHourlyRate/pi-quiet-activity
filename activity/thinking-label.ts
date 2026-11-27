import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The words for the activity line while the model is reasoning.
 *
 * Quiet mode hides thinking blocks, so this single line is the only place the
 * reasoning can reach the screen. When `pi-thinking-steps` is installed its own
 * parsers name the step, so the line agrees with the thinking panel that
 * extension draws, down to the role icon. Without it, the first sentence of the
 * reasoning is used.
 */

/** A label is one line of a narrow terminal: longer text is cut. */
const MAX_LENGTH = 68;

export type ThinkingReader = (text: string) => string;

/** The package's parse module, which is a library of pure functions. */
function thinkingStepsModuleCandidates(): string[] {
	const agentDir =
		process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
	return [
		// Installed as a Pi package: the same files the extension itself loads.
		join(agentDir, "npm", "node_modules", "pi-thinking-steps", "parse.ts"),
		// A checkout placed on the module path.
		"pi-thinking-steps/parse.ts",
	];
}

interface ThinkingStepsParseModule {
	summarizeThinkingText?: (text: string, fallback?: string) => string;
	inferThinkingRole?: (text: string) => string;
	iconForThinkingRole?: (role: string) => string;
}

/**
 * A reader backed by pi-thinking-steps, or the built-in one when that package
 * is absent. Never throws: an unreadable reasoning source must not break a run.
 */
export async function loadThinkingReader(): Promise<ThinkingReader> {
	for (const candidate of thinkingStepsModuleCandidates()) {
		try {
			const module = (await import(candidate)) as ThinkingStepsParseModule;
			if (typeof module.summarizeThinkingText !== "function") continue;
			const summarize = module.summarizeThinkingText;
			const inferRole = module.inferThinkingRole;
			const iconForRole = module.iconForThinkingRole;
			return (text: string) => {
				const summary = oneLine(summarize(text) ?? "");
				if (!summary) return fallbackThinkingLabel(text);
				const role = inferRole?.(text);
				const icon = role === undefined ? undefined : iconForRole?.(role);
				return clip(icon ? `${icon} ${summary}` : summary);
			};
		} catch {
			// Not installed, or not importable from here: try the next candidate.
		}
	}
	return fallbackThinkingLabel;
}

/** The first sentence of the reasoning, which is enough to see what it is about. */
export function fallbackThinkingLabel(text: string): string {
	const flat = oneLine(text);
	if (!flat) return "Thinking";
	const sentence = flat.split(/(?<=[.!?。！？])\s+/)[0] ?? flat;
	return clip(sentence);
}

/** Strip the decoration that survives a terminal, and keep one line. */
function oneLine(text: string): string {
	return text
		.replace(/\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001B\\))/g, "")
		.replace(/^\s{0,3}(?:#{1,6}|[-*+])\s+/gm, "")
		.replace(/[*_`~]+/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function clip(text: string): string {
	if (text.length <= MAX_LENGTH) return text;
	return `${text.slice(0, MAX_LENGTH - 1).trimEnd()}…`;
}
