// Finding sources outside the person's folder. Returns candidates only; fetching is done by the room.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { type ApiKeyAuth, type AuthContext, createProvider, type Provider as ModelProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { DOMParser, parseHTML } from "linkedom";
import { USER_AGENT } from "./identity.ts";

export type Provider = "openalex" | "arxiv" | "wikipedia" | "brave";

export interface Candidate {
	title: string;
	/** Address that fetchSource() in web.ts can download: an open-access PDF or a readable web page. */
	url: string;
	kind: "pdf" | "html";
	provider: Provider;
	year?: number;
}

export interface SearchOptions {
	/** Most candidates to return in total. Default 8. */
	limit?: number;
	/** Default: all providers. */
	providers?: Provider[];
	/** Wikipedia language editions to search, in order. Default ["en"]. */
	languages?: string[];
	/** Injected for tests. Default: global fetch. */
	fetch?: typeof fetch;
	/** Per request, in milliseconds. Default 10000. */
	timeoutMs?: number;
	/** OpenAlex API key. Without one OpenAlex is searched with its free daily allowance. */
	openalexKey?: string;
	/** Brave Search API key. Without one the web at large is not searched. */
	braveKey?: string;
	/** Told about a provider that failed, with the key removed from the message. */
	onError?: (provider: Provider, error: Error) => void;
}

const ALL_PROVIDERS: Provider[] = ["openalex", "arxiv", "wikipedia", "brave"];

/** An AuthContext that can also read the macOS keychain. */
export interface KeychainContext extends AuthContext {
	keychain?(service: string): Promise<string | undefined>;
}

/** The keychain item named `service`, read with macOS's security tool. A missing item or a failing lookup gives undefined. */
export async function macKeychain(service: string): Promise<string | undefined> {
	if (process.platform !== "darwin") return undefined;
	try {
		const { stdout } = await promisify(execFile)("security", ["find-generic-password", "-s", service, "-w"], { timeout: 5000 });
		return stdout.trim() || undefined;
	} catch {
		return undefined;
	}
}

/** A key stored with /login, else the environment variable, else the keychain item "<id>-api-key". Signing in prompts for it. */
function searchKeyAuth(id: "openalex" | "brave", name: string): ApiKeyAuth {
	const variable = `${id.toUpperCase()}_API_KEY`;
	return {
		name: `${name} API key`,
		login: async (interaction) => {
			const key = await interaction.prompt({ type: "secret", message: `Enter ${name} API key` });
			interaction.signal.throwIfAborted();
			return { type: "api_key", key };
		},
		resolve: async ({ ctx, credential }) => {
			if (credential?.key) return { auth: { apiKey: credential.key }, source: "stored credential" };
			const fromEnv = (await ctx.env(variable))?.trim();
			if (fromEnv) return { auth: { apiKey: fromEnv }, source: variable };
			const fromKeychain = await (ctx as KeychainContext).keychain?.(`${id}-api-key`);
			return fromKeychain ? { auth: { apiKey: fromKeychain }, source: "macOS keychain" } : undefined;
		},
	};
}

/**
 * The search services that take a key, as providers with no models, so /login and /logout list them and auth.json
 * keeps their keys beside the model providers'. The chat api is never called: there are no models to call it with.
 */
export function searchServices(): ModelProvider[] {
	return [
		{ id: "brave" as const, name: "Brave Search" },
		{ id: "openalex" as const, name: "OpenAlex" },
	].map(({ id, name }) => createProvider({ id, name, auth: { apiKey: searchKeyAuth(id, name) }, models: [], api: openAICompletionsApi() }));
}

function redact(message: string, key: string | undefined): string {
	return key ? message.split(key).join("[key]").split(encodeURIComponent(key)).join("[key]") : message;
}

type Get = (url: string, headers?: Record<string, string>) => Promise<Response>;

/** Searches each provider with the query alone. One provider failing leaves the others' results. */
export async function searchSources(query: string, options: SearchOptions = {}): Promise<Candidate[]> {
	const limit = options.limit ?? 8;
	const providers = options.providers ?? ALL_PROVIDERS;
	const languages = options.languages ?? ["en"];
	const doFetch = options.fetch ?? fetch;
	const timeoutMs = options.timeoutMs ?? 10_000;
	if (limit <= 0 || !query.trim()) return [];

	const get: Get = async (url, extra) => {
		try {
			return await doFetch(url, {
				headers: { "user-agent": USER_AGENT, accept: "application/json, application/atom+xml", ...extra },
				signal: AbortSignal.timeout(timeoutMs),
			});
		} catch (error) {
			if (error instanceof Error && error.name === "TimeoutError") throw new Error(`${url}: timed out`, { cause: error });
			throw error;
		}
	};

	const settled = await Promise.all(
		[...new Set(providers)].map(async (provider): Promise<Candidate[]> => {
			const key = provider === "openalex" ? options.openalexKey : provider === "brave" ? options.braveKey : undefined;
			try {
				if (provider === "openalex") return await openAlex(query, limit, get, key || undefined);
				if (provider === "brave") return key ? await brave(query, limit, get, key) : [];
				if (provider === "arxiv") return await arxiv(query, limit, get);
				return await wikipedia(query, limit, languages, get);
			} catch (error) {
				options.onError?.(provider, new Error(redact(error instanceof Error ? error.message : String(error), key)));
				return [];
			}
		}),
	);

	const seen = new Set<string>();
	const out: Candidate[] = [];
	for (const candidate of interleave(settled)) {
		if (out.length >= limit) break;
		if (seen.has(candidate.url)) continue;
		seen.add(candidate.url);
		out.push(candidate);
	}
	return out;
}

