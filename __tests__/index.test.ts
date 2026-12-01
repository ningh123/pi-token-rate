/**
 * Integration tests for pi-token-rate: the extension is loaded with a stub
 * ExtensionAPI and driven with synthetic streaming events.
 *
 * Run with:
 *   npm test
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import tokenRate from "../index.ts";
import { visibleWidth } from "../rate-view.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;
type WidgetFactory = (tui: unknown, theme: unknown) => { render(width: number): string[] };
type RegisteredCommand = {
	handler: (args: string, ctx: unknown) => unknown;
	getArgumentCompletions?: (prefix: string) => { value: string; label: string; description?: string }[] | null;
};

interface Harness {
	handlers: Map<string, Handler[]>;
	commands: Map<string, RegisteredCommand>;
	widgets: (WidgetFactory | undefined)[];
	/** Placement passed to the most recent setWidget call. */
	placement: string | undefined;
	notifications: string[];
	appended: { type: string; data: unknown }[];
	/** Session entries returned by getBranch(), seeded by the test. */
	branch: unknown[];
	/** Prefs entries appended by the extension. */
	prefs: { type: string; data: unknown }[];
	/** Requests captured on the pi-subagents RPC channel, oldest first. */
	rpcRequests: { requestId: string; method: string }[];
	/** Requests captured on the pi-subflow RPC channel, oldest first. */
	subflowRequests: { requestId: string; method: string }[];
	ctx: unknown;
	/**
	 * What `ctx.isIdle()` answers: whether pi has an agent run, a compaction, a
	 * branch summary, a retry or queued work in flight. Tests drive it the way pi
	 * would, setting it false for the duration of a summarization call.
	 */
	setIdle(idle: boolean): void;
	emit(event: string, payload?: unknown): Promise<void>;
	/** Deliver an event-bus message the way another extension would. */
	busEmit(channel: string, data?: unknown): void;
	/** Answer the newest cost request the way pi-subagents would. */
	answerCost(report: unknown): void;
	/** Answer the newest request of one method the way pi-subagents would. */
	answerMethod(method: string, data: unknown): void;
	/** Answer the newest status request the way pi-subagents would. */
	answerStatus(data: unknown): void;
	/** Answer the newest pi-subflow request of one method. */
	answerSubflow(method: string, data: unknown): void;
	/** Answer the newest pi-subflow cost request. */
	answerSubflowCost(report: unknown): void;
	command(args?: string): Promise<void>;
	completions(prefix: string): { value: string; label: string; description?: string }[] | null;
	/** Visible text of the installed widget. */
	widgetLines(width?: number): string[];
	/** The first visible widget line. */
	line(width?: number): string;
	/** The styled widget line, escapes included. */
	rawWidgetLines(width?: number): string[];
}

