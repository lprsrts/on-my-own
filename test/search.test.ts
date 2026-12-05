// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { USER_AGENT } from "../src/identity.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createRuntime } from "../src/models.ts";
import { type KeychainContext, searchServices, searchSources } from "../src/search.ts";

const work = (name: string, year: number, pdf: string | null, landing: string | null) => ({
	display_name: name,
	publication_year: year,
	open_access: { is_oa: true, oa_url: pdf ?? landing },
	best_oa_location: { is_oa: true, landing_page_url: landing, pdf_url: pdf },
	primary_location: { is_oa: false, landing_page_url: "https://doi.org/10.1/x", pdf_url: null },
});

const openalexBody = {
	meta: { count: 4 },
	results: [
		work("Ohm's law for plasmas", 1986, "https://example.org/a.pdf", "https://example.org/a"),
		work("A page only", 2001, null, "https://example.org/b"),
		{ display_name: "Closed", publication_year: 1999, open_access: { is_oa: false, oa_url: null }, best_oa_location: null, primary_location: { is_oa: false, landing_page_url: "https://doi.org/10.1/y", pdf_url: null } },
		work("Nothing usable", 2010, null, null),
	],
};

const entry = (id: string, title: string, published: string) => `
  <entry>
    <id>http://arxiv.org/abs/${id}v1</id>
    <title>${title}</title>
    <link href="https://arxiv.org/abs/${id}v1" rel="alternate" type="text/html"/>
    <link href="http://arxiv.org/pdf/${id}v1" rel="related" type="application/pdf" title="pdf"/>
    <published>${published}</published>
    <summary>  Text with &lt;b&gt; markup.</summary>
  </entry>`;

const arxivBody = `<?xml version='1.0' encoding='UTF-8'?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>arXiv Query</title>
  <link href="https://arxiv.org/api/query?x" type="application/atom+xml"/>${entry("nlin/0310028", "Poisson Pencils, Integrability,\n  and Separation &amp; Variables", "2003-10-21T11:42:36Z")}${entry("1902.02555", "Separation of variables in the semistable range", "2019-02-07T10:25:17Z")}
</feed>`;

const wikiBody = (...titles: string[]) => ({
	query: { search: titles.map((title, i) => ({ ns: 0, title, pageid: i + 1, snippet: "<span>x</span>" })) },
});

interface Call {
	url: URL;
	headers: Record<string, string>;
}

function fakeFetch(overrides: Record<string, () => Response | Promise<Response>> = {}) {
	const calls: Call[] = [];
	const impl = async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
		const key = url.hostname.endsWith("wikipedia.org") ? "wikipedia" : url.hostname.startsWith("api.openalex") ? "openalex" : "arxiv";
		const answer = async () => {
			if (overrides[key]) return overrides[key]();
			if (key === "openalex") return Response.json(openalexBody);
			if (key === "arxiv") return new Response(arxivBody, { headers: { "content-type": "application/atom+xml" } });
			const lang = url.hostname.split(".")[0];
			return Response.json(wikiBody(lang === "de" ? "Ohmsches Gesetz" : "Ohm's law", "Georg Ohm"));
		};
		// Like a real fetch, an aborted signal rejects with its reason.
		const signal = init?.signal;
		if (!signal) return answer();
		signal.throwIfAborted();
		return Promise.race([
			answer(),
			new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
		]);
	};
	return { fetch: impl as typeof fetch, calls };
}

test("returns usable candidates from each provider", async () => {
	const { fetch } = fakeFetch();
	const found = await searchSources("Ohm's law", { fetch, limit: 20 });
	const by = (p: string) => found.filter((c) => c.provider === p);

	assert.deepEqual(by("openalex"), [
		{ title: "Ohm's law for plasmas", url: "https://example.org/a.pdf", kind: "pdf", provider: "openalex", year: 1986 },
		{ title: "A page only", url: "https://example.org/b", kind: "html", provider: "openalex", year: 2001 },
	]);
	assert.deepEqual(by("arxiv"), [
		{ title: "Poisson Pencils, Integrability, and Separation & Variables", url: "https://arxiv.org/pdf/nlin/0310028v1", kind: "pdf", provider: "arxiv", year: 2003 },
		{ title: "Separation of variables in the semistable range", url: "https://arxiv.org/pdf/1902.02555v1", kind: "pdf", provider: "arxiv", year: 2019 },
	]);
	assert.deepEqual(by("wikipedia").map((c) => [c.title, c.url, c.kind]), [
		["Ohm's law", "https://en.wikipedia.org/wiki/Ohm's_law", "html"],
		["Georg Ohm", "https://en.wikipedia.org/wiki/Georg_Ohm", "html"],
	]);
});

