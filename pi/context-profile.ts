/**
 * Context profile — keeps the system prompt, skills and tools lean on local
 * models (lemonade, llama.cpp) and restores the full loadout on remote models.
 * Follows the active model across /models via model_select.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface ProfileConfig {
	localProviders: string[];
	modelOverrides: Record<string, "local" | "remote">;
	local: {
		tools: string[];
		skills: string[];
		instructions: string;
	};
}

export interface ProfileOptions {
	selectedTools: string[];
	contextFiles: Array<{ path: string; content: string }>;
	skills: Array<{ name: string; [key: string]: unknown }>;
	appendSystemPrompt: string;
	promptGuidelines: string[];
	sections: Record<string, string>;
	customPrompt?: string;
}

interface ModelRef {
	provider?: string;
	id?: string;
}

interface ProfileEnv {
	artifactDir?: string;
	libraryDir?: string;
}

const defaultLibraryDir = () =>
	path.join(process.env.HOME ?? os.homedir(), ".local/share/akm/library");

const FALLBACK_INSTRUCTIONS =
	"Réponds en français de façon concise. Ne pas écrire dans le répertoire de staging AKM (éphémère).";

const LOCAL_CUSTOM_PROMPT =
	"Tu es un assistant de code concis en français. Utilise read, bash, edit et write pour inspecter et modifier les fichiers.";

export function classifyModel(
	model: ModelRef | undefined,
	config: ProfileConfig,
): "local" | "remote" {
	if (!model?.provider || !model?.id) return "remote";
	const override = config.modelOverrides?.[`${model.provider}/${model.id}`];
	if (override === "local" || override === "remote") return override;
	return config.localProviders?.includes(model.provider) ? "local" : "remote";
}

export function resolveLocalInstructions(
	config: ProfileConfig,
	libraryDir = defaultLibraryDir(),
): string {
	try {
		const content = fs
			.readFileSync(path.join(libraryDir, config.local.instructions), "utf8")
			.trim();
		if (content.length > 0) return content;
	} catch {
		// Library not synced on this machine: fall back to the minimal prompt.
	}
	return FALLBACK_INSTRUCTIONS;
}

export function applyLocalProfile(
	opts: ProfileOptions,
	config: ProfileConfig,
	env: ProfileEnv = {},
): void {
	const libraryDir = env.libraryDir ?? defaultLibraryDir();
	const instructions = resolveLocalInstructions(config, libraryDir);
	const allowed = new Set(config.local.skills);
	const artifactDir = env.artifactDir ?? process.env._AKM_ARTIFACT_DIR;

	opts.selectedTools = [...config.local.tools];
	opts.contextFiles = [
		{ path: path.join(libraryDir, config.local.instructions), content: instructions },
	];
	opts.skills = opts.skills.filter((skill) => allowed.has(skill.name));
	opts.appendSystemPrompt = artifactDir
		? `Mémoire projet : ${artifactDir} (ETAT.md, decisions.md). Ne pas écrire dans le staging AKM (éphémère).`
		: "Ne pas écrire dans le staging AKM (éphémère).";
	opts.promptGuidelines = [];
	opts.sections = {};
	opts.customPrompt = LOCAL_CUSTOM_PROMPT;
}

export default function contextProfile(pi: ExtensionAPI): void {
	// pi.getSettings() is unavailable during extension loading; read it lazily
	// from the first lifecycle event, once the runtime is initialized.
	let cached: ProfileConfig | undefined;
	const getConfig = (): ProfileConfig | undefined => {
		if (!cached) {
			const settings = pi.getSettings() as unknown as { contextProfile?: ProfileConfig };
			cached = settings.contextProfile;
		}
		return cached;
	};

	let savedTools: string[] | undefined;

	const narrowTools = (config: ProfileConfig) => {
		const current = pi.getActiveTools();
		const alreadyNarrow =
			current.length <= config.local.tools.length &&
			current.every((name) => config.local.tools.includes(name));
		if (!alreadyNarrow) savedTools = current;
		const available = new Set(pi.getAllTools().map((tool) => tool.name));
		pi.setActiveTools(config.local.tools.filter((name) => available.has(name)));
	};

	const restoreTools = () => {
		if (!savedTools) return;
		const available = new Set(pi.getAllTools().map((tool) => tool.name));
		const restored = savedTools.filter((name) => available.has(name));
		if (restored.length > 0) pi.setActiveTools(restored);
		savedTools = undefined;
	};

	pi.on("session_start", (_event, ctx: ExtensionContext) => {
		const config = getConfig();
		if (config && classifyModel(ctx.model, config) === "local") narrowTools(config);
	});

	pi.on(
		"model_select",
		(event: { model: ModelRef; previousModel?: ModelRef }) => {
			const config = getConfig();
			if (!config) return;
			const wasLocal = classifyModel(event.previousModel, config) === "local";
			const nowLocal = classifyModel(event.model, config) === "local";
			if (!wasLocal && nowLocal) narrowTools(config);
			else if (wasLocal && !nowLocal) restoreTools();
		},
	);

	pi.on(
		"before_agent_start",
		(event: { systemPromptOptions: ProfileOptions }, ctx: ExtensionContext) => {
			const config = getConfig();
			if (!config || classifyModel(ctx.model, config) !== "local") return;
			applyLocalProfile(event.systemPromptOptions, config, {
				artifactDir: process.env._AKM_ARTIFACT_DIR,
			});
		},
	);
}