const theme = {
	fg: (color: string, text: string) => `[${color === "accent" ? "1" : "2"}m${text}[0m`,
	style: (text: string) => text,
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function createHarness(
	options: {
		mode?: "tui" | "print";
		events?: boolean;
		liveCoalesceMs?: number;
		liveWatchdogMs?: number;
		childStaleMs?: number;
		childTickMs?: number;
	} = {},
): Harness {
	const handlers = new Map<string, Handler[]>();
	const commands = new Map<string, RegisteredCommand>();
	const widgets: (WidgetFactory | undefined)[] = [];
	const notifications: string[] = [];
	const appended: { type: string; data: unknown }[] = [];
	const branch: unknown[] = [];
	const prefs: { type: string; data: unknown }[] = [];
	const rpcRequests: { requestId: string; method: string }[] = [];
	const subflowRequests: { requestId: string; method: string }[] = [];
	const busHandlers = new Map<string, ((data: unknown) => void)[]>();
	const harness = { placement: undefined as string | undefined };
	const bus =
		options.events === false
			? undefined
			: {
					emit(channel: string, data: unknown) {
						const request = data as { requestId?: string; method?: string };
						if (channel === "subagents:rpc:v1:request" && request?.requestId) {
							rpcRequests.push({ requestId: request.requestId, method: request.method ?? "" });
						}
						if (channel === "pi-subflow:rpc:v1:request" && request?.requestId) {
							subflowRequests.push({ requestId: request.requestId, method: request.method ?? "" });
						}
						for (const handler of busHandlers.get(channel) ?? []) handler(data);
					},
					on(channel: string, handler: (data: unknown) => void) {
						const list = busHandlers.get(channel) ?? [];
						list.push(handler);
						busHandlers.set(channel, list);
						return () => {
							const remaining = busHandlers.get(channel) ?? [];
							const index = remaining.indexOf(handler);
							if (index >= 0) remaining.splice(index, 1);
						};
					},
				};

	const pi = {
		events: bus,
		on(event: string, handler: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		registerCommand(_name: string, cmd: { handler: (args: string, ctx: unknown) => unknown }) {
			commands.set("token-rate", cmd);
		},
		appendEntry(type: string, data: unknown) {
			appended.push({ type, data });
			if (type === "token-rate-prefs") prefs.push({ type, data });
		},
		getSettings: () => ({ compaction: { enabled: true } }),
	};

	const ctx = {
		mode: options.mode ?? "tui",
		thinkingLevel: "high",
		// pi raises its own compaction flag before it emits `session_before_compact`
		// or `session_before_tree`, and lowers it once the call is over, whether it
		// ended in an entry or was cancelled.
		busy: false,
		isIdle: () => !ctx.busy,
		sessionManager: {
			getCwd: () => "/tmp/project",
			getSessionName: () => undefined,
			getEntryCount: () => branch.length,
			getSessionId: () => "session-1",
			getLeafId: () => "leaf-1",
			getEntries: () => branch,
			getBranch: () => branch,
		},
		model: { id: "test-model", provider: "test", reasoning: true, contextWindow: 200_000 },
		modelRegistry: { getProvider: () => undefined },
		getContextUsage: () => ({ tokens: 90_000, contextWindow: 200_000, percent: 45 }),
		ui: {
			theme,
			setWidget(_key: string, factory: WidgetFactory | undefined, options?: { placement?: string }) {
				widgets.push(factory);
				harness.placement = factory === undefined ? undefined : options?.placement;
			},
			notify(message: string) {
				notifications.push(message);
			},
			// The extension owns no other surface: touching the footer or the
			// status row would be a regression, so fail loudly instead.
			setFooter(): never {
				throw new Error("the extension must not replace the built-in footer");
			},
			setStatus(): never {
				throw new Error("the extension must not use the extension status row");
			},
		},
	};

	tokenRate(pi as never, {
		liveCoalesceMs: options.liveCoalesceMs,
		liveWatchdogMs: options.liveWatchdogMs,
		childStaleMs: options.childStaleMs,
		childTickMs: options.childTickMs,
	});

	const tui = { requestRender: () => {} };

	return {
		handlers,
		commands,
		widgets,
		notifications,
		appended,
		branch,
		prefs,
		rpcRequests,
		subflowRequests,
		get placement() {
			return harness.placement;
		},
		setIdle(idle: boolean) {
			ctx.busy = !idle;
		},
		ctx,
		async emit(event: string, payload: unknown = {}) {
			for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
		},
		busEmit(channel: string, data: unknown = {}) {
			bus?.emit(channel, data);
		},
		answerCost(report: unknown) {
			this.answerMethod("cost", report);
		},
		answerMethod(method: string, data: unknown) {
			const request = [...rpcRequests].reverse().find((candidate) => candidate.method === method);
			assert.ok(request, `a ${method} request was sent`);
			bus?.emit(`subagents:rpc:v1:reply:${request.requestId}`, {
				version: 1,
				requestId: request.requestId,
				method,
				success: true,
				data,
			});
		},
		answerStatus(data: unknown) {
			this.answerMethod("status", data);
		},
		answerSubflow(method: string, data: unknown) {
			const request = [...subflowRequests].reverse().find((candidate) => candidate.method === method);
			assert.ok(request, `a pi-subflow ${method} request was sent`);
			// The reply envelope is the one the server sends: no `method` field.
			bus?.emit(`pi-subflow:rpc:v1:reply:${request.requestId}`, {
				version: 1,
				requestId: request.requestId,
				success: true,
				data,
			});
		},
		answerSubflowCost(report: unknown) {
			this.answerSubflow("cost", report);
		},
		async command(args = "") {
			const command = commands.get("token-rate");
			assert.ok(command, "the /token-rate command is registered");
			await command.handler(args, ctx);
		},
		completions(prefix) {
			const command = commands.get("token-rate");
			return command?.getArgumentCompletions?.(prefix) ?? null;
		},
		line(width = 120) {
			return this.widgetLines(width)[0] ?? "";
		},
		rawWidgetLines(width = 120) {
			const factory = widgets[widgets.length - 1];
			if (!factory) return [];
			return factory(tui, theme).render(width);
		},
		widgetLines(width = 120) {
			// biome-ignore lint/suspicious/noControlCharactersInRegex: matching ANSI escapes is the point
			return this.rawWidgetLines(width).map((line) => line.replace(/\[[0-9;]*m/g, ""));
		},
	};
}

/** Stream `deltas` chunks of 40 characters, `stepMs` apart. */
async function stream(harness: Harness, deltas: number, stepMs: number): Promise<void> {
	for (let i = 0; i < deltas; i++) {
		await harness.emit("message_update", {
			message: { role: "assistant" },
			assistantMessageEvent: { type: "text_delta", delta: "x".repeat(40) },
		});
		if (i < deltas - 1) await sleep(stepMs);
	}
}

/** One measured assistant message with 400 reported output tokens. */
function completedMessage(output = 400) {
	return { message: { role: "assistant", usage: { output }, stopReason: "stop" } };
}

/** The rate segment of a widget line, `~` marker included. */
function rateOf(line: string): string {
	return /~?[\d.]+[kMG]? tok\/s/.exec(line)?.[0] ?? "";
}

/** A cost report shaped like pi-subagents', with `output` tokens per child. */
function costReport(output: number, count = 2, unresolved = 0) {
	return {
		version: 1,
		parent: { input: 1000, output: 400, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
		children: Array.from({ length: count }, () => ({
			label: "Child",
			usage: { input: 10, output, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
		})),
		childTotal: { input: 10 * count, output: output * count, cacheRead: 0, cacheWrite: 0, cost: 0, turns: count },
		total: { input: 1010, output: 400 + output * count, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 + count },
		unresolvedAsyncChildren: unresolved,
	};
}

/** A session with one measured reply, ready for a child accounting report. */
async function startedHarness(
	timing: { liveCoalesceMs?: number; liveWatchdogMs?: number; childStaleMs?: number; childTickMs?: number } = {},
): Promise<Harness> {
	const harness = createHarness(timing);
	await harness.emit("session_start", { reason: "startup" });
	await harness.emit("turn_start", {});
	await harness.emit("message_start", { message: { role: "assistant" } });
	await stream(harness, 10, 5);
	await harness.emit("message_end", completedMessage(400));
	return harness;
}

describe("the widget line", () => {
	it("is installed by default and shows the live rate", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		assert.equal(typeof harness.widgets.at(-1), "function", "the widget is installed");
		assert.match(harness.widgetLines()[0] ?? "", /0 tok\/s/, "shows a placeholder rate before any output");

		await harness.emit("message_start", { message: { role: "assistant" } });
		// Long enough for at least one bar to close: the default bar is two seconds.
		await stream(harness, 40, 60);
		const line = harness.widgetLines()[0] ?? "";
		assert.match(line, /⚡/, line);
		assert.match(line, /tok\/s/, line);
		assert.match(line, /[▁▂▃▄▅▆▇█]/, "a trace is drawn");
	});

	it("carries the session peak, mean time to first token, and totals", async () => {
		const harness = createHarness();
		harness.branch.push({
			type: "custom",
			customType: "token-rate",
			data: { tokens: 9000, elapsedMs: 1000, ttftMs: 640, exact: true },
		});
		await harness.emit("session_start", { reason: "startup" });
		await harness.emit("turn_start", {});
		await sleep(20);
		await harness.emit("message_start", { message: { role: "assistant" } });
		await stream(harness, 20, 10);
		await harness.emit("message_end", completedMessage());

		const line = harness.widgetLines(120)[0] ?? "";
		assert.match(line, /peak 9\.0k tok\/s/, line);
		assert.match(line, /ttft \d/, line);
		assert.match(line, /avg \d/, line);
		assert.match(line, /tok\b/, line);
	});

	it("survives messages and tool calls", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		await harness.emit("message_start", { message: { role: "assistant" } });
		await stream(harness, 40, 30);
		await harness.emit("message_end", completedMessage());
		const afterMessage = harness.widgetLines()[0] ?? "";
		assert.match(afterMessage, /tok\/s/, afterMessage);

		// A tool call produces no output tokens: the trace holds, the number
		// decays smoothly, and the widget stays.
		await harness.emit("tool_execution_start", { toolCallId: "1", toolName: "bash", args: {} });
		await sleep(200);
		await harness.emit("tool_execution_end", { toolCallId: "1", toolName: "bash", result: {}, isError: false });
		const duringTool = harness.widgetLines()[0] ?? "";
		assert.ok(duringTool.length > 0, "the widget is still installed");
		assert.match(duringTool, /tok\/s/, duringTool);
		assert.match(duringTool, /[▁▂▃▄▅▆▇█]/, "the trace is still drawn");
	});

	it("adapts to the terminal width", async () => {
		const harness = createHarness();
		harness.branch.push({
			type: "custom",
			customType: "token-rate",
			data: { tokens: 9000, elapsedMs: 1000, ttftMs: 640, ttftFrom: "turn", exact: true },
		});
		await harness.emit("session_start", { reason: "startup" });
		await harness.emit("message_start", { message: { role: "assistant" } });
		await stream(harness, 40, 10);

		// Nothing runs over the width at any size, counting the icon's extra column.
		for (const width of [120, 100, 80, 60, 46, 30, 20, 12]) {
			for (const line of harness.rawWidgetLines(width)) {
				assert.ok(visibleWidth(line) + 1 <= width, `${JSON.stringify(line)} at ${width}`);
			}
		}
		assert.match(harness.widgetLines(120)[0] ?? "", /ttft/, "a wide terminal shows the details");
		// Details are given up before the trace is squeezed, and the headline is
		// never given up at all.
		const narrow = harness.widgetLines(30)[0] ?? "";
		assert.doesNotMatch(narrow, /ttft/, narrow);
		assert.match(narrow, /tok\/s/, narrow);
		assert.deepEqual(harness.widgetLines(11), [], "a tiny terminal gets no line at all");
	});

	it("shortens the trace before the numbers", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		await harness.emit("message_start", { message: { role: "assistant" } });
		await stream(harness, 60, 20);

		const wide = harness.widgetLines(120)[0] ?? "";
		const tight = harness.widgetLines(40)[0] ?? "";
		assert.ok(visibleWidth(wide) <= 120);
		assert.ok(visibleWidth(tight) <= 40);
		assert.match(tight, /tok\/s/, "the headline number is never truncated away");
	});
});

describe("session-wide statistics", () => {
	it("includes records stored earlier in the session", async () => {
		const harness = createHarness();
		harness.branch.push(
			{
				type: "custom",
				customType: "token-rate",
				data: { tokens: 1000, elapsedMs: 10_000, ttftMs: 600, ttftFrom: "turn", exact: true },
			},
			{
				type: "custom",
				customType: "token-rate",
				data: { tokens: 500, elapsedMs: 5_000, ttftMs: 400, ttftFrom: "turn", exact: true },
			},
		);
		await harness.emit("session_start", { reason: "startup" });
		await harness.command("stats");

		const summary = harness.notifications.at(-1) ?? "";
		assert.match(summary, /2 messages/, summary);
		assert.match(summary, /output {2}1\.5k tok\s+2 messages/, summary);
		assert.match(summary, /throughput {2}100 tok\/s\s+session average/, summary);
		assert.match(summary, /first token {2}0\.5s\s+2 of 2 messages timed/, summary);
	});

	it("survives legacy records with an unusable window", async () => {
		const harness = createHarness();
		harness.branch.push(
			// Written by an older version of the extension: a wall-clock span.
			{ type: "custom", customType: "token-rate", data: { tokens: 53, elapsedMs: 1, ttftMs: 0, exact: true } },
			{ type: "custom", customType: "token-rate", data: { tokens: 600, elapsedMs: 3000, ttftMs: 40, exact: true } },
			{ type: "custom", customType: "token-rate", data: { tokens: 1200, elapsedMs: 3000, ttftMs: 40, exact: true } },
		);
		await harness.emit("session_start", { reason: "startup" });
		const line = harness.widgetLines(120)[0] ?? "";
		assert.doesNotMatch(line, /53\.0k/, `legacy record leaked into the peak: ${line}`);
		assert.match(line, /peak 400 tok\/s/, line);
		// The session average equals the headline while idle, so it is not repeated.
		assert.doesNotMatch(line, /avg/, line);

		await harness.command("stats");
		const summary = harness.notifications.at(-1) ?? "";
		assert.match(summary, /1 message arrived faster than a frame/, summary);
	});

	it("stores each measured message in the session", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		await harness.emit("turn_start", {});
		// The wait has to be more than a millisecond for it to be a measurement.
		await sleep(20);
		await harness.emit("message_start", { message: { role: "assistant" } });
		await stream(harness, 20, 10);
		await harness.emit("message_end", completedMessage(512));

		assert.equal(harness.appended.length, 1);
		assert.equal(harness.appended[0].type, "token-rate");
		const data = harness.appended[0].data as { tokens: number; exact: boolean; ttftMs?: number };
		assert.equal(data.tokens, 512, "the provider-reported total is stored");
		assert.equal(data.exact, true);
		assert.ok(typeof data.ttftMs === "number" && data.ttftMs < 60_000, `a wait from the turn start: ${data.ttftMs}`);
	});

	it("reports no time to first token when the turn start was never seen", async () => {
		// The extension can be loaded in the middle of a turn, in which case there
		// is no reference to measure the wait from. Measuring from the epoch would
		// store the clock, not a wait.
		const harness = createHarness();
		await harness.emit("session_start", { reason: "resume" });
		await harness.emit("message_start", { message: { role: "assistant" } });
		await stream(harness, 20, 10);
		await harness.emit("message_end", completedMessage(512));

		const data = harness.appended.at(-1)?.data as { ttftMs?: number } | undefined;
		assert.equal(data?.ttftMs, undefined, "an unknown wait, not a wrong one");
		await harness.command("stats");
		assert.doesNotMatch(harness.notifications.at(-1) ?? "", /first token/);
	});

	it("keeps the message in flight when the resolution changes mid-stream", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		await harness.emit("message_start", { message: { role: "assistant" } });
		await stream(harness, 20, 10);
		await harness.command("tick 2s");
		await stream(harness, 20, 10);
		await harness.emit("message_end", completedMessage(700));

		const data = harness.appended.find((entry) => entry.type === "token-rate")?.data as { tokens?: number } | undefined;
		assert.equal(data?.tokens, 700, "the tokens the model already produced are not dropped");
	});

	it("ignores malformed and foreign stored records", async () => {
		const harness = createHarness();
		harness.branch.push(
			{ type: "custom", customType: "token-rate", data: { tokens: "many", elapsedMs: 10 } },
			{ type: "custom", customType: "other-extension", data: { tokens: 1, elapsedMs: 1 } },
			{ type: "custom", customType: "token-rate", data: { tokens: 100, elapsedMs: 1000, exact: true } },
		);
		await harness.emit("session_start", { reason: "startup" });
		await harness.command("stats");
		assert.match(harness.notifications.at(-1) ?? "", /output {2}100 tok\s+1 message/);
	});

	it("resets the live statistics on request", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		await harness.emit("message_start", { message: { role: "assistant" } });
		await stream(harness, 20, 10);
		await harness.emit("message_end", completedMessage());
		await harness.command("reset");
		await harness.command("stats");
		assert.match(harness.notifications.at(-1) ?? "", /no output measured/);
	});

	it("keeps the configured trace resolution across a reset", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		await harness.command("tick 250ms");
		await harness.command("window 8s");
		await harness.command("reset");
		await harness.command("help");
		assert.match(harness.notifications.at(-1) ?? "", /trace {4}32 bars of 250ms \(8s\)/);
	});
});