test("sends only the query, omo's user agent and no identifier", async () => {
	const { fetch, calls } = fakeFetch();
	await searchSources("separation of variables", { fetch });
	assert.equal(calls.length, 3);
	for (const { url, headers } of calls) {
		assert.equal(headers["user-agent"], USER_AGENT);
		assert.ok(!url.searchParams.has("mailto"));
		assert.ok(!/@/.test(url.href));
	}
	const alex = calls.find((c) => c.url.hostname === "api.openalex.org");
	assert.equal(alex?.url.searchParams.get("search"), "separation of variables");
	const ax = calls.find((c) => c.url.hostname === "export.arxiv.org");
	assert.equal(ax?.url.searchParams.get("search_query"), "all:separation AND all:variables");
	const wiki = calls.find((c) => c.url.hostname === "en.wikipedia.org");
	assert.equal(wiki?.url.searchParams.get("srsearch"), "separation of variables");
});

test("limit applies across providers, interleaved", async () => {
	const { fetch } = fakeFetch();
	const found = await searchSources("x", { fetch, limit: 4 });
	assert.deepEqual(found.map((c) => c.provider), ["openalex", "arxiv", "wikipedia", "openalex"]);
	const three = await searchSources("x", { fetch, limit: 3 });
	assert.deepEqual(three.map((c) => c.provider), ["openalex", "arxiv", "wikipedia"]);
});

test("a provider with many results does not fill the list", async () => {
	const many = { results: Array.from({ length: 10 }, (_, i) => work(`W${i}`, 2000, `https://example.org/${i}.pdf`, null)) };
	const { fetch } = fakeFetch({ openalex: () => Response.json(many) });
	const found = await searchSources("x", { fetch, limit: 6 });
	assert.equal(found.length, 6);
	assert.ok(found.some((c) => c.provider === "arxiv"));
	assert.ok(found.some((c) => c.provider === "wikipedia"));
});

test("providers option restricts which are queried", async () => {
	const { fetch, calls } = fakeFetch();
	const found = await searchSources("x", { fetch, providers: ["arxiv"] });
	assert.deepEqual([...new Set(found.map((c) => c.provider))], ["arxiv"]);
	assert.equal(calls.length, 1);
});

test("duplicate urls are returned once", async () => {
	const dup = { results: [work("Same", 2000, "https://arxiv.org/pdf/1902.02555v1", null), work("Same again", 2000, "https://arxiv.org/pdf/1902.02555v1", null)] };
	const { fetch } = fakeFetch({ openalex: () => Response.json(dup) });
	const found = await searchSources("x", { fetch, providers: ["openalex", "arxiv"], limit: 10 });
	const urls = found.map((c) => c.url);
	assert.equal(new Set(urls).size, urls.length);
	assert.equal(urls.filter((u) => u === "https://arxiv.org/pdf/1902.02555v1").length, 1);
	assert.equal(urls.length, 2);
});

test("a failing provider does not fail the search", async () => {
	const { fetch } = fakeFetch({
		openalex: () => new Response("rate limited", { status: 429 }),
		arxiv: () => {
			throw new Error("network down");
		},
	});
	const found = await searchSources("x", { fetch });
	assert.ok(found.length > 0);
	assert.ok(found.every((c) => c.provider === "wikipedia"));
});

test("malformed bodies are treated as a failure", async () => {
	const { fetch } = fakeFetch({ openalex: () => new Response("<html>", { status: 200 }), arxiv: () => new Response("garbage") });
	const found = await searchSources("x", { fetch });
	assert.ok(found.length > 0);
	assert.ok(found.every((c) => c.provider === "wikipedia"));
});

test("a request that never answers times out, with a readable message", async () => {
	const { fetch } = fakeFetch({ openalex: () => new Promise<Response>(() => {}) });
	const errors: [string, Error][] = [];
	const found = await searchSources("x", { fetch, timeoutMs: 20, onError: (provider, error) => errors.push([provider, error]) });
	assert.ok(found.some((c) => c.provider === "arxiv"));
	assert.ok(!found.some((c) => c.provider === "openalex"));
	assert.equal(errors.length, 1);
	assert.equal(errors[0][0], "openalex");
	assert.match(errors[0][1].message, /^https:\/\/api\.openalex\.org\/works\?.*: timed out$/);
});

test("all providers failing gives an empty list", async () => {
	const fail = () => new Response("", { status: 500 });
	const { fetch } = fakeFetch({ openalex: fail, arxiv: fail, wikipedia: fail });
	assert.deepEqual(await searchSources("x", { fetch }), []);
});

test("languages option queries each wikipedia edition", async () => {
	const { fetch, calls } = fakeFetch();
	const found = await searchSources("Ohm", { fetch, providers: ["wikipedia"], languages: ["en", "de"], limit: 10 });
	assert.deepEqual(calls.map((c) => c.url.hostname).sort(), ["de.wikipedia.org", "en.wikipedia.org"]);
	assert.deepEqual(found.map((c) => c.url), [
		"https://en.wikipedia.org/wiki/Ohm's_law",
		"https://de.wikipedia.org/wiki/Ohmsches_Gesetz",
		"https://en.wikipedia.org/wiki/Georg_Ohm",
		"https://de.wikipedia.org/wiki/Georg_Ohm",
	]);
});

test("an invalid language code is ignored", async () => {
	const { fetch, calls } = fakeFetch();
	await searchSources("Ohm", { fetch, providers: ["wikipedia"], languages: ["en/evil.com#", "de"] });
	assert.deepEqual(calls.map((c) => c.url.hostname), ["de.wikipedia.org"]);
});

