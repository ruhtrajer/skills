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

const DEFAULT_LOCAL_PROVIDERS = ["lemonade", "llama.cpp"];

function normalizeConfig(raw: unknown): ProfileConfig | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const partial = raw as Partial<ProfileConfig>;
	return {
		localProviders: Array.isArray(partial.localProviders)
			? partial.localProviders
			: DEFAULT_LOCAL_PROVIDERS,
		modelOverrides:
			partial.modelOverrides && typeof partial.modelOverrides === "object"
				? partial.modelOverrides
				: {},
		local: {
			tools: Array.isArray(partial.local?.tools)
				? partial.local.tools
				: ["read", "bash", "edit", "write"],
			skills: Array.isArray(partial.local?.skills)
				? partial.local.skills
				: ["coding-standards"],
			instructions:
				typeof partial.local?.instructions === "string"
					? partial.local.instructions
					: "instructions/local.md",
		},
	};
}

export default function contextProfile(pi: ExtensionAPI): void {
	// pi.getSettings() is unavailable during extension loading; read it lazily
	// from the first lifecycle event, once the runtime is initialized.
	let cached: ProfileConfig | undefined;
	const getConfig = (): ProfileConfig | undefined => {
		if (!cached) {
			const settings = pi.getSettings() as unknown as { contextProfile?: unknown };
			cached = normalizeConfig(settings.contextProfile);
		}
		return cached;
	};

	// Track whether this extension narrowed the loadout, independently of what
	// the default active tools happen to be (Pi's defaults are already basic).
	let localApplied = false;
	let savedTools: string[] | undefined;

	const syncTools = (config: ProfileConfig, isLocal: boolean) => {
		const available = new Set(pi.getAllTools().map((tool) => tool.name));
		if (isLocal) {
			if (!localApplied) {
				savedTools = pi.getActiveTools();
				localApplied = true;
			}
			const desired = config.local.tools.filter((name) => available.has(name));
			if (
				pi.getActiveTools().length !== desired.length ||
				pi.getActiveTools().some((name, index) => name !== desired[index])
			) {
				pi.setActiveTools(desired);
			}
		} else if (localApplied) {
			if (savedTools) {
				const restored = savedTools.filter((name) => available.has(name));
				if (restored.length > 0) pi.setActiveTools(restored);
			}
			localApplied = false;
			savedTools = undefined;
		}
	};

	// Do not narrow at session_start: Pi's default active tools are already the
	// basic four, and other extensions activate their tools afterwards. Waiting
	// for the first before_agent_start captures the real full loadout to restore.
	pi.on("session_start", () => {
		localApplied = false;
		savedTools = undefined;
	});

	pi.on(
		"model_select",
		(event: { model: ModelRef; previousModel?: ModelRef }) => {
			const config = getConfig();
			if (config) syncTools(config, classifyModel(event.model, config) === "local");
		},
	);

	pi.on(
		"before_agent_start",
		(event: { systemPromptOptions: ProfileOptions }, ctx: ExtensionContext) => {
			const config = getConfig();
			if (!config) return;
			const isLocal = classifyModel(ctx.model, config) === "local";
			// Other extensions loaded later may re-activate tools before a run.
			syncTools(config, isLocal);
			if (!isLocal) return;
			applyLocalProfile(event.systemPromptOptions, config, {
				artifactDir: process.env._AKM_ARTIFACT_DIR,
			});
		},
	);
}
