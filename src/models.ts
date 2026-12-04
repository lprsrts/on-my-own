// The models omo can use: pi-ai's built-in providers plus the person's models.json, signed in to through auth.json
// or keys in the environment.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type Api,
	type AuthCheck,
	type AuthInteraction,
	type AuthOperationOptions,
	type AuthType,
	type CredentialInfo,
	type CredentialStore,
	createModels,
	createProvider,
	defaultProviderAuthContext,
	type LoginOptions,
	type Model,
	type ModelThinkingLevel,
	type MutableModels,
	type Provider,
	type ProviderStreams,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { mistralConversationsApi } from "@earendil-works/pi-ai/api/mistral-conversations.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { MODEL_THINKING_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { FileCredentialStore } from "./credentials.ts";
import { IDENTITY } from "./identity.ts";
import { type KeychainContext, macKeychain, searchServices } from "./search.ts";

export type ThinkingLevel = ModelThinkingLevel;
export type ChatModel = Model<Api>;

export interface RuntimeOptions {
	/** omo's settings folder: auth.json and models.json are there. */
	dir: string;
	/** Providers to offer, before models.json's. Default: every built-in provider, and the search services that take a key. */
	providers?: readonly Provider[];
	/** Where keys from outside auth.json come from. Default: the process environment, and for search keys the macOS keychain. */
	authContext?: KeychainContext;
	/** Default: auth.json in dir. */
	credentials?: CredentialStore;
}

/** How a provider is signed in to: a stored sign-in ("stored credential") or a key from the environment (its variable). */
export interface SignInStatus {
	type: AuthType;
	source: string;
}

export interface Runtime {
	readonly models: MutableModels;
	/** For the agent loop. */
	readonly streamFn: StreamFn;
	/** What in models.json could not be used, one line each; the rest is used. */
	readonly problems: readonly string[];
	providers(): readonly Provider[];
	provider(id: string): Provider | undefined;
	/** Every chat model of every provider. */
	all(): readonly ChatModel[];
	model(provider: string, id: string): ChatModel | undefined;
	/** Chat models usable now, as of the last check. */
	available(): readonly ChatModel[];
	/** As of the last check. */
	status(providerId: string): SignInStatus | undefined;
	/** Checks again which providers are signed in to. Never refreshes sign-ins, never uses the network. */
	check(options?: AuthOperationOptions): Promise<void>;
	/** Adds or replaces a provider, then checks again. */
	setProvider(provider: Provider): Promise<void>;
	/** Signs in, then checks again. Rejections are passed on unchanged. */
	login(providerId: string, type: AuthType, interaction: AuthInteraction, options?: LoginOptions): Promise<void>;
	logout(providerId: string, options?: AuthOperationOptions): Promise<void>;
	listCredentials(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]>;
}

const APIS: Record<string, () => ProviderStreams> = {
	"openai-completions": openAICompletionsApi,
	"openai-responses": openAIResponsesApi,
	"anthropic-messages": anthropicMessagesApi,
	"google-generative-ai": googleGenerativeAIApi,
	"mistral-conversations": mistralConversationsApi,
};

interface CustomModel {
	id: string;
	name?: string;
	reasoning?: boolean;
	input?: ChatModel["input"];
	contextWindow?: number;
	maxTokens?: number;
	cost?: Partial<ChatModel["cost"]>;
	thinkingLevelMap?: ChatModel["thinkingLevelMap"];
	compat?: ChatModel["compat"];
	headers?: Record<string, string>;
}

interface CustomProvider {
	name?: string;
	baseUrl?: string;
	api?: string;
	apiKey?: string;
	headers?: Record<string, string>;
	models?: CustomModel[];
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The usable providers of models.json, and one line for each thing in it that is not used. */
function customProviders(file: string, reserved: ReadonlySet<string>): { providers: Provider[]; problems: string[] } {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { providers: [], problems: [] };
		return { providers: [], problems: [`${file} could not be read: ${(error as Error).message}`] };
	}
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch (error) {
		return { providers: [], problems: [`${file} is not valid JSON: ${(error as Error).message}`] };
	}
	const entries = isObject(data) && isObject(data.providers) ? Object.entries(data.providers) : [];
	const providers: Provider[] = [];
	const problems: string[] = [];
	for (const [id, value] of entries) {
		const skip = (why: string) => problems.push(`models.json: provider "${id}" is not used: ${why}`);
		if (!isObject(value)) {
			skip("not an object");
			continue;
		}
		const entry = value as CustomProvider;
		const api = entry.api && Object.hasOwn(APIS, entry.api) ? APIS[entry.api] : undefined;
		if (reserved.has(id)) skip("overriding a built-in provider is not supported");
		else if (!Array.isArray(entry.models)) skip("it has no models");
		else if (typeof entry.baseUrl !== "string") skip("it has no baseUrl");
		else if (!api) skip(`unknown api "${entry.api}"`);
		else if (entry.apiKey?.startsWith("!")) skip("keys from commands (apiKey starting with !) are not supported");
		else providers.push(customProvider(id, entry as CustomProvider & { baseUrl: string; models: CustomModel[] }, api));
	}
	return { providers, problems };
}

