// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { USER_AGENT } from "../src/identity.ts";
import { fetchSource } from "../src/web.ts";

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

/** A local server on a free port; `requests` counts every request it receives. */
function startServer(handler: Handler): Promise<{ base: string; requests: () => number; server: Server }> {
	let count = 0;
	const server = createServer((req, res) => {
		count++;
		handler(req, res);
	});
	return new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo;
			resolve({ base: `http://127.0.0.1:${port}`, requests: () => count, server });
		}),
	);
}

function stopServer(server: Server): Promise<void> {
	return new Promise((resolve) => {
		server.closeAllConnections();
		server.close(() => resolve());
	});
}

test("an HTML response returns its kind and bytes, fetched with omo's user agent", async () => {
	let agent: string | undefined;
	const { base, server } = await startServer((req, res) => {
		agent = req.headers["user-agent"];
		res.writeHead(200, { "content-type": "text/html" });
		res.end("<p>hello</p>");
	});
	try {
		const source = await fetchSource(`${base}/page`);
		assert.equal(source.kind, "html");
		assert.equal(Buffer.from(source.bytes).toString(), "<p>hello</p>");
		assert.equal(agent, USER_AGENT);
	} finally {
		await stopServer(server);
	}
});

test("a body starting with %PDF- is a PDF even when the content type is text/plain", async () => {
	const { base, server } = await startServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/plain" });
		res.end("%PDF-1.4 fake");
	});
	try {
		const source = await fetchSource(`${base}/doc`);
		assert.equal(source.kind, "pdf");
	} finally {
		await stopServer(server);
	}
});

test("a 404 response throws", async () => {
	const { base, server } = await startServer((_req, res) => {
		res.writeHead(404, { "content-type": "text/plain" });
		res.end("missing");
	});
	try {
		await assert.rejects(fetchSource(`${base}/nope`), /404/);
	} finally {
		await stopServer(server);
	}
});

test("non-http URLs and invalid strings throw without making a request", async () => {
	const { requests, server } = await startServer((_req, res) => {
		res.end("should not be requested");
	});
	try {
		await assert.rejects(fetchSource("file:///etc/hosts"), /^Error: file:\/\/\/etc\/hosts: /);
		await assert.rejects(fetchSource("not a url"), /^Error: not a url: /);
		await assert.rejects(fetchSource("data:text/plain,hi"), /^Error: data:text\/plain,hi: /);
		assert.equal(requests(), 0);
	} finally {
		await stopServer(server);
	}
});

test("a body larger than maxBytes throws when content-length is sent", async () => {
	const { base, requests, server } = await startServer((_req, res) => {
		const body = Buffer.alloc(2000, "a");
		res.writeHead(200, { "content-type": "text/html", "content-length": body.length });
		res.end(body);
	});
	try {
		await assert.rejects(fetchSource(`${base}/big`, { maxBytes: 1000 }), /larger than 1000 bytes/);
		assert.equal(requests(), 1);
	} finally {
		await stopServer(server);
	}
});

test("a body larger than maxBytes throws when content-length is not sent", async () => {
	const { base, server } = await startServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/html" });
		res.write(Buffer.alloc(600, "a"));
		res.write(Buffer.alloc(600, "a"));
		res.end();
	});
	try {
		await assert.rejects(fetchSource(`${base}/chunked`, { maxBytes: 1000 }), /larger than 1000 bytes/);
	} finally {
		await stopServer(server);
	}
});

test("a server that never responds times out", async () => {
	const { base, server } = await startServer(() => {
		// Never respond.
	});
	try {
		await assert.rejects(fetchSource(`${base}/hang`, { timeoutMs: 200 }), /timed out/);
	} finally {
		await stopServer(server);
	}
});

test("a page's links become their words, its images are dropped, and its footnotes still go", async () => {
	const { pageToMarkdown } = await import("../src/web.ts");
	const html = `<html><head><title>Ampere</title></head><body><article><h1>Ampere</h1>
<p>The second is defined by [the hyperfine transition of <a href="https://example.org/caesium">caesium</a>-133], as the <a href="#History">history</a> below shows, at some length so that the extraction keeps this paragraph as the main content.<sup class="reference"><a href="#cite_note-1">[1]</a></sup></p>
<figure><img src="https://example.org/balance.jpg" alt="A current balance" width="400" height="300"><figcaption>A current balance</figcaption></figure>
<h2 id="History">History</h2>
<p>A paragraph on the history of the unit, also long enough that the extraction keeps it with the rest of the content.</p>
<ol class="references"><li id="cite_note-1"><a href="#cite_ref-1">^</a> <span class="reference-text">BIPM, SI brochure.</span></li></ol>
</article></body></html>`;
	const markdown = await pageToMarkdown(html, "https://example.org/ampere");
	assert.match(markdown, /defined by \\?\[the hyperfine transition of caesium-133\\?\], as the history below shows/);
	assert.doesNotMatch(markdown, /\]\(|balance\.jpg|BIPM|\[\^/);
	assert.match(markdown, /A current balance/);
});

test("a link to a figure, an equation or a heading whose id is inside it becomes its words", async () => {
	const { pageToMarkdown } = await import("../src/web.ts");
	const html = `<html><head><title>Ampere</title></head><body><article><h1>Ampere</h1>
<p>See <a href="#fig1">Figure 1</a> and <a href="#eq2">equation (2)</a> and the <a href="#Hist">history</a> section, written at some length so that the extraction keeps this paragraph as the main content.</p>
<figure id="fig1"><figcaption>A current balance</figcaption></figure>
<p id="eq2">F = 2 × 10⁻⁷ N per metre of length, again at some length so that the extraction keeps this paragraph.</p>
<h2><span class="mw-headline" id="Hist">History</span></h2>
<p>A paragraph on the history of the unit, also long enough that the extraction keeps it with the rest of the content.</p>
</article></body></html>`;
	const markdown = await pageToMarkdown(html, "https://example.org/ampere");
	assert.match(markdown, /See Figure 1 and equation \(2\) and the history section/);
	assert.doesNotMatch(markdown, /\]\(/);
});

test("the space the extraction puts between emphasis and a hyphen is taken out", async () => {
	const { pageToMarkdown } = await import("../src/web.ts");
	const html = `<html><head><title>Fields</title></head><body><article><h1>Fields</h1>
<p>The <b>E</b>-field and the <i>x</i>-component are written here at some length so that the extraction keeps this paragraph as the main content of the page.</p>
</article></body></html>`;
	assert.match(await pageToMarkdown(html, "https://example.org/fields"), /The \*\*E\*\*-field and the \*x\*-component/);
});
