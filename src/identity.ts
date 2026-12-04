// How omo names itself to the services it calls: model providers, web pages and search services see on-my-own.
import { readFileSync } from "node:fs";
import type { ClientIdentity } from "@earendil-works/pi-ai";

export const NAME = "on-my-own";
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string; homepage: string };
export const VERSION = pkg.version;
/** The product page, which providers that credit apps (OpenRouter) link to. */
export const HOMEPAGE = pkg.homepage;
export const USER_AGENT = `${NAME}/${VERSION}`;

/** How omo names itself to model providers: its own User-Agent, and its name and page where a provider credits apps. */
export const IDENTITY: ClientIdentity = { userAgent: { custom: USER_AGENT }, attribution: { name: NAME, url: HOMEPAGE } };
