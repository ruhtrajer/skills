import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const agentDir = process.env.PI_INSTALL_DIR ?? path.join(os.homedir(), ".pi/agent");
const version = fs.readFileSync(path.join(agentDir, "install/current-version"), "utf8").trim();
const jitiPath = path.join(agentDir, "install/releases", version, "node_modules/jiti/lib/jiti.mjs");
const { createJiti } = await import(pathToFileURL(jitiPath).href);
const jiti = createJiti(import.meta.url);
const {
	classifyModel,
	applyLocalProfile,
	resolveLocalInstructions,
	default: contextProfile,
} = await jiti.import("./context-profile.ts");

const config = {
	localProviders: ["lemonade", "llama.cpp"],
	modelOverrides: {},
	local: {
		tools: ["read", "bash", "edit", "write"],
		skills: ["coding-standards"],
		instructions: "instructions/local.md",
	},
};

const lemonade = { provider: "lemonade", id: "Qwen4-35B-A3B-GGUF-UD-Q4_K_XL" };
const copilot = { provider: "github-copilot", id: "gemini-4-carbon" };

function makeOpts() {
	return {
		selectedTools: ["read", "bash", "edit", "write", "web_search", "subagent"],
		contextFiles: [{ path: "/home/u/.pi/agent/AGENTS.md", content: "# Instructions globales détaillées" }],
		skills: [{ name: "coding-standards" }, { name: "saisine-atih-t7" }, { name: "brainstorming" }],
		appendSystemPrompt: "## AKM artifacts directory\n" + "x".repeat(600),
		promptGuidelines: ["guideline"],
		sections: { preamble: "long preamble", docs: "<docs>...</docs>" },
		customPrompt: undefined,
	};
}

function withLocalInstructions(fn) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "context-profile-"));
	try {
		fs.mkdirSync(path.join(dir, "instructions"), { recursive: true });
		fs.writeFileSync(path.join(dir, "instructions", "local.md"), "# Local test instructions");
		fn(dir);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

function createHarness(settings = { contextProfile: config }) {
	const handlers = {};
	const allTools = ["read", "bash", "edit", "write", "web_search", "subagent"];
	const activeTools = [...allTools];
	let model = lemonade;

	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return pi;
		},
		getSettings: () => settings,
		getActiveTools: () => [...activeTools],
		getAllTools: () => allTools.map((name) => ({ name })),
		setActiveTools: (names) => {
			activeTools.splice(0, activeTools.length, ...names);
		},
	};

	contextProfile(pi);
	return {
		handlers,
		activeTools,
		setModel: (m) => { model = m; },
		ctx: () => ({ model, cwd: "/tmp/project" }),
	};
}

test("contextProfile ne lit les réglages qu'après le chargement de l'extension", () => {
	let loaded = false;
	const handlers = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return pi;
		},
		getSettings: () => {
			if (!loaded) throw new Error("Extension runtime not initialized");
			return { contextProfile: config };
		},
		getActiveTools: () => [...config.local.tools],
		getAllTools: () => config.local.tools.map((name) => ({ name })),
		setActiveTools: () => {},
	};

	contextProfile(pi);
	loaded = true;
	const opts = makeOpts();
	for (const handler of handlers.before_agent_start) {
		handler({ systemPromptOptions: opts }, { model: lemonade, cwd: "/tmp/project" });
	}
	assert.equal(opts.skills.length, 1);
});