/** The first of each list, then the second of each, and so on. */
function interleave<T>(lists: T[][]): T[] {
	const out: T[] = [];
	for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i]);
	return out;
}

async function json(response: Response): Promise<any> {
	if (!response.ok) throw new Error(`${response.url}: ${response.status}`);
	return response.json();
}

function isHttp(value: unknown): value is string {
	return typeof value === "string" && /^https?:$/.test(URL.parse(value)?.protocol ?? "");
}

async function openAlex(query: string, limit: number, get: Get, key?: string): Promise<Candidate[]> {
	const params = new URLSearchParams({
		search: query,
		filter: "open_access.is_oa:true",
		"per-page": String(Math.min(limit * 2, 50)),
		select: "display_name,publication_year,best_oa_location,primary_location,open_access",
	});
	const body = await json(await get(`https://api.openalex.org/works?${params}`, key ? { authorization: `Bearer ${key}` } : undefined));
	const out: Candidate[] = [];
	for (const work of body.results ?? []) {
		const locations = [work.best_oa_location, work.primary_location].filter((l) => l?.is_oa !== false && l);
		const pdf = locations.map((l) => l.pdf_url).find(isHttp);
		const page = [work.open_access?.oa_url, ...locations.map((l) => l.landing_page_url)].find(isHttp);
		const url = pdf ?? page;
		if (!url || !work.display_name) continue;
		const year = work.publication_year;
		out.push({
			title: work.display_name,
			url,
			kind: pdf || /\.pdf($|[?#])/i.test(url) ? "pdf" : "html",
			provider: "openalex",
			...(typeof year === "number" && { year }),
		});
	}
	return out;
}

/** The web at large, through Brave's own index. It returns addresses only; the page is fetched and converted here. */
async function brave(query: string, limit: number, get: Get, key: string): Promise<Candidate[]> {
	const params = new URLSearchParams({ q: query, count: String(Math.min(limit, 20)), text_decorations: "false" });
	const body = await json(await get(`https://api.search.brave.com/res/v1/web/search?${params}`, { "x-subscription-token": key, accept: "application/json" }));
	const out: Candidate[] = [];
	for (const hit of body.web?.results ?? []) {
		if (!isHttp(hit?.url) || typeof hit.title !== "string" || !hit.title.trim()) continue;
		const title = parseHTML(`<p>${hit.title}</p>`).document.querySelector("p")!.textContent!.trim();
		out.push({ title, url: hit.url, kind: /\.pdf($|[?#])/i.test(hit.url) ? "pdf" : "html", provider: "brave" });
	}
	return out;
}

const STOP_WORDS = new Set(["a", "an", "and", "are", "as", "at", "by", "for", "from", "in", "is", "of", "on", "or", "the", "to", "with"]);

async function arxiv(query: string, limit: number, get: Get): Promise<Candidate[]> {
	// Quoted words would force an exact phrase. arXiv's AND also finds nothing once a stop word like "of" is in it.
	const words = query.replace(/["()]/g, " ").split(/\s+/).filter(Boolean);
	const terms = words.filter((w) => !STOP_WORDS.has(w.toLowerCase())).map((w) => `all:${w}`);
	if (terms.length === 0) return [];
	const params = new URLSearchParams({ search_query: terms.join(" AND "), max_results: String(limit) });
	const response = await get(`https://export.arxiv.org/api/query?${params}`);
	if (!response.ok) throw new Error(`${response.url}: ${response.status}`);
	const feed = new DOMParser().parseFromString(await response.text(), "text/xml");
	const out: Candidate[] = [];
	for (const entry of feed.querySelectorAll("entry")) {
		const text = (tag: string) => entry.querySelector(tag)?.textContent?.replace(/\s+/g, " ").trim();
		const id = text("id")?.match(/\/abs\/(.+)$/)?.[1];
		const url = entry.querySelector('link[title="pdf"], link[type="application/pdf"]')?.getAttribute("href") ?? (id && `https://arxiv.org/pdf/${id}`);
		const title = text("title");
		if (!isHttp(url) || !title) continue;
		const year = Number(text("published")?.slice(0, 4));
		out.push({ title, url: url.replace(/^http:/, "https:"), kind: "pdf", provider: "arxiv", ...(year && { year }) });
	}
	return out;
}

async function wikipedia(query: string, limit: number, languages: string[], get: Get): Promise<Candidate[]> {
	const perLanguage = await Promise.all(
		[...new Set(languages)]
			// The code becomes part of a host name.
			.filter((lang) => /^[a-z]{2,3}(-[a-z]+)*$/i.test(lang))
			.map(async (lang): Promise<Candidate[]> => {
				try {
					const params = new URLSearchParams({
						action: "query",
						list: "search",
						srsearch: query,
						srlimit: String(limit),
						srnamespace: "0",
						format: "json",
						utf8: "1",
					});
					const body = await json(await get(`https://${lang.toLowerCase()}.wikipedia.org/w/api.php?${params}`));
					return (body.query?.search ?? [])
						.filter((hit: any) => typeof hit?.title === "string")
						.map((hit: any) => ({
							title: hit.title,
							url: `https://${lang.toLowerCase()}.wikipedia.org/wiki/${encodeURIComponent(hit.title.replace(/ /g, "_"))}`,
							kind: "html" as const,
							provider: "wikipedia" as const,
						}));
				} catch {
					return [];
				}
			}),
	);
	// Languages take turns, so the first does not use up the provider's share.
	return interleave(perLanguage);
}