describe("lifecycle and commands", () => {
	it("ignores non-assistant messages", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		await harness.emit("message_start", { message: { role: "user" } });
		await harness.emit("message_update", {
			message: { role: "user" },
			assistantMessageEvent: { type: "text_delta", delta: "hello" },
		});
		await harness.emit("message_end", { message: { role: "user" } });
		assert.equal(harness.appended.length, 0);
		assert.match(harness.widgetLines()[0] ?? "", /·/, "the widget shows a placeholder trace");
	});

	it("touches nothing outside TUI mode", async () => {
		const harness = createHarness({ mode: "print" });
		await harness.emit("session_start", { reason: "startup" });
		await harness.emit("message_start", { message: { role: "assistant" } });
		await harness.emit("message_update", {
			message: { role: "assistant" },
			assistantMessageEvent: { type: "text_delta", delta: "hello" },
		});
		await harness.emit("message_end", completedMessage());
		assert.equal(harness.widgets.length, 0);
	});

	it("measures a summarization with no line to show it on", async () => {
		// The claim that a call is running is a display concern, so it must not be
		// what decides whether the call is recorded: headless, nothing reconciles it
		// against pi, and the usage that arrives with the terminal event still counts.
		const harness = createHarness({ mode: "print" });
		await harness.emit("session_start", { reason: "startup" });
		harness.setIdle(false);
		await harness.emit("session_before_compact", { reason: "manual", signal: new AbortController().signal });
		harness.setIdle(true);
		await harness.emit("session_compact", {
			reason: "manual",
			compactionEntry: { type: "compaction", usage: { output: 2400 } },
		});
		assert.deepEqual(
			harness.appended.map((entry) => entry.type),
			["token-rate"],
			"the record is written even with no widget to reconcile against",
		);
		assert.equal(harness.widgets.length, 0);
	});

	// pi replaces the whole argument text with the chosen value, so the value has
	// to be the complete text, not just the last word.
	const applyTab = (harness: Harness, line: string): string | null => {
		const spaceIndex = line.indexOf(" ");
		if (spaceIndex === -1) throw new Error("the command name must be followed by an argument");
		const argumentText = line.slice(spaceIndex + 1);
		const items = harness.completions(argumentText);
		if (!items || items.length === 0) return null;
		return line.slice(0, line.length - argumentText.length) + (items[0].value ?? "");
	};

	it("completes a subcommand into a runnable command line", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		assert.equal(applyTab(harness, "/token-rate "), "/token-rate on");
		assert.equal(applyTab(harness, "/token-rate po"), "/token-rate position ");
		assert.equal(applyTab(harness, "/token-rate stats"), "/token-rate stats");
	});

	it("keeps the subcommand when completing its argument", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		// "position b" must not collapse to "below".
		assert.equal(applyTab(harness, "/token-rate position "), "/token-rate position above");
		assert.equal(applyTab(harness, "/token-rate position b"), "/token-rate position below");
		assert.equal(applyTab(harness, "/token-rate detail c"), "/token-rate detail compact");
		assert.equal(applyTab(harness, "/token-rate tick 2"), "/token-rate tick 2s");
		assert.equal(applyTab(harness, "/token-rate window 6"), "/token-rate window 60s");
	});

	it("offers nothing for an argument that matches nothing", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		assert.equal(applyTab(harness, "/token-rate zzz"), null);
		assert.equal(applyTab(harness, "/token-rate position sideways"), null);
	});

	it("offers completions for subcommands and their arguments", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });

		// Subcommands that take an argument carry a trailing space, so the next Tab
		// completes that argument instead of repeating the subcommand.
		const actions = harness.completions("")?.map((item) => item.value) ?? [];
		assert.deepEqual(actions, ["on", "off", "position ", "detail ", "tick ", "window ", "stats", "reset", "help"]);
		assert.match(harness.completions("")?.[0]?.description ?? "", /show the line/);

		// A partial word filters the subcommands.
		assert.deepEqual(
			harness.completions("de")?.map((item) => item.value),
			["detail "],
		);
		// The second word completes the arguments of the subcommand before it. The
		// values carry the subcommand, because pi replaces the whole argument text.
		assert.deepEqual(
			harness.completions("position ")?.map((item) => item.value),
			["position above", "position below"],
		);
		assert.deepEqual(
			harness.completions("detail c")?.map((item) => item.value),
			["detail compact"],
		);
		// Nothing to offer yields null, so pi shows no suggestion list.
		assert.equal(harness.completions("zzz"), null);
		assert.equal(harness.completions("position middle"), null);
	});

	it("times a compaction from the provider's reported usage", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		await stream(harness, 20, 10);

		harness.setIdle(false);
		await harness.emit("session_before_compact", {
			reason: "manual",
			preparation: {},
			branchEntries: [],
			willRetry: false,
			signal: new AbortController().signal,
		});
		assert.match(harness.line(), /^⚡ ░ summarizing /, "the wait is shown, not a rate that cannot be measured");

		harness.setIdle(true);
		await harness.emit("session_compact", {
			reason: "manual",
			fromExtension: false,
			willRetry: false,
			compactionEntry: {
				type: "compaction",
				usage: {
					input: 10,
					output: 900,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 910,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		});
		const persisted = harness.appended.filter((entry) => entry.type === "token-rate").at(-1)?.data as
			| { kind?: string; tokens: number }
			| undefined;
		assert.equal(persisted?.kind, "compaction");
		assert.equal(persisted?.tokens, 900, "provider-reported, so exact");

		await harness.command("stats");
		assert.match(harness.notifications.at(-1) ?? "", /summaries\s+900 tok\s+1 call/);
	});

	it("records nothing when a compaction fails", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		harness.setIdle(false);
		await harness.emit("session_before_compact", {
			reason: "manual",
			preparation: {},
			branchEntries: [],
			willRetry: false,
			signal: new AbortController().signal,
		});
		harness.setIdle(true);
		await harness.emit("session_compact_failed", { reason: "manual", aborted: true, willRetry: false, fromExtension: false });
		assert.equal(harness.appended.filter((entry) => entry.type === "token-rate").length, 0);
		assert.match(harness.line(), /^⚡ /, "back to idle, with no leftover compaction state");
		assert.doesNotMatch(harness.line(), /summarizing/);
	});

	it("keeps repeated compactions out of the session rates", async () => {
		// Two replies at 200 and 180 tok/s around two summaries measured end to
		// end: 3k tokens in 40s (75 tok/s) and 3k in 9s (333 tok/s). Read back from
		// the session, so this is what a resumed or reloaded session is looking at.
		const harness = createHarness();
		harness.branch.push(
			{
				type: "custom",
				customType: "token-rate",
				data: { tokens: 400, elapsedMs: 2000, ttftMs: 600, ttftFrom: "turn", exact: true },
			},
			{ type: "custom", customType: "token-rate", data: { tokens: 3000, elapsedMs: 40_000, kind: "compaction", exact: true } },
			{ type: "custom", customType: "token-rate", data: { tokens: 3000, elapsedMs: 9000, kind: "compaction", exact: true } },
			{
				type: "custom",
				customType: "token-rate",
				data: { tokens: 900, elapsedMs: 5000, ttftMs: 800, ttftFrom: "turn", exact: true },
			},
		);
		await harness.emit("session_start", { reason: "resume" });

		const line = harness.line();
		assert.match(line, /peak 200 tok\/s/, `a summary held the peak: ${line}`);
		assert.doesNotMatch(line, /75 tok\/s|333 tok\/s/, `a summary reached the line: ${line}`);

		await harness.command("stats");
		const summary = harness.notifications.at(-1) ?? "";
		assert.match(summary, /output {2}7\.3k tok\s+2 messages/, summary);
		assert.match(summary, /throughput {2}186 tok\/s\s+session average · now \S+ tok\/s · peak 200 tok\/s/, summary);
		assert.match(summary, /spread\s+180 … 200 tok\/s\s+median 190 tok\/s/, summary);
		assert.match(summary, /first token\s+0\.7s\s+2 of 2 messages timed/, summary);
		assert.match(summary, /summaries\s+6\.0k tok\s+2 calls · 49\.0s end to end/, summary);
		assert.match(summary, /summarization is timed end to end/, summary);
	});

	it("records every compaction of a session separately", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		for (const tokens of [900, 1500]) {
			harness.setIdle(false);
			await harness.emit("session_before_compact", {
				reason: "threshold",
				preparation: {},
				branchEntries: [],
				willRetry: false,
				signal: new AbortController().signal,
			});
			await sleep(20);
			harness.setIdle(true);
			await harness.emit("session_compact", {
				reason: "threshold",
				fromExtension: false,
				willRetry: false,
				compactionEntry: { type: "compaction", usage: { output: tokens } },
			});
		}
		const records = harness.appended
			.filter((entry) => entry.type === "token-rate")
			.map((entry) => entry.data as { kind?: string; tokens: number });
		assert.deepEqual(
			records.map((record) => [record.kind, record.tokens]),
			[
				["compaction", 900],
				["compaction", 1500],
			],
			"one record per call, and the second call is not folded into the first",
		);
		await harness.command("stats");
		assert.match(harness.notifications.at(-1) ?? "", /summaries\s+2\.4k tok\s+2 calls/);
	});

	it("times a branch summary the way it times a compaction", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });

		// A navigation that asks for no summary never calls the model, so it must
		// not open a call: the line would claim to be waiting on an instant.
		await harness.emit("session_before_tree", { preparation: { userWantsSummary: false } });
		await harness.emit("session_tree", { newLeafId: "leaf-2", oldLeafId: "leaf-1" });
		assert.doesNotMatch(harness.line(), /summarizing/);
		assert.equal(harness.appended.filter((entry) => entry.type === "token-rate").length, 0);

		harness.setIdle(false);
		await harness.emit("session_before_tree", { preparation: { userWantsSummary: true, entriesToSummarize: [{}] } });
		assert.match(harness.line(), /^⚡ ░ summarizing /);
		harness.setIdle(true);
		await harness.emit("session_tree", {
			newLeafId: "leaf-2",
			oldLeafId: "leaf-1",
			summaryEntry: { type: "branch_summary", usage: { output: 1800 } },
		});

		const persisted = harness.appended.filter((entry) => entry.type === "token-rate").at(-1)?.data as
			| { kind?: string; tokens: number }
			| undefined;
		assert.equal(persisted?.kind, "branch-summary");
		assert.equal(persisted?.tokens, 1800);
		assert.doesNotMatch(harness.line(), /summarizing/, "the call is over");

		await harness.command("stats");
		assert.match(harness.notifications.at(-1) ?? "", /summaries\s+1\.8k tok\s+1 call/);
	});

	it("stops waiting on a branch summary that pi aborted", async () => {
		// pi emits no terminal event for an aborted summary: `navigateTree` returns
		// without `session_tree`. The line has to notice on its own, or it waits on
		// a call that ended until the next turn arrives.
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		harness.setIdle(false);
		await harness.emit("session_before_tree", { preparation: { userWantsSummary: true, entriesToSummarize: [{}] } });
		assert.match(harness.line(), /^⚡ ░ summarizing /);

		harness.setIdle(true);
		assert.match(harness.line(), /^⚡ /, "pi has nothing running, so neither does the line");
		assert.doesNotMatch(harness.line(), /summarizing/);
		assert.equal(harness.appended.filter((entry) => entry.type === "token-rate").length, 0, "an abort produces nothing");
	});

	it("keeps a buffered reply buffered across a reload", async () => {
		// The record is held out of the peak and the average for being a transport
		// window rather than a generation one, and that has to survive a reload: a
		// record that reappears as an ordinary one brings back the peak it was
		// withheld from, with no caveat attached to it.
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		await harness.emit("turn_start", {});
		await harness.emit("message_start", { message: { role: "assistant" } });
		// The first delta already carries more than a frame's worth of tokens.
		await harness.emit("message_update", {
			message: { role: "assistant" },
			assistantMessageEvent: { type: "text_delta", delta: "x".repeat(800) },
		});
		for (let i = 0; i < 40; i++) {
			await harness.emit("message_update", {
				message: { role: "assistant" },
				assistantMessageEvent: { type: "text_delta", delta: "x".repeat(32) },
			});
			await sleep(10);
		}
		await harness.emit("message_end", completedMessage(450));
		const stored = harness.appended.at(-1)?.data as { frontLoadedFirstChunk?: boolean };
		assert.equal(stored.frontLoadedFirstChunk, true, "the flag has to be written to be read back");

		harness.branch.push(
			{
				type: "custom",
				customType: "token-rate",
				data: { tokens: 100, elapsedMs: 500, ttftFrom: "turn", ttftMs: 40, exact: true },
			},
			{ type: "custom", customType: "token-rate", data: harness.appended.at(-1)?.data },
		);
		await harness.emit("session_start", { reason: "reload" });
		await harness.command("stats");
		const summary = harness.notifications.at(-1) ?? "";
		assert.match(summary, /1 message front-loaded the first chunk/, summary);
		assert.match(summary, /throughput {2}200 tok\/s\s+session average · now \S+ tok\/s · peak 200 tok\/s/, summary);
		assert.doesNotMatch(summary, /measure the delivery of a buffer/, `a normal reply was measurable: ${summary}`);
	});

	it("defaults to a two-second tick over a thirty-two-second window", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		await harness.emit("message_start", { message: { role: "assistant" } });
		await stream(harness, 20, 10);
		await harness.command("stats");
		assert.match(harness.notifications.at(-1) ?? "", /16 bars · 2\.0s each · 32\.0s span/);
	});

	it("changes the tick and the window", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		await harness.command("tick 250ms");
		await harness.command("window 8s");
		await harness.command("stats");
		assert.match(harness.notifications.at(-1) ?? "", /32 bars · 0\.3s each · 8\.0s span/);

		await harness.command("tick 2s");
		await harness.command("window 60s");
		await harness.command("stats");
		assert.match(harness.notifications.at(-1) ?? "", /30 bars · 2\.0s each · 1m00s span/);

		await harness.command("tick 3s");
		assert.match(harness.notifications.at(-1) ?? "", /Usage: \/token-rate tick/);
	});

	it("moves the line above or below the editor", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		assert.equal(harness.placement, "aboveEditor", "above the editor by default");

		await harness.command("position below");
		assert.equal(harness.placement, "belowEditor");
		assert.match(harness.notifications.at(-1) ?? "", /below the editor/);

		await harness.command("position above");
		assert.equal(harness.placement, "aboveEditor");

		await harness.command("position sideways");
		assert.match(harness.notifications.at(-1) ?? "", /Usage: \/token-rate position \[above\]\|below/);
		assert.equal(harness.placement, "aboveEditor", "an invalid value changes nothing");
	});

	it("changes how much detail the line shows", async () => {
		const harness = createHarness();
		harness.branch.push({
			type: "custom",
			customType: "token-rate",
			data: { tokens: 900, elapsedMs: 1000, ttftMs: 640, ttftFrom: "turn", exact: true },
		});
		await harness.emit("session_start", { reason: "startup" });
		await harness.emit("turn_start", {});
		await sleep(20);
		await harness.emit("message_start", { message: { role: "assistant" } });
		await stream(harness, 20, 10);

		// While a message is in flight the session aggregates are off the line
		// whatever the level, so the progress and the wait are all there is.
		const full = harness.widgetLines(140)[0] ?? "";
		assert.match(full, / · 0\.2s 200 tok · ttft /, full);
		assert.doesNotMatch(full, /avg |peak /, full);
		await harness.emit("message_end", completedMessage(900));
		assert.match(harness.widgetLines(140)[0] ?? "", /avg 900 tok\/s/, "full detail adds the session peak");

		await harness.command("detail compact");
		const compact = harness.widgetLines(140)[0] ?? "";
		assert.match(compact, /ttft .* · avg 900 tok\/s/, compact);
		assert.doesNotMatch(compact, /peak /, "the peak is the last detail to be given up");

		await harness.command("detail minimal");
		const minimal = harness.widgetLines(140)[0] ?? "";
		assert.match(minimal, /ttft /, "the most important detail is the one that stays");
		assert.doesNotMatch(minimal, /avg |peak /, minimal);
		assert.match(harness.notifications.at(-1) ?? "", /detail minimal/);

		await harness.command("detail full");
		assert.match(harness.widgetLines(140)[0] ?? "", /peak /);
		await harness.command("detail loud");
		assert.match(harness.notifications.at(-1) ?? "", /Usage: \/token-rate detail/);
	});

	it("remembers the preferences across a reload in the same session", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		await harness.command("position below");
		await harness.command("detail minimal");
		await harness.command("tick 500ms");
		assert.equal(harness.prefs.length, 3, "one stored entry per change");

		// A reload replays the session, so the stored entries are visible again.
		harness.branch.push(...harness.prefs.map((entry) => ({ type: "custom", customType: entry.type, data: entry.data })));
		await harness.emit("session_start", { reason: "reload" });
		assert.equal(harness.placement, "belowEditor", "the position survived");
		assert.equal(typeof harness.widgets.at(-1), "function", "still enabled");
		await harness.command("help");
		// The stored resolution has to reach the model, not just the preferences.
		assert.match(harness.notifications.at(-1) ?? "", /trace {4}64 bars of 500ms \(32s\)/);
	});

	it("confirms a setting change while the display is off, and says how to get it back", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		await harness.command("off");
		await harness.command("position below");

		const reply = harness.notifications.at(-1) ?? "";
		assert.match(reply, /^Position: below the editor/, reply);
		assert.match(reply, /display is off, \/token-rate on to show it/, reply);
		assert.match(reply, /below the editor · detail full · 16 bars of 2s \(32s\)/, reply);
		assert.equal(harness.widgets.at(-1), undefined, "the line stays hidden until it is asked for");

		await harness.command("on");
		assert.match(harness.notifications.at(-1) ?? "", /^Token rate on\n/);
		assert.notEqual(harness.widgets.at(-1), undefined, "and it comes back with one command");
	});

	it("keeps measuring while the display is off", async () => {
		// Otherwise switching the line off punches a silent hole in the session
		// statistics, and nothing in the report would say so.
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		await harness.command("off");
		await harness.emit("message_start", { message: { role: "assistant" } });
		await stream(harness, 20, 10);
		await harness.emit("message_end", completedMessage(512));

		const record = harness.appended.find((entry) => entry.type === "token-rate");
		assert.ok(record, "the message is still measured");
		assert.equal((record.data as { tokens: number }).tokens, 512);

		await harness.command("stats");
		const summary = harness.notifications.at(-1) ?? "";
		assert.match(summary, /output {2}512 tok\s+1 message/, summary);
		assert.match(summary, /throughput {2}\d+ tok\/s/, summary);
	});

	it("remembers being switched off", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		await harness.command("off");
		harness.branch.push(...harness.prefs.map((entry) => ({ type: "custom", customType: entry.type, data: entry.data })));
		await harness.emit("session_start", { reason: "reload" });
		assert.equal(harness.widgets.at(-1), undefined, "still off after the reload");
	});

	it("explains an unknown option instead of dumping a usage string", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		await harness.command("bogus");
		assert.equal(harness.notifications.at(-1), 'Unknown option "bogus". Run /token-rate help for the list.');
	});

	it("lists every option on request", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		await harness.command("help");
		const help = harness.notifications.at(-1) ?? "";
		for (const action of ["on", "off", "position", "detail", "stats", "reset", "help"]) {
			assert.match(help, new RegExp(action), help);
		}
		assert.match(help, /detail full/, "the current state is on the first line");
	});

	it("toggles the widget", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		await harness.command("off");
		assert.equal(harness.widgets.at(-1), undefined, "the widget is removed");
		await harness.command("on");
		assert.equal(typeof harness.widgets.at(-1), "function", "the widget is back");
		await harness.command();
		assert.equal(harness.widgets.at(-1), undefined, "a bare argument toggles");
	});

	it("rebuilds the widget when the session is replaced", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		const before = harness.widgets.length;
		await harness.emit("session_start", { reason: "switch" });
		assert.equal(harness.widgets.length, before + 1);
		assert.equal(typeof harness.widgets.at(-1), "function");
	});

	it("marks the default in the help, the usage line, and the completions", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });

		// The default is read from the defaults themselves, so the help cannot claim
		// one thing while the code uses another.
		await harness.command("help");
		const help = harness.notifications.at(-1) ?? "";
		for (const [option, marked] of [
			["position", "\\[above\\]|below"],
			["detail", "minimal|compact|\\[full\\]"],
			["tick", "250ms|500ms|1s|\\[2s\\]"],
			["window", "8s|16s|\\[32s\\]|60s"],
		]) {
			assert.match(help, new RegExp(`^ {2}${option} {2}${marked} —`, "m"), `${option} does not name its default:\n${help}`);
		}

		await harness.command("position sideways");
		assert.match(harness.notifications.at(-1) ?? "", /Usage: \/token-rate position \[above\]\|below/);

		// The completion list says which value needs no argument.
		const completions = harness.completions("position ") ?? [];
		assert.equal(completions.find((item) => item.label === "above")?.description, "default");
		assert.equal(completions.find((item) => item.label === "below")?.description, undefined);
		const ticks = harness.completions("tick ") ?? [];
		assert.equal(ticks.find((item) => item.label === "2s")?.description, "default");
		assert.equal(ticks.find((item) => item.label === "1s")?.description, undefined);
	});

	it("lists every option with the current state", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		await harness.command("position below");
		await harness.command("help");
		const help = harness.notifications.at(-1) ?? "";
		for (const action of ["on", "off", "position", "detail", "tick", "window", "stats", "reset", "help"]) {
			assert.match(help, new RegExp(`^  ${action}\\s`, "m"), `${action} is missing from the help:\n${help}`);
		}
		assert.match(help, /state {4}on · below the editor · detail full/, help);
		assert.match(help, /trace {4}16 bars of 2s \(32s\)/, help);
		assert.match(help, /usage {4}\/token-rate \[option\] \[value\]/, help);
		// The name column must clear the longest option name.
		assert.match(help, /^ {2}position {2}\[above\]\|below/m, help);
	});

	it("hides the readings from the help while the line is off", async () => {
		const harness = createHarness();
		await harness.emit("session_start", { reason: "startup" });
		await harness.command("off");
		await harness.command("help");
		const help = harness.notifications.at(-1) ?? "";
		assert.match(help, /state {4}off/, help);
		assert.doesNotMatch(help, /live ·/, help);
	});
});