test("la réduction est différée au premier tour pour capturer les outils activés par les autres extensions", () => {
	const allTools = ["read", "bash", "edit", "write", "web_search", "subagent"];
	const piDefaults = ["read", "bash", "edit", "write"];
	const handlers = {};
	const activeTools = [...piDefaults];
	let model = lemonade;
	const pi = {
		on: (name, handler) => { (handlers[name] ??= []).push(handler); return pi; },
		getSettings: () => ({ contextProfile: config }),
		getActiveTools: () => [...activeTools],
		getAllTools: () => allTools.map((name) => ({ name })),
		setActiveTools: (names) => { activeTools.splice(0, activeTools.length, ...names); },
	};
	contextProfile(pi);
	const ctx = () => ({ model, cwd: "/tmp/project" });

	for (const h of handlers.session_start) h({}, ctx());
	assert.deepEqual(activeTools, piDefaults);
	// Les autres extensions activent leurs outils après notre session_start.
	activeTools.splice(0, activeTools.length, ...allTools);
	for (const h of handlers.before_agent_start) h({ systemPromptOptions: makeOpts() }, ctx());
	assert.deepEqual(activeTools, config.local.tools);

	model = copilot;
	for (const h of handlers.model_select) h({ model: copilot, previousModel: lemonade }, ctx());
	assert.deepEqual(activeTools, allTools);
});

test("bascule local→distant restaure une liste d'outils plus petite que la liste locale", () => {
	const allTools = ["read", "bash", "edit", "write", "web_search"];
	const initialActive = ["read", "bash"];
	const handlers = {};
	const activeTools = [...initialActive];
	let model = lemonade;
	const pi = {
		on: (name, handler) => { (handlers[name] ??= []).push(handler); return pi; },
		getSettings: () => ({ contextProfile: config }),
		getActiveTools: () => [...activeTools],
		getAllTools: () => allTools.map((name) => ({ name })),
		setActiveTools: (names) => { activeTools.splice(0, activeTools.length, ...names); },
	};
	contextProfile(pi);
	const ctx = () => ({ model, cwd: "/tmp/project" });

	for (const h of handlers.session_start) h({}, ctx());
	for (const h of handlers.before_agent_start) h({ systemPromptOptions: makeOpts() }, ctx());
	assert.deepEqual(activeTools, config.local.tools);
	model = copilot;
	for (const h of handlers.model_select) h({ model: copilot, previousModel: lemonade }, ctx());
	assert.deepEqual(activeTools, initialActive);
});

test("before_agent_start réapplique les outils locaux si une autre extension les a réactivés", () => {
	const h = createHarness();
	for (const handler of h.handlers.session_start) handler({}, h.ctx());
	for (const handler of h.handlers.before_agent_start) handler({ systemPromptOptions: makeOpts() }, h.ctx());
	assert.deepEqual(h.activeTools, config.local.tools);

	h.activeTools.push("web_search", "subagent");
	const opts = makeOpts();
	for (const handler of h.handlers.before_agent_start) {
		handler({ systemPromptOptions: opts }, h.ctx());
	}
	assert.deepEqual(h.activeTools, config.local.tools);
	assert.deepEqual(opts.selectedTools, config.local.tools);
});

test("un bloc contextProfile partiel ne casse pas le profil local", () => {
	const handlers = {};
	const activeTools = ["read", "bash", "edit", "write", "web_search"];
	const pi = {
		on: (name, handler) => { (handlers[name] ??= []).push(handler); return pi; },
		getSettings: () => ({ contextProfile: { modelOverrides: {} } }),
		getActiveTools: () => [...activeTools],
		getAllTools: () => activeTools.map((name) => ({ name })),
		setActiveTools: (names) => { activeTools.splice(0, activeTools.length, ...names); },
	};
	contextProfile(pi);
	const ctx = { model: lemonade, cwd: "/tmp/project" };
	for (const handler of handlers.before_agent_start) {
		handler({ systemPromptOptions: makeOpts() }, ctx);
	}
	assert.deepEqual(activeTools, config.local.tools);
});

test("classifyModel classe les providers locaux et distants", () => {
	assert.equal(classifyModel(lemonade, config), "local");
	assert.equal(classifyModel({ provider: "llama.cpp", id: "local-model" }, config), "local");
	assert.equal(classifyModel(copilot, config), "remote");
	assert.equal(classifyModel(undefined, config), "remote");
});

