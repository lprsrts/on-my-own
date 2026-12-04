// Signing in and out: omo's provider selector and sign-in dialog on screen, the session doing the sign-in. Sign-ins
// are kept in omo's own settings folder (see config.ts), so signing in or out here does nothing to any other app.
import type { AuthInteraction } from "@earendil-works/pi-ai";
import { type AutocompleteItem, type Component, fuzzyFilter, type TUI } from "@earendil-works/pi-tui";
import { ChoiceSelector, LoginDialog, type LoginOption, ProviderSelector } from "./components.ts";
import type { Runtime } from "./models.ts";
import type { Session } from "./session.ts";
import type { Theme } from "./theme.ts";

type Prompt = Parameters<AuthInteraction["prompt"]>[0];

const CANCELLED = "Login cancelled";

/** pi's error when the ChatGPT sign-in's callback port is taken names only pi sessions. */
const omoWording = (error: string) =>
	/^Port \d+ is in use/.test(error)
		? `${error.match(/^Port \d+/)![0]} is in use, probably by an unfinished sign-in in another omo or pi session, or by the Codex CLI. Cancel it and try again.`
		: error;

// Providers listed first, in this order.
const PREFERRED = ["openrouter"];
const rank = (id: string) => (PREFERRED.includes(id) ? PREFERRED.indexOf(id) : PREFERRED.length);
/** Preferred providers first, then the rest by name. */
const byPreference = (a: LoginOption, b: LoginOption) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name);

/** An exact id or name, ignoring case and surrounding space. */
function exactMatches(options: LoginOption[], search: string): LoginOption[] {
	const wanted = search.trim().toLowerCase();
	return wanted ? options.filter((o) => o.id.toLowerCase() === wanted || o.name.toLowerCase() === wanted) : [];
}

/** Every way to sign in: an account where the provider has one, an API key where it takes one. */
export function loginOptions(runtime: Pick<Runtime, "providers" | "status">): LoginOption[] {
	const options: LoginOption[] = [];
	for (const provider of runtime.providers()) {
		const status = runtime.status(provider.id);
		const subscription = provider.auth.oauth?.isSubscription === true;
		if (provider.auth.oauth) {
			options.push({ id: provider.id, name: provider.name, authType: "oauth", method: provider.auth.oauth, status, subscription });
		}
		if (provider.auth.apiKey) {
			options.push({ id: provider.id, name: provider.name, authType: "api_key", method: provider.auth.apiKey, status, subscription });
		}
	}
	// The sort is stable, so a provider's account option stays above its API key option.
	return options.sort(byPreference);
}

/** /login completions: one line per provider, with the ways it can be signed in to. */
export function providerCompletions(runtime: Pick<Runtime, "providers" | "status">, prefix: string): AutocompleteItem[] {
	const ways = new Map<string, { name: string; types: string[] }>();
	for (const option of loginOptions(runtime)) {
		const way = ways.get(option.id) ?? { name: option.name, types: [] };
		way.types.push(option.authType === "api_key" ? "API key" : option.subscription ? "subscription" : "account");
		ways.set(option.id, way);
	}
	return fuzzyFilter([...ways], prefix, ([id, way]) => `${id} ${way.name} ${way.types.join(" ")}`).map(([id, way]) => ({
		value: id,
		label: id,
		description: way.name === id ? way.types.join("/") : `${way.name} · ${way.types.join("/")}`,
	}));
}

interface AuthHost {
	tui: TUI;
	theme: Theme;
	session: Pick<Session, "runtime" | "signIn" | "signOut">;
	/** Put a component where the prompt is and give it the keyboard. */
	show(component: Component): void;
	/** Bring the prompt back. */
	restore(): void;
	say(text: string): void;
}

interface Auth {
	/** Ask how to sign in, then where; with a provider's name, go straight to that provider. */
	login(search?: string): void;
	/** Offer the stored sign-ins to remove. */
	logout(): Promise<void>;
}