test("an injected OpenAlex key is sent, and only to OpenAlex", async () => {
	const { fetch, calls } = fakeFetch();
	await searchSources("x", { fetch, openalexKey: "test-key-123" });
	for (const { url, headers } of calls) {
		const carries = headers.authorization === "Bearer test-key-123";
		assert.equal(carries, url.hostname === "api.openalex.org");
		assert.ok(!url.href.includes("test-key-123"));
	}
});

test("without a key the OpenAlex request carries none", async () => {
	const { fetch, calls } = fakeFetch();
	await searchSources("x", { fetch });
	for (const { url, headers } of calls) {
		assert.ok(!url.searchParams.has("api_key"));
		assert.equal(headers.authorization, undefined);
	}
});

test("errors never contain the key", async () => {
	const key = "test-key-123";
	const { fetch } = fakeFetch({
		openalex: () => {
			throw new Error(`failed: https://api.openalex.org/works?api_key=${key} with ${key}`);
		},
	});
	const errors: Error[] = [];
	const found = await searchSources("x", { fetch, openalexKey: key, onError: (_, e) => errors.push(e) });
	assert.ok(found.length > 0);
	assert.equal(errors.length, 1);
	assert.ok(!errors[0].message.includes(key));
});

test("with a Brave key the web at large is searched; the key goes only to Brave and only in a header", async () => {
	const seen: { url: URL; headers: Record<string, string> }[] = [];
	const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		seen.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
		const results = [
			{ title: "Series &amp; parallel <strong>circuits</strong>", url: "https://example.edu/circuits" },
			{ title: "Lecture notes", url: "https://example.edu/notes.pdf" },
			{ title: "Not a web address", url: "ftp://example.edu/x" },
		];
		return new Response(JSON.stringify({ web: { results } }), { status: 200, headers: { "content-type": "application/json" } });
	}) as typeof globalThis.fetch;
	const found = await searchSources("series circuits", { fetch, providers: ["brave"], braveKey: "brave-test-key" });
	assert.deepEqual(found, [
		{ title: "Series & parallel circuits", url: "https://example.edu/circuits", kind: "html", provider: "brave" },
		{ title: "Lecture notes", url: "https://example.edu/notes.pdf", kind: "pdf", provider: "brave" },
	]);
	assert.equal(seen.length, 1);
	assert.equal(seen[0].url.hostname, "api.search.brave.com");
	assert.equal(seen[0].url.searchParams.get("q"), "series circuits");
	assert.equal(seen[0].headers["x-subscription-token"], "brave-test-key");
	// Brave refuses a request that accepts anything besides JSON.
	assert.equal(seen[0].headers.accept, "application/json");
	assert.ok(!seen[0].url.href.includes("brave-test-key"));
});

test("without a Brave key no request goes to Brave", async () => {
	let calls = 0;
	const fetch = (async () => {
		calls++;
		return new Response("{}", { status: 200 });
	}) as typeof globalThis.fetch;
	assert.deepEqual(await searchSources("x", { fetch, providers: ["brave"] }), []);
	assert.equal(calls, 0);
});

test("a search key comes from /login first, then the environment, then the keychain, and /logout removes the stored one", async () => {
	const credentials = new InMemoryCredentialStore();
	const asked: string[] = [];
	const vars: Record<string, string> = { OPENALEX_API_KEY: "from-env" };
	const runtime = await createRuntime({
		dir: mkdtempSync(join(tmpdir(), "omo-search-keys-")),
		providers: searchServices(),
		credentials,
		authContext: {
			env: async (name: string) => vars[name],
			fileExists: async () => false,
			keychain: async (service: string) => {
				asked.push(service);
				return service === "brave-api-key" ? "from-keychain" : undefined;
			},
		} satisfies KeychainContext,
	});
	const key = async (id: string) => (await runtime.models.getAuth(id))?.auth.apiKey;
	assert.deepEqual(runtime.providers().map((p) => [p.id, p.name, p.auth.apiKey?.name]), [
		["brave", "Brave Search", "Brave Search API key"],
		["openalex", "OpenAlex", "OpenAlex API key"],
	]);
	assert.deepEqual(runtime.status("brave"), { type: "api_key", source: "macOS keychain" });
	assert.deepEqual(runtime.status("openalex"), { type: "api_key", source: "OPENALEX_API_KEY" });
	assert.equal(await key("brave"), "from-keychain");
	assert.equal(await key("openalex"), "from-env");
	assert.ok(!asked.includes("openalex-api-key")); // the environment had it

	await runtime.login("brave", "api_key", { prompt: async () => "typed-key", notify: () => {} });
	assert.deepEqual(runtime.status("brave"), { type: "api_key", source: "stored credential" });
	assert.equal(await key("brave"), "typed-key");
	assert.deepEqual((await runtime.listCredentials()).map((c) => c.providerId), ["brave"]);

	await runtime.logout("brave");
	assert.equal(await key("brave"), "from-keychain");
	delete vars.OPENALEX_API_KEY;
	await runtime.check();
	assert.equal(runtime.status("openalex"), undefined);
});