describe("subagent children", () => {
	it("asks pi-subagents for the accounting at startup and every turn boundary", async () => {
		const harness = await startedHarness();
		// session_start asked once already, ready re-asks even though that first
		// request is still out — it was asked of a bridge that was not there to
		// answer — and a settled turn asks again: the contract says turn
		// boundaries, never a timer.
		assert.equal(harness.rpcRequests.length, 1);
		assert.equal(harness.rpcRequests[0].method, "cost");
		harness.busEmit("subagents:rpc:v1:ready", { capabilities: { cost: { version: 1 } } });
		assert.equal(harness.rpcRequests.length, 2);
		// A request already out is not stacked by the next boundary: the walk is
		// in flight, and its reply or its timeout closes it.
		await harness.emit("agent_settled", {});
		assert.equal(harness.rpcRequests.length, 2);
		harness.answerCost({
			version: 1,
			parent: { input: 1000, output: 400, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
			children: [],
			childTotal: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
			total: { input: 1000, output: 400, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
			unresolvedAsyncChildren: 0,
		});
		await harness.emit("agent_settled", {});
		assert.equal(harness.rpcRequests.length, 3);
	});

	it("shows cumulative child output on its own segment and row", async () => {
		const harness = await startedHarness();
		harness.busEmit("subagents:rpc:v1:ready", {});
		harness.answerCost(costReport(17_000, 2));

		const line = harness.line(120);
		assert.match(line, /sub 34k tok/, line);
		// The headline and the session rates still describe the parent alone.
		assert.match(line, /400 tok/, line);

		await harness.command("stats");
		const summary = harness.notifications.at(-1) ?? "";
		assert.match(
			summary,
			/children {2}34k tok\s+2 subagents · parallel output, absent from the average, the peak and the spread/,
			summary,
		);
		assert.match(summary, /the growth of a running child moves the line's rate and its trace at each of its turns/, summary);
		// The parent's own rows are untouched by the child tokens.
		assert.match(summary, /output {2}400 tok\s+1 message/, summary);
	});

	it("marks the child output as a lower bound when a run could not be read", async () => {
		const harness = await startedHarness();
		harness.busEmit("subagents:rpc:v1:ready", {});
		harness.answerCost(costReport(17_000, 2, 1));

		assert.match(harness.line(120), /sub 34k\+ tok/, harness.line(120));
		await harness.command("stats");
		const summary = harness.notifications.at(-1) ?? "";
		assert.match(summary, /lower bound/, summary);
	});

	it("shows nothing when no child ran, and ignores failed replies", async () => {
		const harness = await startedHarness();
		harness.busEmit("subagents:rpc:v1:ready", {});
		harness.answerCost({
			version: 1,
			parent: { input: 1000, output: 400, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
			children: [],
			childTotal: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
			total: { input: 1000, output: 400, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
			unresolvedAsyncChildren: 0,
		});
		assert.doesNotMatch(harness.line(120), /sub /, harness.line(120));

		// A reply that failed, or data that cannot be identified, changes nothing.
		const request = harness.rpcRequests[harness.rpcRequests.length - 1];
		harness.busEmit(`subagents:rpc:v1:reply:${request.requestId}`, {
			version: 1,
			requestId: request.requestId,
			method: "cost",
			success: false,
			error: { code: "execution_failed", message: "no artifacts" },
		});
		await harness.emit("agent_settled", {});
		harness.busEmit("subagents:rpc:v1:ready", {});
		harness.answerCost({ childTotal: { output: "many" } });
		assert.doesNotMatch(harness.line(120), /sub /, harness.line(120));
	});

	it("keeps the segment while the parent streams, because children run in parallel", async () => {
		const harness = await startedHarness();
		harness.busEmit("subagents:rpc:v1:ready", {});
		harness.answerCost(costReport(17_000, 2));
		await harness.emit("turn_start", {});
		await harness.emit("message_start", { message: { role: "assistant" } });
		await stream(harness, 4, 5);

		const line = harness.line(120);
		assert.match(line, /tok\/s/, line);
		assert.match(line, /sub 34k tok/, line);
	});

	it("works without an event bus, as an older pi host would present itself", async () => {
		const harness = createHarness({ events: false });
		await harness.emit("session_start", { reason: "startup" });
		await harness.emit("agent_settled", {});
		assert.equal(harness.rpcRequests.length, 0);
		await harness.emit("session_shutdown", {});
	});

	/** A fleet view with one running child, the shape a status reply carries. */
	function fleetView(output: number, active = 1, omitted = 0): unknown {
		return {
			version: 1,
			entries: [{ key: "fleet-1", agent: "worker", startedAt: 1, tokens: { input: 100, output, total: 100 + output } }],
			totalActive: active,
			omitted,
		};
	}

	it("shows live child output while a run is in progress", async () => {
		const harness = await startedHarness();
		// An async launch announces itself; the live read that follows draws the
		// child's tokens before any turn boundary has reported them.
		harness.busEmit("subagent:async-started", {});
		harness.answerStatus({ fleet: fleetView(5000) });
		await sleep(0);

		const line = harness.line(120);
		assert.match(line, /sub 5\.0k tok/, line);
		// The headline and the session rates still describe the parent alone.
		assert.match(line, /400 tok/, line);
		assert.doesNotMatch(line, /sub [\d.]+k tok\/s/, line);
	});

	it("moves the headline with what a running pi-subagents child produces", async () => {
		const harness = await startedHarness();
		harness.busEmit("subagent:async-started", {});
		harness.answerStatus({ fleet: fleetView(5000) });
		await sleep(0);
		const before = rateOf(harness.line(120));

		// The first fleet view is a baseline; the growth after it is throughput. A
		// second announcement asks for a fresh read without advancing the clock, so
		// the report is measured over the window the pause left open.
		await sleep(120);
		harness.busEmit("subagent:async-started", {});
		harness.answerStatus({ fleet: fleetView(9000) });
		await sleep(0);

		const line = harness.line(120);
		assert.match(line, /sub 9\.0k tok/, line);
		assert.notEqual(rateOf(line), before, "the child output must move the headline");
		assert.match(rateOf(line), /^~/, rateOf(line));
	});

	it("adopts a finished child at its completion notice, without double counting", async () => {
		const harness = await startedHarness();
		harness.busEmit("subagent:async-started", {});
		harness.answerStatus({ fleet: fleetView(5000) });
		await sleep(0);
		assert.match(harness.line(120), /sub 5\.0k tok/);

		// The completion notice forces the report that counts the child, and the
		// live read that follows drops it: neither a dip nor a double count.
		harness.busEmit("subagent:async-complete", {});
		harness.answerCost(costReport(6000, 1));
		harness.answerStatus({ fleet: { version: 1, entries: [], totalActive: 0, omitted: 0 } });
		await sleep(0);

		const line = harness.line(120);
		assert.match(line, /sub 6\.0k tok/, line);
		assert.doesNotMatch(line, /sub 11k/, line);
	});

	it("holds a child that left the live view with no completion notice", async () => {
		const harness = await startedHarness();
		harness.busEmit("subagent:async-started", {});
		harness.answerStatus({ fleet: fleetView(5000) });
		await sleep(0);
		assert.match(harness.line(120), /sub 5\.0k tok/);

		// A sibling launch — no completion — triggers the next read, in which the
		// first child has quietly finished mid-workflow: its total is held until
		// a report adopts it, so the segment keeps both children.
		harness.busEmit("subagent:async-started", {});
		harness.answerStatus({
			fleet: {
				version: 1,
				entries: [{ key: "fleet-2", agent: "worker", startedAt: 2, tokens: { input: 50, output: 3000, total: 3050 } }],
				totalActive: 1,
				omitted: 0,
			},
		});
		await sleep(0);
		assert.match(harness.line(120), /sub 8\.0k tok/, harness.line(120));

		// The report that finally counts the held child replaces it, so the two
		// views never add up to a double count.
		await harness.emit("agent_settled", {});
		harness.answerCost({
			version: 1,
			parent: { input: 1000, output: 400, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
			children: [
				{
					label: "Child 1 (worker)",
					agent: "worker",
					runId: "r1",
					usage: { input: 100, output: 5000, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 4 },
				},
			],
			childTotal: { input: 100, output: 5000, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 4 },
			total: { input: 1100, output: 5400, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 5 },
			unresolvedAsyncChildren: 0,
		});
		const line = harness.line(120);
		assert.match(line, /sub 8\.0k tok/, line);
		assert.doesNotMatch(line, /sub 13k/, line);
	});

	it("counts only the running steps of a workflow, never its aggregate row", async () => {
		const harness = await startedHarness();
		harness.busEmit("subagent:async-started", {});
		// The fleet row for a workflow aggregates every child it has finished —
		// 9k here — while the snapshot still reports the run as going, so the
		// steps are asked for instead.
		harness.answerStatus({
			fleet: {
				version: 1,
				entries: [{ key: "fleet-9", agent: "workflow", startedAt: 1, tokens: { input: 0, output: 9000, total: 9000 } }],
				totalActive: 1,
				omitted: 0,
			},
			asyncSnapshot: { version: 1, runs: [{ id: "wf-1", kind: "workflow", state: "running" }] },
		});
		await sleep(0);
		harness.answerStatus({
			details: {
				steps: [
					{ agent: "a", status: "running", tokens: { input: 10, output: 1200, total: 1210 }, workflowKey: "k1" },
					{ agent: "b", status: "running", tokens: { input: 5, output: 800, total: 805 }, workflowKey: "k2" },
					{ agent: "c", status: "complete", tokens: { input: 7, output: 5000, total: 5007 }, workflowKey: "k3" },
				],
			},
		});
		await sleep(0);

		// 1200 + 800 from the running steps; neither the 9k aggregate nor the
		// finished child's 5k may appear.
		const line = harness.line(120);
		assert.match(line, /sub 2\.0k tok/, line);
		assert.doesNotMatch(line, /sub 9\.0k|sub 7\.0k/, line);
	});

	it("marks the live view a lower bound when the fleet view was bounded", async () => {
		const harness = await startedHarness();
		harness.busEmit("subagent:async-started", {});
		harness.answerStatus({ fleet: fleetView(5000, 2, 1) });
		await sleep(0);
		assert.match(harness.line(120), /sub 5\.0k\+ tok/, harness.line(120));
	});

	it("reads a foreground child from the subagent tool call that hosts it", async () => {
		const harness = await startedHarness();
		await harness.emit("tool_execution_start", {
			type: "tool_execution_start",
			toolCallId: "t1",
			toolName: "subagent",
			args: {},
		});
		harness.answerStatus({ fleet: fleetView(3000) });
		await sleep(0);
		assert.match(harness.line(120), /sub 3\.0k tok/);

		// The call ends: the child lands in the session, the report counts it,
		// and the reads stop once the live view is empty.
		await harness.emit("tool_execution_end", { type: "tool_execution_end", toolCallId: "t1", toolName: "subagent" });
		harness.answerCost(costReport(3200, 1));
		harness.answerStatus({ fleet: { version: 1, entries: [], totalActive: 0, omitted: 0 } });
		await sleep(0);
		assert.match(harness.line(120), /sub 3\.2k tok/);
	});

	it("reads again when the foreground child's own tool call reports progress", async () => {
		const harness = await startedHarness({ liveCoalesceMs: 40 });
		await harness.emit("tool_execution_start", {
			type: "tool_execution_start",
			toolCallId: "t1",
			toolName: "subagent",
			args: {},
		});
		harness.answerStatus({ fleet: fleetView(3000) });
		await sleep(0);
		assert.match(harness.line(120), /sub 3\.0k tok/);

		// A foreground run is not a background job, so the job-view notice never
		// fires for it: the progress updates of the tool call hosting it are its
		// own signal, and a read they trigger picks up the child's next turn.
		await sleep(60);
		await harness.emit("tool_execution_update", {
			type: "tool_execution_update",
			toolCallId: "t1",
			toolName: "subagent",
			args: {},
			partialResult: { content: [], details: { mode: "single", results: [] } },
		});
		harness.answerStatus({ fleet: fleetView(3500) });
		await sleep(0);
		assert.match(harness.line(120), /sub 3\.5k tok/, harness.line(120));
	});

	it("ignores progress from tools other than the one hosting a child", async () => {
		const harness = await startedHarness();
		await harness.emit("tool_execution_update", {
			type: "tool_execution_update",
			toolCallId: "b1",
			toolName: "bash",
			args: {},
			partialResult: { content: [] },
		});
		await sleep(0);
		assert.equal(harness.rpcRequests.filter((request) => request.method === "status").length, 0);
	});

	it("reads when pi-subagents announces its job view changed, coalescing bursts", async () => {
		const harness = await startedHarness({ liveCoalesceMs: 40 });
		harness.busEmit("subagent:async-started", {});
		harness.answerStatus({ fleet: fleetView(5000) });
		await sleep(0);
		assert.match(harness.line(120), /sub 5\.0k tok/);

		// A notice inside the coalesce window has nothing new to say: no second
		// read is sent for it.
		harness.busEmit("subagent:jobs-changed", { version: 1 });
		await sleep(0);
		assert.equal(harness.rpcRequests.filter((request) => request.method === "status").length, 1);

		// Past the window, the same notice is the change itself: the read picks
		// up the tokens the child produced since.
		await sleep(60);
		harness.busEmit("subagent:jobs-changed", { version: 1 });
		harness.answerStatus({ fleet: fleetView(8000) });
		await sleep(0);
		assert.match(harness.line(120), /sub 8\.0k tok/, harness.line(120));
		assert.equal(harness.rpcRequests.filter((request) => request.method === "status").length, 2);
	});

	it("runs a notice that arrived while a read was in flight after it", async () => {
		const harness = await startedHarness();
		// The launch notice starts a read, and the job-view notice lands while
		// that read is still waiting for its reply: it is queued, not dropped.
		harness.busEmit("subagent:async-started", {});
		harness.busEmit("subagent:jobs-changed", { version: 1 });
		harness.answerStatus({ fleet: fleetView(5000) });
		await sleep(0);
		assert.match(harness.line(120), /sub 5\.0k tok/);

		// The queued notice reads as soon as the first one lands, so the change
		// it announced is not missed.
		harness.answerStatus({ fleet: fleetView(6500) });
		await sleep(0);
		assert.match(harness.line(120), /sub 6\.5k tok/, harness.line(120));
		assert.equal(harness.rpcRequests.filter((request) => request.method === "status").length, 2);
	});

	it("keeps reading on the watchdog while children run and no notice arrives", async () => {
		const harness = await startedHarness({ liveWatchdogMs: 80 });
		// A pi-subagents older than the change notices never sends them, so the
		// reads fall back to the cadence the notices replaced.
		harness.busEmit("subagent:async-started", {});
		harness.answerStatus({ fleet: fleetView(5000) });
		await sleep(0);
		assert.match(harness.line(120), /sub 5\.0k tok/);

		await sleep(140);
		harness.answerStatus({ fleet: fleetView(6000) });
		await sleep(0);
		assert.match(harness.line(120), /sub 6\.0k tok/, harness.line(120));
		assert.equal(harness.rpcRequests.filter((request) => request.method === "status").length, 2);
	});

	it("sustains the cadence while a foreground call is open, before the fleet lists its child", async () => {
		const harness = await startedHarness({ liveWatchdogMs: 80 });
		await harness.emit("tool_execution_start", {
			type: "tool_execution_start",
			toolCallId: "t1",
			toolName: "subagent",
			args: {},
		});
		// The first read races the child's registration in the fleet view: an
		// older pi-subagents lists nothing yet and never sends a notice, so only
		// the open call holds the cadence — without it the child would stay
		// invisible until its call ended.
		harness.answerStatus({ fleet: { version: 1, entries: [], totalActive: 0, omitted: 0 } });
		await sleep(0);
		assert.doesNotMatch(harness.line(120), /sub /, harness.line(120));

		await sleep(140);
		harness.answerStatus({ fleet: fleetView(3000) });
		await sleep(0);
		assert.match(harness.line(120), /sub 3\.0k tok/, harness.line(120));
	});

	it("falls back to cost alone when the bridge has no fleet view", async () => {
		const harness = await startedHarness();
		harness.busEmit("subagent:async-started", {});
		harness.answerStatus({});
		await sleep(0);
		assert.doesNotMatch(harness.line(120), /sub /, harness.line(120));

		// The installed pi-subagents predates the fleet view: further triggers
		// are ignored rather than retried on a schedule.
		harness.busEmit("subagent:async-started", {});
		await sleep(0);
		const statusRequests = harness.rpcRequests.filter((request) => request.method === "status");
		assert.equal(statusRequests.length, 1);

		// The readiness notice gives a reloaded bridge a second chance.
		harness.busEmit("subagents:rpc:v1:ready", {});
		harness.busEmit("subagent:async-started", {});
		harness.answerStatus({ fleet: fleetView(5000) });
		await sleep(0);
		assert.match(harness.line(120), /sub 5\.0k tok/);
	});
});

describe("pi-subflow children", () => {
	/** One ask as pi-subflow's cost report lists it: settled, with what it consumed. */
	function ask(
		runId: string,
		askId: string,
		output: number,
		input = 0,
		cacheRead = 0,
		options: { billed?: boolean; state?: string } = {},
	) {
		return {
			runId,
			askId,
			label: "Ask",
			agent: "Worker",
			phase: "main",
			usage: { input, output, cacheRead, cacheWrite: 0, cost: 0, turns: 1 },
			state: options.state ?? "done",
			billed: options.billed ?? true,
		};
	}

	/**
	 * A cost report shaped like pi-subflow's. Its `parent` is large on purpose:
	 * this session measures its own parent turns, so counting the field again
	 * would double every one of them. `childTotal` and `total` are derived the
	 * way the server derives them, from the children it lists.
	 */
	function subflowReport(children: unknown[], unresolved = 0, sessionId = "session-1") {
		const childTotal = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
		for (const child of children) {
			if (typeof child !== "object" || child === null) continue;
			const usage = (child as { usage?: typeof childTotal }).usage;
			if (usage === undefined) continue;
			childTotal.input += usage.input;
			childTotal.output += usage.output;
			childTotal.cacheRead += usage.cacheRead;
			childTotal.cacheWrite += usage.cacheWrite;
			childTotal.cost += usage.cost;
			childTotal.turns += usage.turns;
		}
		const parent = { input: 50_000, output: 9000, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 7 };
		return {
			version: 1,
			sessionId,
			parent,
			children,
			childTotal,
			total: {
				input: parent.input + childTotal.input,
				output: parent.output + childTotal.output,
				cacheRead: parent.cacheRead + childTotal.cacheRead,
				cacheWrite: parent.cacheWrite + childTotal.cacheWrite,
				cost: parent.cost + childTotal.cost,
				turns: parent.turns + childTotal.turns,
			},
			unresolvedAsyncChildren: unresolved,
		};
	}

	/** One usage event as pi-subflow publishes it after a child turn or at finish. */
	function usage(
		runId: string,
		askId: string,
		output: number,
		options: { billed?: boolean; sessionId?: string; input?: number; state?: string } = {},
	) {
		return {
			version: 1,
			sessionId: options.sessionId ?? "session-1",
			runId,
			askId,
			agentKey: "worker",
			agent: "Worker",
			phase: "main",
			usage: { input: options.input ?? 0, output, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
			state: options.state ?? "running",
			billed: options.billed ?? true,
			at: 1,
		};
	}

	/** One child notice as pi-subflow publishes it when an ask changes state. */
	function childEvent(runId: string, askId: string, state: string, output = 0) {
		return {
			version: 1,
			sessionId: "session-1",
			runId,
			askId,
			agentKey: "worker",
			agent: "Worker",
			phase: "main",
			state,
			usage: { input: 0, output, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
			at: 1,
		};
	}

	/** Answer the cost request session_start already sent, so the next one is a fresh request. */
	function settleStartup(harness: Harness): void {
		harness.answerSubflowCost(subflowReport([]));
	}

	it("asks pi-subflow for the accounting at startup and on a readiness notice", async () => {
		const harness = await startedHarness();
		assert.equal(harness.subflowRequests.length, 1);
		assert.equal(harness.subflowRequests[0].method, "cost");
		settleStartup(harness);

		// The event surface announces readiness, and a reload announces it again.
		harness.busEmit("pi-subflow:ready", { version: 1, sessionId: "session-1", capabilities: {} });
		assert.equal(harness.subflowRequests.length, 2);
		harness.answerSubflowCost(subflowReport([]));

		// The RPC server announces that it listens on a channel of its own.
		harness.busEmit("pi-subflow:rpc:v1:ready", { version: 1, sessionId: "session-1", capabilities: {} });
		assert.equal(harness.subflowRequests.length, 3);
		harness.answerSubflowCost(subflowReport([]));

		// A turn boundary asks again, exactly as pi-subagents is asked.
		await harness.emit("agent_settled", {});
		assert.equal(harness.subflowRequests.length, 4);

		// A notice that names no session is still this session's.
		harness.busEmit("pi-subflow:ready", {});
		assert.equal(harness.subflowRequests.length, 5);
	});

	it("shows the children of a pi-subflow session, never its parent total", async () => {
		const harness = await startedHarness();
		settleStartup(harness);
		harness.busEmit("pi-subflow:ready", { version: 1, sessionId: "session-1", capabilities: {} });
		harness.answerSubflowCost(subflowReport([ask("wf-1", "ask-a", 17_000), ask("wf-1", "ask-b", 17_000)]));

		const line = harness.line(120);
		assert.match(line, /sub 34k tok/, line);
		// The parent's own 400 tokens are still all the headline knows about.
		assert.match(line, /400 tok/, line);

		await harness.command("stats");
		const summary = harness.notifications.at(-1) ?? "";
		assert.match(
			summary,
			/children {2}34k tok\s+2 subagents · parallel output, absent from the average, the peak and the spread/,
			summary,
		);
	});

	it("sums both engines when a session runs both", async () => {
		const harness = await startedHarness();
		harness.busEmit("subagents:rpc:v1:ready", {});
		harness.answerCost(costReport(10_000, 2));
		harness.busEmit("pi-subflow:ready", { version: 1, sessionId: "session-1", capabilities: {} });
		harness.answerSubflowCost(subflowReport([ask("wf-1", "ask-a", 5000)]));

		// 20k from pi-subagents and 5k from pi-subflow, in one segment.
		const line = harness.line(120);
		assert.match(line, /sub 25k tok/, line);

		await harness.command("stats");
		const summary = harness.notifications.at(-1) ?? "";
		assert.match(summary, /children {2}25k tok\s+3 subagents/, summary);

		// An empty report clears only its own source: pi-subagents keeps its 20k.
		harness.busEmit("pi-subflow:ready", { version: 1, sessionId: "session-1", capabilities: {} });
		harness.answerSubflowCost(subflowReport([]));
		assert.match(harness.line(120), /sub 20k tok/, harness.line(120));
	});

	it("keeps the asks of one run apart and replaces each total", async () => {
		const harness = await startedHarness();
		settleStartup(harness);
		harness.busEmit("pi-subflow:usage", usage("wf-1", "ask-a", 3000));
		assert.match(harness.line(120), /sub 3\.0k tok/, harness.line(120));

		// The next turn of the same ask replaces its total instead of adding it.
		harness.busEmit("pi-subflow:usage", usage("wf-1", "ask-a", 5000));
		assert.match(harness.line(120), /sub 5\.0k tok/, harness.line(120));
		assert.doesNotMatch(harness.line(120), /sub 8\.0k/, harness.line(120));

		// A second ask under the same run is a child of its own.
		harness.busEmit("pi-subflow:usage", usage("wf-1", "ask-b", 2000));
		assert.match(harness.line(120), /sub 7\.0k tok/, harness.line(120));
	});

	it("hands a settled ask from the live view to the report without double counting", async () => {
		const harness = await startedHarness();
		settleStartup(harness);
		harness.busEmit("pi-subflow:usage", usage("wf-1", "ask-a", 5000));
		assert.match(harness.line(120), /sub 5\.0k tok/, harness.line(120));

		// The ask settles: its state is the hint to read the final accounting.
		harness.busEmit("pi-subflow:child", childEvent("wf-1", "ask-a", "done", 5000));
		// A second settle of the same tick folds into the same read.
		harness.busEmit("pi-subflow:child", childEvent("wf-1", "ask-b", "done", 2000));
		// The read waits a microtask, so the settles' rows are there to count.
		await sleep(0);
		assert.equal(harness.subflowRequests.length, 2);
		harness.answerSubflowCost(subflowReport([ask("wf-1", "ask-a", 5000)]));
		assert.match(harness.line(120), /sub 5\.0k tok/, harness.line(120));
		assert.doesNotMatch(harness.line(120), /sub 10k/, harness.line(120));

		// A last usage event that lands after the report is already counted.
		harness.busEmit("pi-subflow:usage", usage("wf-1", "ask-a", 5000, { state: "done" }));
		assert.match(harness.line(120), /sub 5\.0k tok/, harness.line(120));
	});

	it("adds nothing for a replayed ask that was billed nothing", async () => {
		const harness = await startedHarness();
		settleStartup(harness);
		harness.busEmit("pi-subflow:usage", usage("wf-1", "ask-a", 0, { billed: false, state: "replayed" }));
		assert.doesNotMatch(harness.line(120), /sub /, harness.line(120));

		await harness.command("stats");
		assert.doesNotMatch(harness.notifications.at(-1) ?? "", /children/, "a replay is no child to show");

		// A live child beside the replay is drawn on its own.
		harness.busEmit("pi-subflow:usage", usage("wf-1", "ask-b", 4000));
		assert.match(harness.line(120), /sub 4\.0k tok/, harness.line(120));
	});

	it("counts no replayed or cached ask that a cost report lists", async () => {
		const harness = await startedHarness();
		settleStartup(harness);
		harness.busEmit("pi-subflow:ready", { version: 1, sessionId: "session-1", capabilities: {} });
		harness.answerSubflowCost(subflowReport([ask("wf-1", "ask-a", 0, 0, 0, { billed: false, state: "cached" })]));
		assert.doesNotMatch(harness.line(120), /sub /, harness.line(120));

		await harness.command("stats");
		assert.doesNotMatch(harness.notifications.at(-1) ?? "", /children/, "a cache hit is no child to show");

		// A billed child beside a replay is the only one counted. The server zeroes
		// the usage of an unbilled row, so a replay carries nothing to count.
		harness.busEmit("pi-subflow:ready", { version: 1, sessionId: "session-1", capabilities: {} });
		harness.answerSubflowCost(
			subflowReport([ask("wf-1", "ask-b", 4000), ask("wf-1", "ask-c", 0, 0, 0, { billed: false, state: "replayed" })]),
		);
		const line = harness.line(120);
		assert.match(line, /sub 4\.0k tok/, line);
		assert.doesNotMatch(line, /sub 13k/, line);

		await harness.command("stats");
		assert.match(harness.notifications.at(-1) ?? "", /children {2}4\.0k tok\s+1 subagent\b/);
	});

	it("ignores pi-subflow notices and usage from another session", async () => {
		const harness = await startedHarness();
		settleStartup(harness);
		harness.busEmit("pi-subflow:usage", usage("wf-2", "ask-a", 9000, { sessionId: "session-2" }));
		assert.doesNotMatch(harness.line(120), /sub /, harness.line(120));

		// Another session's readiness notice asks for nothing either.
		const requests = harness.subflowRequests.length;
		harness.busEmit("pi-subflow:ready", { version: 1, sessionId: "session-2", capabilities: {} });
		assert.equal(harness.subflowRequests.length, requests);

		// This session's own report still counts this session's asks.
		harness.busEmit("pi-subflow:ready", { version: 1, sessionId: "session-1", capabilities: {} });
		harness.answerSubflowCost(subflowReport([ask("wf-1", "ask-b", 4000)]));
		assert.match(harness.line(120), /sub 4\.0k tok/, harness.line(120));
	});

	it("marks the total a lower bound when pi-subflow could not read an ask", async () => {
		const harness = await startedHarness();
		harness.answerSubflowCost(subflowReport([ask("wf-1", "ask-a", 4000)], 1));
		assert.match(harness.line(120), /sub 4\.0k\+ tok/, harness.line(120));
	});

	it("survives a malformed reply and an unanswered request", async () => {
		const harness = await startedHarness();
		settleStartup(harness);
		harness.busEmit("pi-subflow:usage", usage("wf-1", "ask-a", 3000));
		assert.match(harness.line(120), /sub 3\.0k tok/, harness.line(120));

		// A job-view change asks again; a reply that carries no list is not a report.
		harness.busEmit("pi-subflow:jobs-changed", { version: 1, sessionId: "session-1" });
		harness.answerSubflowCost({ children: "many" });
		assert.match(harness.line(120), /sub 3\.0k tok/, harness.line(120));

		// A request nobody answers keeps its slot and changes nothing; the live
		// view it is no part of keeps moving.
		const requests = harness.subflowRequests.length;
		harness.busEmit("pi-subflow:jobs-changed", { version: 1, sessionId: "session-1" });
		assert.equal(harness.subflowRequests.length, requests + 1);
		harness.busEmit("pi-subflow:usage", usage("wf-1", "ask-a", 4000));
		assert.match(harness.line(120), /sub 4\.0k tok/, harness.line(120));
	});

	it("moves the headline with what a live child produces", async () => {
		const harness = await startedHarness();
		const before = rateOf(harness.line(120));

		// The start notice seeds the ask at nothing, so its whole first turn is
		// output this meter watched arrive.
		harness.busEmit("pi-subflow:child", childEvent("wf-1", "ask-a", "running", 0));
		harness.busEmit("pi-subflow:usage", usage("wf-1", "ask-a", 4000));
		await sleep(120);
		harness.busEmit("pi-subflow:usage", usage("wf-1", "ask-a", 9000));

		const line = harness.line(120);
		assert.match(line, /sub 9\.0k tok/, line);
		assert.notEqual(rateOf(line), before, "the child output must move the headline");
		// Timing comes from a per-turn report rather than a streamed delta, so the
		// rate that holds it is an estimate.
		assert.match(rateOf(line), /^~/, rateOf(line));
	});

	it("sinks the rate while a child it heard from stays silent", async () => {
		// A child report is measured over a real window, then silence begins.
		const harness = await startedHarness({ childStaleMs: 40, childTickMs: 20 });
		harness.busEmit("pi-subflow:child", childEvent("wf-1", "ask-a", "running", 0));
		await sleep(150);
		harness.busEmit("pi-subflow:usage", usage("wf-1", "ask-a", 60_000));
		const measured = rateOf(harness.line(120));
		assert.match(measured, /^~/, `a child's report must be marked estimated: ${measured}`);

		// Nothing reaches the meter for longer than the stale window. The tick keeps
		// advancing the clock, so the headline sinks instead of hanging on the
		// reading the child's last turn left behind, and it stays marked as held.
		await sleep(500);
		const held = rateOf(harness.line(120));
		assert.notEqual(held, measured, `the rate stayed welded to its last reading: ${measured}`);
		assert.match(held, /^~/, `a held rate must stay an estimate: ${held}`);
	});

	it("takes the smaller total of a restarted ask as a new baseline", async () => {
		const harness = await startedHarness({ childStaleMs: 10_000, childTickMs: 10_000 });
		harness.busEmit("pi-subflow:child", childEvent("wf-1", "ask-a", "running", 0));
		await sleep(120);
		harness.busEmit("pi-subflow:usage", usage("wf-1", "ask-a", 9000));
		const measured = rateOf(harness.line(120));

		// The ask settles, and a stop cancelled the call behind it: pi-subflow leaves
		// a cancelled call out of the journal, so a resume runs it again under the
		// same run and ask id and its usage starts again at zero.
		harness.busEmit("pi-subflow:child", childEvent("wf-1", "ask-a", "done", 9000));
		await sleep(0);
		harness.answerSubflowCost(subflowReport([ask("wf-1", "ask-a", 9000)]));

		// The re-run's first total is below the old one. It is the baseline the new
		// attempt grows from, not output that was unproduced: nothing is fed.
		harness.busEmit("pi-subflow:usage", usage("wf-1", "ask-a", 500));
		assert.equal(rateOf(harness.line(120)), measured, "the re-run's baseline was replayed as throughput");

		// What it produces from there on is output this instance watched arrive.
		await sleep(120);
		harness.busEmit("pi-subflow:usage", usage("wf-1", "ask-a", 2500));
		assert.notEqual(rateOf(harness.line(120)), measured, "the re-run's growth was not fed");
	});

	it("stops the clock when the last ask settles without reporting usage", async () => {
		const harness = await startedHarness({ childStaleMs: 40, childTickMs: 20 });
		// An ask cancelled before its first turn reports nothing at all. pi-subflow
		// still pushes a settle usage event for it, counts it in
		// `unresolvedAsyncChildren` and leaves it out of `children` for good.
		harness.busEmit("pi-subflow:child", childEvent("wf-1", "ask-a", "running", 0));
		await sleep(120);
		harness.busEmit("pi-subflow:child", childEvent("wf-1", "ask-a", "cancelled", 0));
		harness.busEmit("pi-subflow:usage", usage("wf-1", "ask-a", 0, { state: "cancelled" }));
		await sleep(0);
		harness.answerSubflowCost(subflowReport([], 1));

		const settled = rateOf(harness.line(120));
		await sleep(500);
		assert.equal(rateOf(harness.line(120)), settled, "an ask that no longer runs kept the clock sinking");
	});

	it("ages a line whose child runs and has not reported yet", async () => {
		// An ask queued behind the concurrency limit reports no usage until its first
		// turn ends. The notice is all the meter has, and the child is still running.
		const harness = await startedHarness({ childStaleMs: 40, childTickMs: 20 });
		const started = rateOf(harness.line(120));
		harness.busEmit("pi-subflow:child", childEvent("wf-1", "ask-a", "queued", 0));
		await sleep(300);
		const held = rateOf(harness.line(120));
		assert.notEqual(held, started, "a child that never reported froze the line");
		assert.match(held, /^~/, `a held rate must be marked: ${held}`);
	});

	it("takes a first notice that already carries a total as a baseline", async () => {
		const harness = await startedHarness();
		const before = rateOf(harness.line(120));
		// An ask first sighted mid-run, or one of a resumed run, arrives with what it
		// has spent already. That total is a baseline, not output watched now.
		harness.busEmit("pi-subflow:child", childEvent("wf-1", "ask-a", "running", 12_000));
		await sleep(120);
		harness.busEmit("pi-subflow:usage", usage("wf-1", "ask-a", 12_000));
		const line = harness.line(120);
		assert.match(line, /sub 12k tok/, line);
		assert.equal(rateOf(line), before, "the first notice's total was replayed as throughput");
	});

	it("reads a usage event without a total as no news", async () => {
		const harness = await startedHarness({ childStaleMs: 10_000, childTickMs: 10_000 });
		harness.busEmit("pi-subflow:usage", usage("wf-1", "ask-a", 9000));
		const measured = rateOf(harness.line(120));

		// The engine always sends a total, so this is a malformed notice rather than a
		// sign the ask unproduced output: it must not lower the live total, which the
		// next real report would then be measured against as if nothing had happened.
		const blank: Record<string, unknown> = usage("wf-1", "ask-a", 9000);
		delete blank.usage;
		harness.busEmit("pi-subflow:usage", blank);

		const line = harness.line(120);
		assert.match(line, /sub 9\.0k tok/, line);
		assert.equal(rateOf(line), measured, "a notice without a total moved the rate");
	});

	it("ignores a cost report that names another session", async () => {
		const harness = await startedHarness();
		settleStartup(harness);
		harness.busEmit("pi-subflow:jobs-changed", { version: 1, sessionId: "session-1" });
		// Two runtimes of one engine can listen on the same request channel while a
		// session is replaced, and each answers with its own session's account.
		harness.answerSubflowCost(subflowReport([ask("wf-1", "ask-a", 4000)], 0, "session-2"));
		assert.doesNotMatch(harness.line(120), /sub /, harness.line(120));
	});

	it("does not replay settled accounting as throughput", async () => {
		const harness = await startedHarness();
		const before = rateOf(harness.line(120));

		// A child that finished long before this instance loaded: its tokens are
		// accounting, and the line must not claim them as output produced now.
		harness.busEmit("pi-subflow:ready", { version: 1, sessionId: "session-1", capabilities: {} });
		harness.answerSubflowCost(subflowReport([ask("wf-1", "ask-a", 500_000)]));

		const line = harness.line(120);
		assert.match(line, /sub 500k tok/, line);
		assert.equal(rateOf(line), before, "a settled report is not throughput");
	});

	it("takes a child's first total as a baseline, not as throughput", async () => {
		const harness = await startedHarness();
		const before = rateOf(harness.line(120));

		// A child this instance did not watch start: its first report says what it
		// has spent so far, not what it just produced.
		harness.busEmit("pi-subflow:usage", usage("wf-1", "ask-a", 40_000));
		assert.match(harness.line(120), /sub 40k tok/, harness.line(120));
		assert.equal(rateOf(harness.line(120)), before, "a first total is not throughput");

		// What it produces from there on is.
		await sleep(120);
		harness.busEmit("pi-subflow:usage", usage("wf-1", "ask-a", 43_000));
		assert.match(rateOf(harness.line(120)), /^~[1-9]/, harness.line(120));
	});
});