export function createAuth(host: AuthHost): Auth {
	const { tui, theme, session } = host;
	const { runtime } = session;
	const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

	/**
	 * A question the sign-in asks, withdrawn when its signal aborts: a pasted code is no longer wanted once the
	 * browser's callback has arrived.
	 */
	async function answer(dialog: LoginDialog, prompt: Prompt): Promise<string> {
		const response = ask(dialog, prompt);
		const signal = prompt.signal;
		if (!signal) return response;
		if (signal.aborted) throw new Error(CANCELLED);
		let onAbort = () => {};
		const aborted = new Promise<never>((_, reject) => {
			onAbort = () => reject(new Error(CANCELLED));
			signal.addEventListener("abort", onAbort, { once: true });
		});
		try {
			return await Promise.race([response, aborted]);
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}

	/** A choice, a code pasted back, or a typed value such as an API key. */
	function ask(dialog: LoginDialog, prompt: Prompt): Promise<string> {
		if (prompt.type === "manual_code") return dialog.showManualInput(prompt.message);
		if (prompt.type !== "select") return dialog.showPrompt(prompt.message, prompt.placeholder);
		return new Promise((resolve, reject) => {
			const back = () => host.show(dialog);
			host.show(
				new ChoiceSelector({
					title: prompt.message,
					choices: prompt.options.map((o) => o.label),
					theme,
					onSelect: (_, index) => {
						back();
						resolve(prompt.options[index].id);
					},
					onCancel: () => {
						back();
						reject(new Error(CANCELLED));
					},
				}),
			);
		});
	}

	async function signIn(option: LoginOption, back: () => void): Promise<void> {
		if (option.authType === "api_key" && !option.method?.login) {
			// A provider that signs in from the environment: nothing to sign in to here, and esc goes back.
			const onCancel = () => {
				host.restore();
				back();
			};
			const info = new LoginDialog({ tui, title: `${option.name} setup`, theme, onCancel });
			info.showInfo(`${option.method?.name ?? "Authentication"} is configured outside omo, in the environment.`, [], true);
			host.show(info);
			return;
		}
		const dialog = new LoginDialog({ tui, title: `Sign in to ${option.name}`, theme, onCancel: () => {} });
		host.show(dialog);
		try {
			await session.signIn(
				option.id,
				option.authType,
				{
					signal: dialog.signal,
					prompt: (prompt) => answer(dialog, prompt),
					notify: (event) => {
						if (event.type === "auth_url") dialog.showAuth(event.url, event.instructions);
						else if (event.type === "device_code") {
							dialog.showDeviceCode(event);
							dialog.showWaiting("Waiting for authentication...");
						} else if (event.type === "info") dialog.showInfo(event.message, event.links);
						else dialog.showProgress(event.message);
					},
				},
			);
			host.restore();
			host.say(option.authType === "oauth" ? `signed in to ${option.name}` : `saved the API key for ${option.name}`);
		} catch (error) {
			host.restore();
			if (message(error) === CANCELLED) back();
			else host.say(`error: could not sign in to ${option.name}: ${omoWording(message(error))}`);
		}
	}

	/** The list of providers for one way of signing in, or for both. Esc goes back to where it was opened from. */
	function chooseProvider(authType: LoginOption["authType"] | undefined, search: string | undefined, back: () => void): void {
		const options = loginOptions(runtime).filter((o) => !authType || o.authType === authType);
		if (options.length === 0) {
			host.restore();
			return host.say(authType === "oauth" ? "no account providers available" : "no API key providers available");
		}
		host.show(
			new ProviderSelector({
				mode: "login",
				options,
				search,
				preferred: PREFERRED,
				theme,
				onSelect: (option) => void signIn(option, () => chooseProvider(authType, search, back)),
				onCancel: back,
			}),
		);
	}

	/**
	 * The first menu: sign in with an account, or with an API key. Given one provider's options, it asks which
	 * of that provider's ways to use; otherwise it leads on to the provider list.
	 */
	function chooseMethod(provider?: LoginOption[]): void {
		const account = provider?.find((o) => o.authType === "oauth");
		const accountLabel = account?.method?.loginLabel || "Sign in with an account";
		const keyLabel = "Sign in with an API key";
		const labels = [
			...(!provider || account ? [accountLabel] : []),
			...(!provider || provider.some((o) => o.authType === "api_key") ? [keyLabel] : []),
		];
		const again = () => chooseMethod(provider);
		host.show(
			new ChoiceSelector({
				title: provider?.[0] ? `Select authentication method for ${provider[0].name}:` : "Select authentication method:",
				choices: labels,
				theme,
				onSelect: (label) => {
					const authType = label === accountLabel ? "oauth" : "api_key";
					const option = provider?.find((o) => o.authType === authType);
					if (option) void signIn(option, again);
					else if (provider) host.restore();
					else chooseProvider(authType, undefined, again);
				},
				onCancel: host.restore,
			}),
		);
	}

	function login(search?: string): void {
		if (!search) return chooseMethod();
		const matches = exactMatches(loginOptions(runtime), search);
		if (matches.length === 1) return void signIn(matches[0], host.restore);
		// One provider with both an account and an API key: ask which.
		if (matches.length > 1 && new Set(matches.map((o) => o.id)).size === 1) return chooseMethod(matches);
		chooseProvider(undefined, search, host.restore);
	}

	async function logout(): Promise<void> {
		let stored: LoginOption[];
		try {
			stored = (await runtime.listCredentials({ signal: AbortSignal.timeout(15_000) })).map(({ providerId, type }) => {
				const provider = runtime.provider(providerId);
				return {
					id: providerId,
					name: provider?.name ?? providerId,
					authType: type,
					status: { type, source: "stored credential" },
					subscription: provider?.auth.oauth?.isSubscription === true,
				};
			}).sort(byPreference);
		} catch (error) {
			return host.say(`error: could not read stored sign-ins: ${message(error)}`);
		}
		if (stored.length === 0) {
			return host.say("no stored sign-ins");
		}
		host.show(
			new ProviderSelector({
				mode: "logout",
				options: stored,
				preferred: PREFERRED,
				theme,
				onSelect: async (option) => {
					host.restore();
					try {
						await session.signOut(option.id);
						host.say(option.authType === "oauth" ? `signed out of ${option.name}` : `removed the stored API key for ${option.name}`);
					} catch (error) {
						host.say(`error: could not sign out of ${option.name}: ${message(error)}`);
					}
				},
				onCancel: host.restore,
			}),
		);
	}

	return { login, logout };
}
