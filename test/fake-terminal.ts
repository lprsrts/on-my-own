import type { Terminal } from "@earendil-works/pi-tui";

/** A terminal that draws nowhere and lets the test type. */
export class FakeTerminal implements Terminal {
	type: (data: string) => void = () => {};
	columns = 100;
	rows = 40;
	kittyProtocolActive = false;
	start(onInput: (data: string) => void): void {
		this.type = onInput;
	}
	stop(): void {}
	async drainInput(): Promise<void> {}
	/** Everything drawn, as written. */
	output = "";
	write(data: string): void {
		this.output += data;
	}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	titles: string[] = [];
	setTitle(title: string): void {
		this.titles.push(title);
	}
	setProgress(): void {}
	setProgramStatus(): void {}
}