test("classifyModel applique les surcharges par modèle exact", () => {
	const overrides = {
		...config,
		modelOverrides: {
			"lemonade/Qwen4-35B-A3B-GGUF-UD-Q4_K_XL": "remote",
			"github-copilot/gemini-4-carbon": "local",
		},
	};
	assert.equal(classifyModel(lemonade, overrides), "remote");
	assert.equal(classifyModel(copilot, overrides), "local");
	assert.equal(classifyModel({ provider: "llama.cpp", id: "other" }, overrides), "local");
});

test("applyLocalProfile réduit outils, context files, skills et prompt", () => {
	withLocalInstructions((libraryDir) => {
		const opts = makeOpts();
		applyLocalProfile(opts, config, {
			artifactDir: "/home/u/.akm/artifacts/project",
			libraryDir,
		});
		assert.deepEqual(opts.selectedTools, ["read", "bash", "edit", "write"]);
		assert.deepEqual(opts.contextFiles, [
			{ path: path.join(libraryDir, "instructions/local.md"), content: "# Local test instructions" },
		]);
		assert.deepEqual(opts.skills.map((s) => s.name), ["coding-standards"]);
		assert.ok(opts.appendSystemPrompt.includes("/home/u/.akm/artifacts/project"));
		assert.ok(opts.appendSystemPrompt.length <= 250);
		assert.deepEqual(opts.promptGuidelines, []);
		assert.deepEqual(opts.sections, {});
		assert.ok(opts.customPrompt?.includes("français"));
	});
});

test("applyLocalProfile fonctionne sans _AKM_ARTIFACT_DIR", () => {
	withLocalInstructions((libraryDir) => {
		const opts = makeOpts();
		applyLocalProfile(opts, config, { libraryDir });
		assert.ok(opts.appendSystemPrompt.length > 0);
		assert.ok(opts.appendSystemPrompt.length <= 250);
		assert.ok(!opts.appendSystemPrompt.includes("/home/u/.akm/artifacts/project"));
	});
});

test("resolveLocalInstructions revient à un repli si local.md est absent", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "context-profile-empty-"));
	try {
		const text = resolveLocalInstructions(config, dir);
		assert.ok(text.length > 0 && text.length < 300);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("instructions locales sont au moins trois fois plus courtes que global.md", () => {
	const libraryDir = path.join(os.homedir(), ".local/share/akm/library");
	const local = fs.readFileSync(path.join(libraryDir, config.local.instructions), "utf8");
	const globalText = fs.readFileSync(path.join(libraryDir, "instructions/global.md"), "utf8");
	assert.ok(local.length * 3 < globalText.length);
});

test("contextProfile réduit en local et restaure sur bascule vers un modèle distant", () => {
	const h = createHarness();
	assert.ok(h.handlers.session_start && h.handlers.model_select && h.handlers.before_agent_start);

	for (const handler of h.handlers.session_start) handler({}, h.ctx());

	const localOpts = makeOpts();
	for (const handler of h.handlers.before_agent_start) {
		handler({ systemPromptOptions: localOpts }, h.ctx());
	}
	assert.deepEqual(h.activeTools, config.local.tools);
	assert.deepEqual(localOpts.selectedTools, config.local.tools);
	assert.equal(localOpts.skills.length, 1);

	h.setModel(copilot);
	const event = { model: copilot, previousModel: lemonade };
	for (const handler of h.handlers.model_select) handler(event, h.ctx());
	assert.deepEqual(h.activeTools, ["read", "bash", "edit", "write", "web_search", "subagent"]);

	const remoteOpts = makeOpts();
	const before = JSON.stringify(remoteOpts);
	for (const handler of h.handlers.before_agent_start) {
		handler({ systemPromptOptions: remoteOpts }, h.ctx());
	}
	assert.equal(JSON.stringify(remoteOpts), before);
});