function customProvider(id: string, entry: CustomProvider & { baseUrl: string; models: CustomModel[] }, api: () => ProviderStreams): Provider {
	const { baseUrl, apiKey } = entry;
	const name = entry.name ?? id;
	return createProvider({
		id,
		name,
		baseUrl,
		headers: entry.headers,
		auth: {
			apiKey: {
				name: `${name} API key`,
				resolve: async ({ ctx, credential }) => {
					const key = credential?.key ?? (apiKey && ((await ctx.env(apiKey)) ?? apiKey));
					return { auth: key ? { apiKey: key } : {}, source: "models.json" };
				},
			},
		},
		models: entry.models.map(
			(m): ChatModel => ({
				...m,
				name: m.name ?? m.id,
				api: entry.api as Api,
				provider: id,
				baseUrl,
				reasoning: m.reasoning ?? false,
				input: m.input ?? ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...m.cost },
				contextWindow: m.contextWindow ?? 128000,
				maxTokens: m.maxTokens ?? 16384,
			}),
		),
		api: api(),
	});
}

export async function createRuntime(options: RuntimeOptions): Promise<Runtime> {
	const credentials = options.credentials ?? new FileCredentialStore(join(options.dir, "auth.json"));
	const ambient: KeychainContext = options.authContext ?? { ...defaultProviderAuthContext(), keychain: macKeychain };
	const models = createModels({ credentials, authContext: ambient, identity: IDENTITY });
	const given = options.providers ?? [...builtinProviders(), ...searchServices()];
	const custom = customProviders(join(options.dir, "models.json"), new Set(given.map((p) => p.id)));
	for (const provider of [...given, ...custom.providers]) models.setProvider(provider);

	let available: readonly ChatModel[] = [];
	let stored = new Map<string, AuthType>();
	let checks = new Map<string, AuthCheck>();

	const runtime: Runtime = {
		models,
		streamFn: (model, context, streamOptions) => models.streamSimple(model, context, streamOptions),
		problems: custom.problems,
		providers: () => models.getProviders(),
		provider: (id) => models.getProvider(id),
		all: () => models.getModels(),
		model: (provider, id) => models.getModel(provider, id),
		available: () => available,
		status(providerId) {
			const type = stored.get(providerId);
			if (type) return { type, source: "stored credential" };
			const check = checks.get(providerId);
			return check && { type: check.type, source: check.source ?? "environment" };
		},
		async check(o) {
			const [models_, list, results] = await Promise.all([
				models.getAvailable(undefined, o),
				credentials.list(o),
				Promise.all(models.getProviders().map(async (p) => [p.id, await models.checkAuth(p.id, o)] as const)),
			]);
			available = models_;
			stored = new Map(list.map((c) => [c.providerId, c.type]));
			checks = new Map(results.filter((r): r is readonly [string, AuthCheck] => r[1] !== undefined));
		},
		async setProvider(provider) {
			models.setProvider(provider);
			await runtime.check();
		},
		async login(providerId, type, interaction, loginOptions) {
			await models.login(providerId, type, interaction, loginOptions);
			await runtime.check();
		},
		async logout(providerId, o) {
			await models.logout(providerId, o);
			await runtime.check();
		},
		listCredentials: (o) => credentials.list(o),
	};
	await runtime.check();
	return runtime;
}

const LEVELS: readonly string[] = MODEL_THINKING_LEVELS;
const HINT = "Name it as provider/model-id; sign in to a provider with /login.";

export interface Resolved {
	model: ChatModel;
	thinking?: ThinkingLevel;
}

/** The model a name means, or why there is none. Throws when it is ambiguous. */
function lookup(text: string, runtime: Pick<Runtime, "all" | "status">): ChatModel | Error {
	const all = runtime.all();
	const lower = text.toLowerCase();
	const sameId = all.filter((m) => m.id.toLowerCase() === lower);
	let provider: string | undefined;
	for (const { provider: p } of all) {
		if (lower.startsWith(`${p.toLowerCase()}/`) && p.length > (provider?.length ?? 0)) provider = p;
	}
	if (provider) {
		const [p, rest] = [provider.toLowerCase(), lower.slice(provider.length + 1)];
		const found = all.find((m) => m.provider.toLowerCase() === p && m.id.toLowerCase() === rest);
		if (found) return found;
		if (sameId.length === 0) return new Error(`Model "${text.slice(provider.length + 1)}" not found for provider "${provider}". ${HINT}`);
	}
	if (sameId.length === 0) return new Error(`Model "${text}" not found. ${HINT}`);
	if (sameId.length === 1) return sameId[0];
	const signedIn = sameId.filter((m) => runtime.status(m.provider));
	if (signedIn.length === 1) return signedIn[0];
	const names = sameId.map((m) => `${m.provider}/${m.id}`).sort();
	const which = signedIn.length === 0 ? "None of them is signed in to." : "More than one of them is signed in to.";
	throw new Error(`Model "${text}" is ambiguous across providers: ${names.join(", ")}. ${which} ${HINT}`);
}

/** "provider/id" or a bare id, either with an optional ":level". Throws an Error worded for omo. */
export function resolveModel(name: string, runtime: Pick<Runtime, "all" | "status">): Resolved {
	const whole = lookup(name, runtime);
	if (!(whole instanceof Error)) return { model: whole };
	const colon = name.lastIndexOf(":");
	const level = name.slice(colon + 1);
	if (colon <= 0 || !LEVELS.includes(level)) throw whole;
	const base = lookup(name.slice(0, colon), runtime);
	if (base instanceof Error) throw base;
	return { model: base, thinking: level as ThinkingLevel };
}

/** Each provider's preferred model, in the order they are tried when nothing is named or set. */
const PREFERRED: readonly (readonly [string, string])[] = [
	["amazon-bedrock", "us.anthropic.claude-opus-5-5"],
	["ant-ling", "Ring-2.6-1T"],
	["anthropic", "claude-opus-5-5"],
	["openai", "gpt-6.1-sol"],
	["azure", "gpt-6.1-sol"],
	["openai-codex", "gpt-6.1-sol"],
	["radius", "balanced"],
	["nvidia", "nvidia/nemotron-3.5-super-vl-120b-a12b"],
	["deepseek", "deepseek-v4-pro"],
	["google", "gemini-4-argon"],
	["google-vertex", "gemini-4-argon"],
	["github-copilot", "gpt-6.1-sol"],
	["openrouter", "moonshotai/kimi-k2.7-code"],
	["vercel-ai-gateway", "zai/glm-5.3"],
	["xai", "grok-4.7"],
	["groq", "openai/gpt-oss-120b"],
	["cerebras", "gpt-oss-120b"],
	["zai", "glm-5.3"],
	["zai-coding-cn", "glm-5.3"],
	["mistral", "devstral-medium-latest"],
	["minimax", "MiniMax-M3"],
	["minimax-cn", "MiniMax-M3"],
	["moonshotai", "kimi-k2.7-code"],
	["moonshotai-cn", "kimi-k2.7-code"],
	["huggingface", "moonshotai/Kimi-K2.7-Code"],
	["fireworks", "accounts/fireworks/models/kimi-k3"],
	["together", "moonshotai/Kimi-K3"],
	["baseten", "zai-org/GLM-5.3"],
	["opencode", "kimi-k2.7-code"],
	["opencode-go", "kimi-k3.1-pro"],
	["kimi-coding", "kimi-for-coding"],
	["meta", "muse-spark-1.3"],
	["cloudflare-workers-ai", "@cf/moonshotai/kimi-k2.7-code"],
	["cloudflare-ai-gateway", "workers-ai/@cf/moonshotai/kimi-k2.7-code"],
	["qwen-token-plan", "qwen3.8-max"],
	["qwen-token-plan-cn", "qwen3.8-max"],
	["qwen-token-plan-individual", "qwen3.8-max"],
	["qwen-token-plan-individual-cn", "qwen3.8-max"],
	["xiaomi", "mimo-v2.6-pro"],
	["xiaomi-token-plan-cn", "mimo-v2.6-pro"],
	["xiaomi-token-plan-ams", "mimo-v2.6-pro"],
	["xiaomi-token-plan-sgp", "mimo-v2.6-pro"],
];

/** When nothing is named or set: a provider's preferred model among available(), else the first available. */
export function defaultModel(runtime: Pick<Runtime, "available">): ChatModel | undefined {
	const available = runtime.available();
	for (const [provider, id] of PREFERRED) {
		const found = available.find((m) => m.provider === provider && m.id === id);
		if (found) return found;
	}
	return available[0];
}
