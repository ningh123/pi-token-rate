/**
 * pi-token-rate
 *
 * Shows output-token throughput for the whole session on one adaptive line:
 *
 *   ⚡ ▂▄▆█▆▄▂ ~190 tok/s · 6.4s 1.2k tok · ttft 0.7s · avg 134 tok/s · peak 249 tok/s
 *
 * The line sits above or below the editor, whichever the user picks, and drops
 * detail from the right as the terminal narrows. One session-continuous model
 * feeds it, so nothing restarts at a message or tool boundary: a tool call pauses
 * generation instead of clearing the trace or resetting the number.
 *
 * Live numbers are estimated from streamed deltas (pi's 4-characters-per-token
 * heuristic) because providers only report `usage.output` after the stream ends.
 * The estimate is calibrated against every provider-reported message, and
 * estimated values are shown with a `~` prefix.
 *
 * Every measured message is appended to the session, so statistics cover the
 * whole session across `/reload`, `/resume`, forks, and branch switches.
 *
 * pi summarizes in two places — `/compact` and the summary offered when `/tree`
 * leaves a branch — and both call the model outside the agent loop, so nothing
 * streams and no rate can be watched. Their wait is timed and their output
 * counted, but the window measures prefill and queueing rather than generation,
 * so they are reported on their own row and kept out of every rate.
 *
 * Subagent children — pi-subagents' and pi-subflow's alike — stream to their
 * own sessions, so their output never reaches this session's events either.
 * What is shown instead is what each engine exposes on the process event bus,
 * folded into one segment: the accounting of every finished child, read at
 * turn boundaries, plus what each running child has produced so far. The two
 * report in different ways. pi-subagents answers a status read with the fleet
 * its own widgets draw, driven by notices rather than a cadence: its job-view
 * changes, the parent's `subagent` tool call, and a quiet-period watcher while
 * children run and nothing is heard. pi-subflow pushes a usage event after
 * every child turn, and its readiness, child and job-view notices say when the
 * settled account has moved. The growth of the running children is fed into
 * the one live series, so the headline rate and the trace measure everything
 * the session is paying for, while the `sub` segment carries their cumulative
 * account. A child reports at its turn boundaries rather than per delta, so its
 * growth lands in steps: a rate that still holds some of it, or one held while a
 * running child has gone quiet, is shown with `~`. The settled report is
 * accounting, not throughput, and never moves the rate.
 *
 * Commands, with the default bracketed:
 *   /token-rate                        toggle the display
 *   /token-rate on|off                 enable or disable it
 *   /token-rate position [above]|below where the line sits
 *   /token-rate detail minimal|compact|[full]  how much to show
 *   /token-rate tick 250ms|500ms|1s|[2s]       width of one trace bar
 *   /token-rate window 8s|16s|[32s]|60s       time the trace covers
 *   /token-rate stats                  show detailed session statistics
 *   /token-rate reset                  clear statistics for this run
 *   /token-rate help                   list every option with the current state
 */

import { randomUUID } from "node:crypto";

import type { ExtensionAPI, ExtensionContext, ExtensionWidgetOptions } from "@earendil-works/pi-coding-agent";

import {
	type ChildUsageEntry,
	type CostChildUsage,
	type MessageRecord,
	mergeChildUsage,
	SessionRateModel,
	type SummaryKind,
} from "./metrics.ts";
import { DETAIL_LEVELS, type DetailLevel, RateView, type StyleFn, visibleWidth } from "./rate-view.ts";

/** Entry type for the rate records appended to the session. */
const RECORD_ENTRY_TYPE = "token-rate";

/** Entry type for the display preferences, so they survive a reload. */
const PREFS_ENTRY_TYPE = "token-rate-prefs";

const WIDGET_KEY = "token-rate-spark";

/** Minimum interval between renders while streaming. */
const RENDER_INTERVAL_MS = 80;

/**
 * How often a running child's rate is advanced while the child says nothing.
 *
 * A child reports at its step boundaries, so a tool run or one long generation
 * leaves the number exactly where the last report put it. That reads as a live
 * reading of the present, which is what a tick of this length prevents.
 */
const CHILD_TICK_MS = 500;

/** pi-subagents' in-process RPC channels, used to read child-subagent usage. */
const SUBAGENT_RPC_READY = "subagents:rpc:v1:ready";
const SUBAGENT_RPC_REQUEST = "subagents:rpc:v1:request";
const subagentRpcReply = (requestId: string) => `subagents:rpc:v1:reply:${requestId}`;

/** pi-subflow's in-process RPC channels, which answer the same `cost` read. */
const SUBFLOW_RPC_READY = "pi-subflow:rpc:v1:ready";
const SUBFLOW_RPC_REQUEST = "pi-subflow:rpc:v1:request";
const subflowRpcReply = (requestId: string) => `pi-subflow:rpc:v1:reply:${requestId}`;

/**
 * pi-subflow's event channels. `usage` carries one ask's cumulative usage after
 * every child turn and once at finish; `ready` is its readiness notice, and
 * `child` and `jobs-changed` say that an ask or the active set changed.
 */
const SUBFLOW_READY = "pi-subflow:ready";
const SUBFLOW_USAGE = "pi-subflow:usage";
const SUBFLOW_CHILD = "pi-subflow:child";
const SUBFLOW_JOBS_CHANGED = "pi-subflow:jobs-changed";

/** The engines whose child sessions this extension accounts for. */
type ChildSourceName = "pi-subagents" | "pi-subflow";

/**
 * One engine whose children are counted. The engines publish on their own
 * channels and settle their asks under their own identities, so everything that
 * differs between them belongs to a source, while the line and the report see
 * one merged account.
 */
interface ChildSource {
	/** Prefixes every key this source contributes, so the two can never collide. */
	readonly name: ChildSourceName;
	/** The channel a `cost` request goes out on, and the one its reply arrives on. */
	readonly rpc: { readonly request: string; reply(requestId: string): string };
	/** Read one `cost` reply into this source's entries, or undefined when it cannot be read. */
	readCost(data: unknown): CostChildUsage | undefined;
}

/** What is held for one source while the session runs. */
interface SourceUsage {
	/** True while a cost request is out, so the next boundary does not stack one. */
	costOut: boolean;
	/** Bumped when a reply must be discarded: a superseding request or a fresh session. */
	generation: number;
	/** The latest settled account, replaced wholesale by every report. */
	cost: CostChildUsage | undefined;
	/** Live totals the source itself reports, by key. */
	live: Map<string, ChildUsageEntry>;
}

/** pi-subagents: cost accounting plus a fleet view polled on its notices. */
const SUBAGENTS: ChildSource = {
	name: "pi-subagents",
	rpc: { request: SUBAGENT_RPC_REQUEST, reply: subagentRpcReply },
	readCost: parseSubagentCostReport,
};

/** pi-subflow: the same cost accounting, with live totals pushed per ask. */
const SUBFLOW: ChildSource = {
	name: "pi-subflow",
	rpc: { request: SUBFLOW_RPC_REQUEST, reply: subflowRpcReply },
	readCost: parseSubflowCostReport,
};

/** Every source, in the order the line and the report add them up. */
const CHILD_SOURCES: readonly ChildSource[] = [SUBAGENTS, SUBFLOW];

/**
 * Longest wait for a cost reply before the request is given up as unanswered.
 *
 * pi-subagents' report walks session entries and run artifacts on disk, so the
 * wait is generous rather than fast; pi-subflow answers from memory. An
 * unanswered request costs nothing but a timer, because the next turn boundary
 * asks again.
 */
const COST_TIMEOUT_MS = 3000;

/** pi-subagents' in-process notifications about async runs, used as poll triggers. */
const SUBAGENT_ASYNC_STARTED = "subagent:async-started";
const SUBAGENT_ASYNC_COMPLETE = "subagent:async-complete";

/**
 * pi-subagents' in-process notice that its background job view changed: a run
 * started, moved to its next step, produced new activity, or finished. It is
 * the signal to read the live view again instead of on a cadence, and it fires
 * even when pi-subagents' own async widget is turned off.
 */
const SUBAGENT_JOBS_CHANGED = "subagent:jobs-changed";

/**
 * Minimum spacing between notice-driven live reads.
 *
 * The notices can repeat and arrive in bursts — about once per second per run
 * while a child streams — so a burst is folded into one read and the next
 * notice within this window only resets the quiet-period watcher.
 */
const LIVE_COALESCE_MS = 1000;

/**
 * Longest quiet stretch while children run before the live view is read again
 * anyway.
 *
 * The notices cover background runs and the `subagent` tool call covers
 * foreground ones, but neither is guaranteed: a pi-subagents older than the
 * notices never sends them, and some sessions cannot. While the latest read
 * still reports active children — or a `subagent` call that hosts one is open
 * ahead of the fleet listing it — this watcher keeps the reads coming at the
 * cadence the notices would have set, so those cases fall back to exactly the
 * polling this replaces.
 */
const LIVE_WATCHDOG_MS = 2000;

/** Longest wait for a status reply before the read is given up as unanswered. */
const STATUS_TIMEOUT_MS = 3000;

/**
 * Fleet rows pi-subagents names after the run mode rather than an agent. Such
 * a row's tokens aggregate the whole run — finished children included — which
 * the cost report already counts, so adding it live would count those children
 * twice. Per-child rows and single runs carry a real agent name instead.
 */
const AGGREGATE_FLEET_AGENTS = new Set(["workflow", "chain", "parallel"]);

/** Run and step states that mean the child is still producing, or about to. */
const ACTIVE_RUN_STATES = new Set(["running", "queued", "pending"]);

/** pi-subflow states in which an ask is settled: its usage is final. */
const SETTLED_ASK_STATES = new Set(["done", "failed", "cancelled", "replayed", "cached"]);

/** One measured message as stored in the session. */
interface RateRecordEntry {
	tokens: number;
	elapsedMs: number;
	ttftMs?: number;
	exact: boolean;
	/** Present when the time to first token was measured from the turn start. */
	ttftFrom?: "turn";
	/**
	 * Present when the provider buffered the response before any of it was
	 * written. Only the truthy case is stored, so the flag costs a byte.
	 */
	frontLoadedFirstChunk?: boolean;
	/** Present when the record is a summarization call rather than a reply. */
	kind?: SummaryKind;
}

/** Where the line sits relative to the editor. */
type Position = "above" | "below";

interface DisplayPrefs {
	enabled: boolean;
	position: Position;
	detail: DetailLevel;
	/** Width of one trace bar. */
	tick: string;
	/** Total time the trace covers. */
	window: string;
}

const DEFAULT_PREFS: DisplayPrefs = {
	enabled: true,
	position: "above",
	detail: "full",
	// Two seconds per bar, so the default window is sixteen columns rather than
	// thirty-two. The window stays at half a minute — nothing is lost but
	// resolution, and a two-second bar averages about forty samples, so it is even
	// calmer than the one-second bar it replaces. Those columns are worth more as
	// numbers than as bars.
	tick: "2s",
	window: "32s",
};

/** Trace resolutions offered by the command, as milliseconds. */
const TICK_CHOICES: Record<string, number> = { "250ms": 250, "500ms": 500, "1s": 1000, "2s": 2000 };
const WINDOW_CHOICES: Record<string, number> = { "8s": 8000, "16s": 16_000, "32s": 32_000, "60s": 60_000 };

/** Parse a tick or window choice into milliseconds. */
function resolutionMs(choice: string, choices: Record<string, number>): number | undefined {
	return choices[choice];
}

/** Values each option that takes an argument accepts. */
const CHOICES = {
	position: ["above", "below"],
	detail: DETAIL_LEVELS,
	tick: Object.keys(TICK_CHOICES),
	window: Object.keys(WINDOW_CHOICES),
} as const;

type ChoiceAction = keyof typeof CHOICES;

/**
 * The default of each option, read from the defaults themselves so the two cannot
 * drift apart.
 */
const DEFAULT_CHOICE: Record<ChoiceAction, string> = {
	position: DEFAULT_PREFS.position,
	detail: DEFAULT_PREFS.detail,
	tick: DEFAULT_PREFS.tick,
	window: DEFAULT_PREFS.window,
};

/**
 * The values an option accepts, with the default bracketed: `[above]|below`.
 *
 * A reader who has never opened the help then knows both what can be typed and
 * which of them needs no argument, in one place.
 */
function choiceList(action: ChoiceAction): string {
	const preferred = DEFAULT_CHOICE[action];
	return CHOICES[action].map((value) => (value === preferred ? `[${value}]` : value)).join("|");
}

/** Subcommands and their argument completions, used by the command and `/help`. */
const ACTIONS = {
	on: "show the line",
	off: "hide the line",
	position: `${choiceList("position")} — where the line sits relative to the editor`,
	detail: `${choiceList("detail")} — cap on how much to show`,
	tick: `${choiceList("tick")} — width of one trace bar`,
	window: `${choiceList("window")} — time the trace covers, and so the bar count`,
	stats: "the session report: output, throughput, spread, first token, this configuration",
	reset: "clear the statistics for this run",
	help: "list every option with the current state",
} as const;

type Action = keyof typeof ACTIONS;

const isChoiceAction = (value: string): value is ChoiceAction => value in CHOICES;

interface SessionState {
	prefs: DisplayPrefs;
	/** The single session-continuous rate model. */
	model: SessionRateModel;
	/** The single definition of how that model is displayed. */
	view: RateView;
	/** Context that owns the widget; replaced on session switch. */
	ctx: ExtensionContext | undefined;
	/** When the current turn began, before its request was sent. */
	turnStartedAt: number;
	/** When the previous message or tool call finished. */
	lastStepEndedAt: number;
	lastRenderAt: number;
	/** Subscriptions on the extension event bus, released when the session ends. */
	busSubscriptions: (() => void)[];
}

/**
 * Live-read timing, overridable so tests can exercise the triggers without
 * waiting out the real intervals.
 */
export interface LiveReadTiming {
	/** Minimum spacing between notice-driven live reads. */
	liveCoalesceMs?: number;
	/** Quiet stretch while children run before the live view is read again anyway. */
	liveWatchdogMs?: number;
	/** Silence from a running child after which the rate is advanced as stale. */
	childStaleMs?: number;
	/** How often that advance runs while the child stays silent. */
	childTickMs?: number;
}

export default function tokenRate(pi: ExtensionAPI, timing: LiveReadTiming = {}) {
	const liveCoalesceMs = timing.liveCoalesceMs ?? LIVE_COALESCE_MS;
	const liveWatchdogMs = timing.liveWatchdogMs ?? LIVE_WATCHDOG_MS;
	const childTickMs = timing.childTickMs ?? CHILD_TICK_MS;
	// The view and the model are the same objects for the whole session: the
	// widget reads the view on every frame, so replacing the model replaces both.
	const model = new SessionRateModel({ childStaleMs: timing.childStaleMs });
	const state: SessionState = {
		prefs: { ...DEFAULT_PREFS },
		model,
		view: new RateView(model),
		ctx: undefined,
		turnStartedAt: 0,
		lastStepEndedAt: 0,
		lastRenderAt: 0,
		busSubscriptions: [],
	};

	/** Replace the model, e.g. after seeding it from session history. */
	function setModel(model: SessionRateModel): void {
		state.model = model;
		state.view = new RateView(model, state.prefs.detail);
		// A replacement starts from the constructor's defaults, so the resolution
		// has to be applied to it: otherwise the trace would quietly fall back to
		// 500ms bars while the preferences still claim something else.
		applyResolution();
	}

	/**
	 * Stop claiming a summarization that pi says has ended.
	 *
	 * Compaction always ends in `session_compact` or `session_compact_failed`, but
	 * an aborted branch summary ends in neither: `navigateTree` returns without
	 * `session_tree`, so nothing is left to close the claim but this extension's own
	 * bookkeeping. `ctx.isIdle()` is pi's own answer to "is anything running", and
	 * it covers an agent run, a compaction, a branch summary, a retry and queued
	 * work alike — so a call is claimed only while pi agrees that it is. The model
	 * keeps the timing either way, so an errant frame costs a line, never a record.
	 */
	function syncSilentCall(ctx: ExtensionContext): void {
		if (state.model.isSummarizing && ctx.isIdle()) state.model.noteSilentCallEnded();
	}

	/**
	 * Publish the widget. The component reads the view on every frame, so a
	 * session replacement only needs the widget rebuilt, not a new closure over
	 * stale state.
	 */
	function renderWidget(ctx: ExtensionContext): void {
		// Never touch the UI outside the interactive TUI.
		if (ctx.mode !== "tui") return;
		if (!state.prefs.enabled) {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
			return;
		}
		const options: ExtensionWidgetOptions = { placement: state.prefs.position === "below" ? "belowEditor" : "aboveEditor" };
		ctx.ui.setWidget(
			WIDGET_KEY,
			(_tui, theme) => {
				// The frame is the only place that runs without an event to react to,
				// which is where a summary that ended without one has to be noticed.
				syncSilentCall(ctx);
				const style: StyleFn = (color, text) => theme.fg(color, text);
				return {
					render: (width: number) => state.view.widgetLines(width, { style, now: Date.now(), measure: visibleWidth }),
					// The line is rebuilt from the model on every frame, so there is
					// no cached state to drop.
					invalidate: () => {},
				};
			},
			options,
		);
	}

	function render(force: boolean): void {
		const ctx = state.ctx;
		if (ctx?.mode !== "tui") return;
		syncSilentCall(ctx);
		const now = Date.now();
		if (!force && now - state.lastRenderAt < RENDER_INTERVAL_MS) return;
		state.lastRenderAt = now;
		renderWidget(ctx);
	}

	/**
	 * One request on a source's in-process RPC bridge.
	 *
	 * The bridge is another extension: a reply can be malformed, late, or never
	 * come, so every request carries its own timeout, runs its callback exactly
	 * once — synchronously when the reply arrives, with undefined when it does
	 * not — and releases its subscription either way. The timer is unref'd so a
	 * request that outlives the process's other work cannot keep it alive.
	 */
	function requestRpc(
		rpc: ChildSource["rpc"],
		method: string,
		params: Record<string, unknown> | undefined,
		timeoutMs: number,
		onData: (data: unknown) => void,
	): void {
		const bus = pi.events;
		if (!bus) return;
		const requestId = randomUUID();
		let settled = false;
		const unsubscribe = bus.on(rpc.reply(requestId), (raw) => {
			finish(isRecord(raw) && raw.success === true ? raw.data : undefined);
		});
		const timer = setTimeout(() => finish(undefined), timeoutMs);
		timer.unref?.();
		function finish(data: unknown): void {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			unsubscribe();
			onData(data);
		}
		bus.emit(rpc.request, params === undefined ? { version: 1, requestId, method } : { version: 1, requestId, method, params });
	}

	/** The promise shape of {@link requestRpc}, for chained reads. */
	function requestRpcData(
		rpc: ChildSource["rpc"],
		method: string,
		params: Record<string, unknown> | undefined,
		timeoutMs: number,
	): Promise<unknown> {
		return new Promise((resolve) => requestRpc(rpc, method, params, timeoutMs, resolve));
	}

	/** What each source has reported about this session. */
	const sourceUsage: Record<ChildSourceName, SourceUsage> = {
		"pi-subagents": { costOut: false, generation: 0, cost: undefined, live: new Map() },
		"pi-subflow": { costOut: false, generation: 0, cost: undefined, live: new Map() },
	};

	/** Running children as pi-subagents' latest live read reported them, by key. */
	const liveChildren = sourceUsage["pi-subagents"].live;

	/** Live totals pi-subflow's usage events report, by key. */
	const subflowLive = sourceUsage["pi-subflow"].live;

	/**
	 * The asks the latest pi-subflow report counted. A last usage event that
	 * lands after that report must not add one of them a second time.
	 */
	const countedAsks = new Set<string>();

	/** True when a settled ask already has a report queued for the next microtask. */
	let subflowReadQueued = false;

	/**
	 * The asks pi-subflow says are still going, by child key.
	 *
	 * The live map holds only asks that have reported a total, and an ask that is
	 * queued, or whose first turn has not ended, has reported nothing yet.
	 * pi-subflow names those asks in its child notices, so this set is what lets
	 * the count include them: a child that runs and says nothing is exactly what
	 * the stale mark and the sinking clock exist for.
	 */
	const subflowRunning = new Set<string>();

	/**
	 * What each child last reported into the live rate.
	 *
	 * A child's total is cumulative, so the growth of its entry is what it
	 * produced since the previous report, and `at` is when that report arrived:
	 * the interval between the two is the only time its engine can attribute the
	 * growth to. Keys are kept after a child leaves the live view, because an ask
	 * that comes back for a second attempt keeps its identity, so its next report
	 * must continue from the last total rather than replay it. A key's first total
	 * is only a baseline — it may describe work done before this meter started
	 * watching, or a total pi-subflow first reported mid-run — so it is never fed
	 * as throughput.
	 */
	const childRateSeen = new Map<string, { output: number; at: number }>();

	/**
	 * Children that left the live view with no completion notice behind them,
	 * by the same key — a child that finishes mid-workflow, picked up by the
	 * next report rather than any event. Their last live total is held so the
	 * segment cannot dip while the accounting catches up.
	 */
	const heldChildren = new Map<string, ChildUsageEntry>();

	/**
	 * True from a completion notice until the next poll: the notice forced a
	 * cost report, so children dropping out of that poll's view are already
	 * counted, and holding them would count them twice.
	 */
	let completionNoticeSincePoll = false;

	/** True when the latest live read was bounded and may have omitted a child. */
	let liveTruncated = false;

	/** True when a notice arrived while a read was in flight, so another follows. */
	let liveQueued = false;

	/** When the last live read started, which is what the coalesce window measures. */
	let lastLiveReadAt = 0;

	/** The scheduled quiet-period watcher, when one is armed. */
	let livePollTimer: ReturnType<typeof setTimeout> | undefined;

	/** The scheduled tick that advances a silent child's rate, when one is armed. */
	let childTickTimer: ReturnType<typeof setTimeout> | undefined;

	/** Guards against a second read starting while one is out. */
	let livePollInFlight = false;

	/**
	 * Bumped whenever the session whose children are being read is replaced:
	 * a read that comes back for a session that has ended must not touch the
	 * model the replacement installed.
	 */
	let liveGeneration = 0;

	/** Open `subagent` tool calls: each one hosts a foreground child. */
	let openSubagentCalls = 0;

	/**
	 * True until a status reply proves the installed pi-subagents carries a
	 * fleet view. Reset by the readiness notice and a fresh session, because
	 * both can load a version that has one; while it holds, the segment falls
	 * back to cost accounting alone.
	 */
	let liveUnsupported = false;

	/** Forget every settled account, and make a reply still in flight a no-op. */
	function resetCostUsage(): void {
		for (const source of CHILD_SOURCES) {
			const usage = sourceUsage[source.name];
			usage.costOut = false;
			usage.generation++;
			usage.cost = undefined;
		}
	}

	/**
	 * The settled account of every source as one report, or undefined when no
	 * source has one. A source that answered with an empty account still
	 * contributes its unresolved count, which is what makes a total a lower bound.
	 */
	function settledChildUsage(): CostChildUsage | undefined {
		const entries: ChildUsageEntry[] = [];
		let unresolved = 0;
		for (const source of CHILD_SOURCES) {
			const cost = sourceUsage[source.name].cost;
			if (cost === undefined) continue;
			entries.push(...cost.entries);
			unresolved += cost.unresolved;
		}
		return entries.length === 0 && unresolved === 0 ? undefined : { entries, unresolved };
	}

	/**
	 * Fold every source into the one segment the line draws.
	 *
	 * Settled children and live children are summed under source-prefixed keys,
	 * and the children held from pi-subagents' fleet view keep their last total
	 * until a report adopts them. The growth of the live entries also moves the
	 * headline, so the one rate measures what everything the session is paying
	 * for is producing.
	 */
	function refreshChildSnapshot(): void {
		const live = [...liveChildren.values(), ...subflowLive.values()];
		const liveKeys = new Set(live.map((entry) => entry.key));
		const held = [...heldChildren.values()].filter((entry) => !liveKeys.has(entry.key));
		state.model.setChildren(mergeChildUsage(settledChildUsage(), { entries: live, truncated: liveTruncated }, held));
		// Every running child is a source that may fall silent, and pi-subflow names
		// its asks before they report: the union of the live map and the running set
		// is what lets a queued ask, or a first turn that has not ended, hold the
		// clock. The count is taken with the clock, so a child that appears has a
		// reference before its first total arrives.
		const now = Date.now();
		const subflowCount = new Set([...subflowLive.keys(), ...subflowRunning]).size;
		state.model.setLiveChildren(liveChildren.size + subflowCount, now);
		feedChildRate(live, now);
		armChildRate();
		render(true);
	}

	/**
	 * Let a child's growth move the live rate.
	 *
	 * Only the live views feed this: the settled report is accounting of children
	 * that already finished — possibly long ago, and read again after a reload —
	 * so adding its totals to the live series would show a burst nobody produced.
	 * A key's first total becomes the baseline rather than a delta for the same
	 * reason: this meter may have started watching in the middle of that child, and
	 * pi-subflow reports a resumed run's total at its first sighting as well, so a
	 * first notice can already carry what the ask has spent. The report still owns
	 * the cumulative `sub` total; the rate only ever counts output this instance
	 * watched arrive.
	 *
	 * Each growth is handed over with the interval it covers — this ask's own time
	 * between two reports — so a turn is measured over the time it took rather than
	 * over the meter's clock.
	 */
	function feedChildRate(live: readonly ChildUsageEntry[], now: number): void {
		for (const entry of live) {
			const before = childRateSeen.get(entry.key);
			if (before === undefined) {
				// A first total is what the child had already spent: a baseline, never
				// throughput this instance watched arrive.
				childRateSeen.set(entry.key, { output: entry.output, at: now });
				continue;
			}
			if (entry.output < before.output) {
				// A total that fell back is not output unproduced: pi-subflow restarts the
				// total of an ask that a stop cancelled and a resume runs again under the
				// same run and ask id, so the new total is the baseline that attempt grows
				// from. Holding the old one would leave the re-run unfed until it caught up.
				childRateSeen.set(entry.key, { output: entry.output, at: now });
				continue;
			}
			if (entry.output === before.output) continue;
			const produced = entry.output - before.output;
			childRateSeen.set(entry.key, { output: entry.output, at: now });
			state.model.addChildTokens(produced, now, now - before.at);
		}
	}

	/**
	 * Keep the line from hanging while children run and say nothing.
	 *
	 * Nothing between two child reports can move the smoothed rate, and the model
	 * never advances its own clock, so the number sits exactly where the last
	 * report left it — for a tool run, for one long generation, or for an ask that
	 * is still queued — minutes at a time. Advancing the clock on a timer lets it
	 * sink instead, and the `~` the rate carries while it is stale says the sink is
	 * a lack of news rather than a measurement of the present.
	 */
	function tickChildRate(): void {
		childTickTimer = undefined;
		// No child is left to fall silent: nothing here can move the number.
		if (!state.model.isWaitingOnChildren()) return;
		const now = Date.now();
		// A report landed inside the window: the number is fresh again, so this tick
		// has nothing to sink, and the next one waits for the window to pass.
		if (state.model.isChildRateStale(now)) {
			state.model.observe(now);
			render(true);
		}
		armChildRate();
	}

	/**
	 * Arm the tick while a child this instance heard from is still running.
	 *
	 * The tick is armed for as long as such a child runs rather than only once the
	 * silence is long enough: the moment the window passes has to be noticed by
	 * something, and between two child reports nothing else would notice it.
	 */
	function armChildRate(): void {
		if (!state.model.isWaitingOnChildren()) {
			// Nothing is left to fall silent: the window this tick waits out is gone.
			stopChildRate();
			return;
		}
		if (childTickTimer !== undefined) return;
		childTickTimer = setTimeout(tickChildRate, childTickMs);
		childTickTimer.unref?.();
	}

	/** Drop the tick, e.g. when no child is left to fall silent. */
	function stopChildRate(): void {
		if (childTickTimer === undefined) return;
		clearTimeout(childTickTimer);
		childTickTimer = undefined;
	}

	/**
	 * Let a report take over the children it counts.
	 *
	 * A pi-subagents report replaces the accounting outright, so the children
	 * the live view held are counted now and their held totals go. pi-subflow
	 * reports per ask, so only the asks it lists leave the live view — the total
	 * is the report's now — and a last event for one of them cannot add it back.
	 */
	function adoptSettled(source: ChildSource, report: CostChildUsage): void {
		if (source === SUBAGENTS) {
			heldChildren.clear();
			return;
		}
		countedAsks.clear();
		for (const entry of report.entries) {
			countedAsks.add(entry.key);
			subflowLive.delete(entry.key);
		}
	}

	/**
	 * Ask one source for this session's child accounting.
	 *
	 * A child is its own pi session, so nothing about it streams to this
	 * extension: the cost report is the supported accounting view, and it is
	 * read on turn boundaries and completions rather than on a timer, exactly as
	 * each engine's contract asks. A report supersedes everything its source
	 * held: the children it counts are finished and authoritative now. An
	 * unanswered request — the engine not installed, or not ready yet — simply
	 * tries again at the next boundary or notice.
	 */
	function requestChildUsage(source: ChildSource, force = false): void {
		if (!pi.events) return;
		const usage = sourceUsage[source.name];
		if (usage.costOut && !force) return;
		const generation = ++usage.generation;
		usage.costOut = true;
		requestRpc(source.rpc, "cost", undefined, COST_TIMEOUT_MS, (data) => {
			// A superseded request keeps quiet: its replacement owns the
			// outstanding slot and the accounting that will land in it.
			if (generation !== usage.generation) return;
			usage.costOut = false;
			// A report names the session it accounts for. Two runtimes of one engine can
			// listen on the same request channel while a session is replaced, so a report
			// of another session is not this session's accounting: adopting it would count
			// a stranger's children and retire live asks it does not list.
			if (fromAnotherSession(data)) return;
			const report = source.readCost(data);
			if (report === undefined) return;
			usage.cost = report;
			adoptSettled(source, report);
			refreshChildSnapshot();
		});
	}

	/**
	 * Run one live read now, and run the next queued one after it lands.
	 *
	 * A notice that arrives while the read is out is remembered rather than
	 * dropped, so the change it announced is not missed — the fresh view is
	 * asked for again the moment the current one lands.
	 */
	function startLiveRead(): void {
		const generation = liveGeneration;
		livePollInFlight = true;
		lastLiveReadAt = Date.now();
		void pollLiveChildren(generation).finally(() => {
			livePollInFlight = false;
			if (liveQueued && generation === liveGeneration) {
				liveQueued = false;
				startLiveRead();
			}
		});
	}

	/**
	 * Read the live view because something announced a change.
	 *
	 * The announcements are pi-subagents' job-view notice, the progress of the
	 * `subagent` tool call hosting a foreground child, and the async lifecycle
	 * notices. They repeat and arrive in bursts, so an unforced read waits out
	 * the coalesce window — a burst must fold into one read, and a notice inside
	 * the window has nothing new to say — while a forced one (a launch, a
	 * completion, a tool call opening or closing) reads at once. Either way the
	 * quiet-period watcher is re-armed, so a notice that goes unanswered cannot
	 * outlive the fallback cadence.
	 */
	function triggerLiveRead(force = false): void {
		if (!pi.events || liveUnsupported) return;
		if (livePollInFlight) {
			liveQueued = true;
			return;
		}
		if (!force && Date.now() - lastLiveReadAt < liveCoalesceMs) {
			armLiveWatchdog();
			return;
		}
		startLiveRead();
	}

	/**
	 * Arm the quiet-period watcher, replacing any earlier arm; unref'd so it
	 * never holds the process open.
	 *
	 * Every notice re-arms it, so while notices arrive the watcher never fires;
	 * it only reads when children are running and nothing has been heard for a
	 * full interval, which is the fallback a pi-subagents without the notices
	 * runs on — and the safety net a missed notice falls back to.
	 */
	function armLiveWatchdog(): void {
		const generation = liveGeneration;
		if (livePollTimer !== undefined) clearTimeout(livePollTimer);
		livePollTimer = setTimeout(() => {
			livePollTimer = undefined;
			if (liveUnsupported || generation !== liveGeneration) return;
			// A triggered read is out: it will refresh the view itself, and its
			// result re-arms the watcher, so queue behind it rather than reading
			// beside it.
			if (livePollInFlight) {
				liveQueued = true;
				return;
			}
			startLiveRead();
		}, liveWatchdogMs);
		livePollTimer.unref?.();
	}

	/**
	 * Read the tokens of every child that is still running, from the status
	 * pi-subagents keeps for its own widgets.
	 *
	 * The untargeted reply's fleet view lists exactly the active children — a
	 * finished child drops out — with per-child tokens that move as each of its
	 * turns ends. Workflow runs appear there as one aggregate row, so each of
	 * them is asked separately for its steps, and only the steps still running
	 * are counted: the finished ones are already in the cost report. A child
	 * that left the view with no completion notice behind it finished quietly,
	 * mid-workflow, and is held at its last total until a report adopts it.
	 */
	async function pollLiveChildren(generation: number): Promise<void> {
		const data = await requestRpcData(SUBAGENTS.rpc, "status", {}, STATUS_TIMEOUT_MS);
		if (generation !== liveGeneration) return;
		const fleet = parseFleetView(isRecord(data) ? data.fleet : undefined, isRecord(data) ? data.asyncSnapshot : undefined);
		if (fleet === undefined) {
			// The bridge answered, but not with a fleet view: the installed
			// pi-subagents predates it. Further triggers are ignored until the
			// readiness notice or a fresh session loads a version that has one.
			liveUnsupported = true;
			return;
		}
		const entries = fleet.entries;
		for (const workflowRunId of fleet.workflowRuns) {
			const steps = await requestRpcData(SUBAGENTS.rpc, "status", { id: workflowRunId }, STATUS_TIMEOUT_MS);
			if (generation !== liveGeneration) return;
			entries.push(...workflowStepEntries(workflowRunId, steps));
		}
		// A child that left the view with no completion notice behind it finished
		// quietly, mid-workflow: hold its last total until a report adopts it. A
		// completion notice already forced that report, so its children are
		// counted — holding them would count them twice.
		for (const [key, entry] of liveChildren) {
			if (!entries.some((candidate) => candidate.key === key) && !completionNoticeSincePoll) heldChildren.set(key, entry);
		}
		completionNoticeSincePoll = false;
		liveChildren.clear();
		for (const entry of entries) liveChildren.set(entry.key, entry);
		liveTruncated = fleet.truncated;
		refreshChildSnapshot();
		// Something is still running — a child the fleet lists, or a `subagent`
		// call open ahead of its child's registration: the watcher holds the
		// fallback cadence until a notice — or its own next read — replaces it.
		// Nothing listed and nothing open means nothing is left to read.
		if (fleet.totalActive > 0 || openSubagentCalls > 0) armLiveWatchdog();
	}

	/** Drop the scheduled live read and everything the live views held. */
	function resetLiveUsage(): void {
		liveGeneration++;
		stopChildRate();
		if (livePollTimer !== undefined) {
			clearTimeout(livePollTimer);
			livePollTimer = undefined;
		}
		liveChildren.clear();
		subflowLive.clear();
		subflowRunning.clear();
		countedAsks.clear();
		heldChildren.clear();
		childRateSeen.clear();
		state.model.setLiveChildren(0);
		liveTruncated = false;
		completionNoticeSincePoll = false;
		liveQueued = false;
		openSubagentCalls = 0;
	}

	/**
	 * Whether a pi-subflow notice belongs to the session this extension is
	 * measuring. A notice from another session is not this session's child; one
	 * that names no session is read as this session's, because the bus carries
	 * writable data rather than a schema.
	 */
	/**
	 * True when a payload names a session other than this one.
	 *
	 * Every pi-subflow event and every answer it sends carries the session it
	 * belongs to. A payload that names none is treated as this session's: older
	 * builds and the notices of a bare bus have nothing to compare.
	 */
	function fromAnotherSession(data: unknown): boolean {
		const sessionId = state.ctx?.sessionManager.getSessionId();
		if (sessionId === undefined || !isRecord(data)) return false;
		return data.sessionId !== undefined && data.sessionId !== sessionId;
	}

	function fromThisSession(data: unknown): data is Record<string, unknown> {
		if (state.ctx?.sessionManager.getSessionId() === undefined || !isRecord(data)) return false;
		return !fromAnotherSession(data);
	}

	/**
	 * Keep one pi-subflow ask's live total.
	 *
	 * The event carries the ask's cumulative usage after every child turn and
	 * once at finish, so it replaces whatever the ask reported before instead of
	 * adding to it. The key carries the ask as well as its run, because one run
	 * settles many asks, and the source prefix keeps the two engines apart. A
	 * replay or a cache hit consumed nothing: it leaves the live view rather
	 * than entering it, and a report that already counts the ask is the newer
	 * word, so a last event cannot add it a second time.
	 *
	 * A settled ask leaves the live view once its final total has been fed. The
	 * cost report cannot be what retires it: an ask that was billed and reported
	 * nothing is counted in `unresolvedAsyncChildren` instead of being listed in
	 * `children`, so waiting for the report would leave a child that no longer runs
	 * counted for the rest of the session — and with it the stale mark and the
	 * sinking clock, long after the last child ended.
	 */
	function trackSubflowUsage(data: unknown): void {
		if (!fromThisSession(data)) return;
		const key = subflowAskKey(data.runId, data.askId);
		if (key === undefined) return;
		const settled = SETTLED_ASK_STATES.has(String(data.state));
		if (settled) {
			subflowRunning.delete(key);
		} else {
			subflowRunning.add(key);
			// An ask that is running again is a new attempt: a report that counted its
			// previous one must not keep this attempt's output out of the series.
			countedAsks.delete(key);
		}
		if (countedAsks.has(key)) return;
		if (data.billed !== true) {
			if (subflowLive.delete(key)) refreshChildSnapshot();
			return;
		}
		const usage = isRecord(data.usage) ? data.usage : undefined;
		// A notice without a total is not a total of zero: storing one would make the
		// next real total read as a restart and replay it from zero.
		if (usage === undefined) return;
		subflowLive.set(key, {
			key,
			output: usageField(usage, "output"),
			input: usageField(usage, "input"),
			cacheRead: usageField(usage, "cacheRead"),
		});
		refreshChildSnapshot();
		if (!settled) return;
		// The refresh above fed the final growth; the entry itself must not outlive
		// the ask it describes.
		subflowLive.delete(key);
		refreshChildSnapshot();
	}

	/**
	 * Listen for the notices of both engines, which also arrive after a `/reload`
	 * of either extension. The subscriptions outlive session switches, so they
	 * are re-armed rather than stacked: `session_start` fires for every session
	 * the process opens.
	 *
	 * pi-subagents' notices start and stop the live reads, and its readiness
	 * notice asks for the accounting again. pi-subflow pushes its live usage with
	 * the events themselves, so its notices only say when the settled account
	 * has moved: readiness and a settled ask ask at once, while a changed job view
	 * asks only when no request is already outstanding.
	 */
	function subscribeChildSources(): void {
		const bus = pi.events;
		if (!bus) return;
		for (const unsubscribe of state.busSubscriptions.splice(0)) unsubscribe();
		state.busSubscriptions.push(
			bus.on(SUBAGENT_RPC_READY, () => {
				// A reloaded bridge may be a newer pi-subagents than the one that
				// answered before, so the fleet view deserves a second chance.
				liveUnsupported = false;
				requestChildUsage(SUBAGENTS, true);
			}),
		);
		state.busSubscriptions.push(bus.on(SUBAGENT_ASYNC_STARTED, () => triggerLiveRead(true)));
		state.busSubscriptions.push(
			bus.on(SUBAGENT_ASYNC_COMPLETE, () => {
				// The finished child's accounting is final now, and siblings may
				// still be going: force the report so the child changes hands
				// without a dip or a double count, and keep reading the rest.
				completionNoticeSincePoll = true;
				requestChildUsage(SUBAGENTS, true);
				triggerLiveRead(true);
			}),
		);
		state.busSubscriptions.push(
			bus.on(SUBAGENT_JOBS_CHANGED, () => {
				// pi-subagents says its view of the running children changed — a
				// run started, moved on, produced tokens, or finished — which is the
				// whole reason a cadence existed: read because something changed.
				triggerLiveRead();
			}),
		);
		const subflowReady = (data: unknown) => {
			if (fromThisSession(data)) requestChildUsage(SUBFLOW, true);
		};
		// The event surface announces readiness, and so does the RPC server: a
		// consumer that loaded after either notice still has the other.
		state.busSubscriptions.push(bus.on(SUBFLOW_READY, subflowReady));
		state.busSubscriptions.push(bus.on(SUBFLOW_RPC_READY, subflowReady));
		state.busSubscriptions.push(bus.on(SUBFLOW_USAGE, trackSubflowUsage));
		state.busSubscriptions.push(
			bus.on(SUBFLOW_CHILD, (data) => {
				if (!fromThisSession(data)) return;
				const key = subflowAskKey(data.runId, data.askId);
				const now = Date.now();
				const askState = String(data.state);
				const settled = SETTLED_ASK_STATES.has(askState);
				const usage = isRecord(data.usage) ? data.usage : undefined;
				// The notice is news from the ask: it says whether the child still runs and
				// what it has spent. A first notice may already carry a total — a resumed
				// run, or a sighting taken after the ask started — and that total is a
				// baseline, not output this instance watched arrive.
				if (key !== undefined) {
					if (settled) subflowRunning.delete(key);
					else subflowRunning.add(key);
					if (!childRateSeen.has(key) && usage !== undefined) {
						childRateSeen.set(key, { output: usageField(usage, "output"), at: now });
					}
				}
				// An ask that settled is the moment its usage becomes final. The read
				// waits a microtask: the engine announces the settle just before it
				// writes the row the report counts. Every settle of the tick shares
				// that one read, because the report is computed after all of them.
				if (settled) {
					if (subflowReadQueued) return;
					subflowReadQueued = true;
					queueMicrotask(() => {
						subflowReadQueued = false;
						requestChildUsage(SUBFLOW, true);
					});
					return;
				}
				// A running ask the live map does not hold yet still holds the clock: the
				// child a user waits on is exactly the one that has said nothing.
				if (key !== undefined && !subflowLive.has(key)) refreshChildSnapshot();
			}),
		);
		state.busSubscriptions.push(
			bus.on(SUBFLOW_JOBS_CHANGED, (data) => {
				if (fromThisSession(data)) requestChildUsage(SUBFLOW);
			}),
		);
	}

	/**
	 * Point the trace at the configured resolution. The bar count follows from
	 * the tick and the window, so the pair always describes a real time span.
	 */
	function applyResolution(): void {
		const tick = resolutionMs(state.prefs.tick, TICK_CHOICES) ?? 1000;
		const span = resolutionMs(state.prefs.window, WINDOW_CHOICES) ?? 32_000;
		state.model.configure({ bucketMs: tick, buckets: Math.max(4, Math.round(span / tick)) });
	}

	/** Persist the preferences so they survive a reload in this session. */
	function savePrefs(): void {
		pi.appendEntry(PREFS_ENTRY_TYPE, { ...state.prefs });
	}

	pi.on("session_start", async (_event, ctx) => {
		state.ctx = ctx;
		const persisted = readPersistedState(ctx);
		state.prefs = { ...DEFAULT_PREFS, ...persisted.prefs };
		// The fresh session owns nothing yet: whatever the previous session was
		// reading belongs to its model, and its outstanding replies must not land
		// in this one.
		resetLiveUsage();
		liveUnsupported = false;
		resetCostUsage();
		// Seed from this session's own history, so statistics cover the whole
		// session instead of only the part observed since the last load.
		const model = new SessionRateModel({ childStaleMs: timing.childStaleMs });
		for (const record of persisted.records) model.mergeRecord(record);
		// Applying the resolution points the fresh model at the configured trace and
		// restarts it. The live series needs no starting: a new model has no history,
		// and it takes its clock from the first observation that reaches it.
		setModel(model);
		state.lastRenderAt = 0;
		render(true);
		// The bus subscriptions are process-wide but the model is per session, so
		// they are re-armed here and a fresh report is asked of each engine: either
		// may have loaded before or after this extension, and its report walks
		// whatever branch is current, which also restores the numbers after a
		// `/reload`.
		subscribeChildSources();
		for (const source of CHILD_SOURCES) requestChildUsage(source);
	});

	pi.on("turn_start", async () => {
		// The wait the user perceives starts here, before the request is sent.
		state.turnStartedAt = Date.now();
		state.lastStepEndedAt = state.turnStartedAt;
	});

	pi.on("message_start", async (event, ctx) => {
		// Measurement continues while the line is hidden: turning the display off
		// should not punch a silent hole in the session statistics.
		if (event.message.role !== "assistant") return;
		state.ctx = ctx;
		const now = Date.now();
		// A reference that was never set means this message started before the
		// extension saw the turn begin, and the model falls back to the message
		// start rather than measuring from the epoch.
		const from = Math.max(state.turnStartedAt, state.lastStepEndedAt);
		state.model.beginMessage(now, from > 0 ? from : undefined);
	});

	pi.on("message_update", async (event, ctx) => {
		state.ctx = ctx;
		if (!state.model.isMessageActive) return;
		const delta = deltaText(event.assistantMessageEvent);
		if (delta) state.model.addDelta(delta, Date.now());
		render(false);
	});

	pi.on("message_end", async (event, ctx) => {
		if (event.message.role !== "assistant") return;
		state.ctx = ctx;
		const record = state.model.endMessage(Date.now(), outputTokens(event.message));
		if (!record) return;
		// Persist the measurement so a later run, reload, or resume includes it.
		// Entries without a renderer stay out of the transcript and the context.
		pi.appendEntry(RECORD_ENTRY_TYPE, toEntry(record));
		state.lastStepEndedAt = Date.now();
		render(true);
	});

	// Tool calls produce no output tokens. Observing the clock lets the smoothed
	// rate decay, while the trace keeps its last shape instead of disappearing.
	pi.on("tool_execution_start", async (event, ctx) => {
		state.ctx = ctx;
		state.model.observe(Date.now());
		// A foreground child runs inside a `subagent` tool call, so the call
		// opening is the announcement that live reading should cover it, and the
		// call being open holds the fallback cadence until the fleet lists the
		// child — which matters exactly when nothing else will announce it.
		if (event.toolName === "subagent") {
			openSubagentCalls++;
			triggerLiveRead(true);
		}
		render(true);
	});

	// A foreground child reports its progress through updates to the tool call
	// hosting it — a foreground run is not a background job, so the job-view
	// notice never fires for it. Every update is a change worth reading the
	// live view for; the read is coalesced, so a child streaming updates at its
	// own pace still costs at most one read per window.
	pi.on("tool_execution_update", async (event, ctx) => {
		if (event.toolName !== "subagent") return;
		state.ctx = ctx;
		triggerLiveRead();
	});

	pi.on("tool_execution_end", async (event, ctx) => {
		state.ctx = ctx;
		// The next message's wait is measured from here, not from the turn start.
		state.lastStepEndedAt = Date.now();
		state.model.observe(state.lastStepEndedAt);
		// A finished foreground child lands in the session's tool result, so the
		// cost report can count it now; one more live read lets the fleet view
		// drop it, and the reads stop once nothing is left.
		if (event.toolName === "subagent") {
			openSubagentCalls = Math.max(0, openSubagentCalls - 1);
			completionNoticeSincePoll = true;
			requestChildUsage(SUBAGENTS, true);
			triggerLiveRead(true);
		}
		render(true);
	});

	// Compaction calls the model directly instead of running the agent loop: it
	// emits no message events, so no token can be watched as it streams. The wait
	// is still worth showing, and the provider's own usage arrives at the end.
	pi.on("session_before_compact", async () => {
		state.model.beginSilentCall("compaction", Date.now());
		render(true);
	});

	pi.on("session_compact", async (event) => {
		const record = state.model.endSilentCall(Date.now(), event.compactionEntry.usage?.output);
		if (record) pi.appendEntry(RECORD_ENTRY_TYPE, toEntry(record));
		render(true);
	});

	// A cancelled or failed compaction has no usage, and the time it took was a
	// wait rather than generation, so it contributes no record.
	pi.on("session_compact_failed", async () => {
		state.model.endSilentCall(Date.now());
		render(true);
	});

	// Branch summarization is the same shape as compaction: pi calls the model
	// directly, so nothing streams to extensions and the only measurement is the
	// end-to-end time around the provider's reported usage. A navigation that asks
	// for no summary is instant and never calls the model, so it opens no call.
	pi.on("session_before_tree", async (event) => {
		// The handler must return nothing: pi reads any value back as a summary to
		// inject, or as instructions to override.
		if (!event.preparation.userWantsSummary) return;
		state.model.beginSilentCall("branch-summary", Date.now());
		render(true);
	});

	pi.on("session_tree", async (event) => {
		// Fires for every navigation, with the summary entry only when one was
		// generated. Without a summary the call closes here and records nothing.
		const record = state.model.endSilentCall(Date.now(), event.summaryEntry?.usage?.output);
		if (record) pi.appendEntry(RECORD_ENTRY_TYPE, toEntry(record));
		render(true);
	});

	pi.on("agent_settled", async (_event, ctx) => {
		state.ctx = ctx;
		state.model.observe(Date.now());
		// A settled agent is the turn boundary the cost report asks to be read on:
		// children that finished during the turn are counted without a timer.
		for (const source of CHILD_SOURCES) requestChildUsage(source);
		render(true);
	});

	pi.on("session_info_changed", async (_event, ctx) => {
		state.ctx = ctx;
		render(true);
	});

	pi.on("session_shutdown", async () => {
		state.ctx = undefined;
		// A reply in flight belongs to a session that is over; the bump makes it
		// a no-op wherever it lands.
		resetCostUsage();
		resetLiveUsage();
		for (const unsubscribe of state.busSubscriptions.splice(0)) unsubscribe();
	});

	pi.registerCommand("token-rate", {
		description: "Live output-token meter: on/off, position, detail, tick, window, stats",
		// pi replaces the whole argument text with the chosen `value`, not just
		// the last word, so a two-word completion has to carry the subcommand
		// with it: `position b` must complete to `position below`, not `below`.
		getArgumentCompletions: (prefix) => {
			// Matching is case-insensitive, but the value is sliced out of the
			// original text so what the user typed is preserved.
			const lowered = prefix.toLowerCase();
			// A trailing space means a new word has started, which is what tells
			// "position" (still typing the subcommand) from "position " (typing its
			// argument).
			const startingWord = /\s$/.test(prefix);
			const words = lowered.trim().split(/\s+/).filter(Boolean);
			const [action = ""] = words;
			const typingArgument = isChoiceAction(action) && (startingWord || words.length > 1);
			// The word being completed: the last one typed, or nothing yet when a
			// space has just been entered.
			const completing = startingWord ? "" : (words[words.length - 1] ?? "");
			// Everything before that word, which the value has to repeat.
			const head = prefix.slice(0, prefix.length - completing.length);
			const candidates = typingArgument ? CHOICES[action] : Object.keys(ACTIONS);
			const items = candidates
				.filter((candidate) => candidate.startsWith(completing))
				// While a prefix is being typed, an exact match comes first and then
				// the shortest, so "2" offers "2s" before "250ms". With no prefix the
				// declared order is kept, which is the readable one.
				.sort(completing === "" ? () => 0 : (a, b) => Number(b === completing) - Number(a === completing) || a.length - b.length)
				.map((candidate) => ({
					// A subcommand that takes an argument gets a trailing space, so
					// the next Tab completes that argument instead of repeating the
					// subcommand.
					value: typingArgument ? `${head}${candidate}` : `${head}${candidate}${candidate in CHOICES ? " " : ""}`,
					label: candidate,
					// The default is marked in the completion list too, so the value that
					// needs no argument is visible before it is typed.
					description: typingArgument
						? candidate === DEFAULT_CHOICE[action]
							? "default"
							: undefined
						: ACTIONS[candidate as Action],
				}));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const [action = "", argument = ""] = args.trim().toLowerCase().split(/\s+/);
			state.ctx = ctx;
			// Set when the command changed a setting, so the reply can name it.
			let change: string | undefined;

			if (action === "help") {
				ctx.ui.notify(helpText(), "info");
				return;
			}
			if (action === "stats") {
				// The report names the configuration it was collected under, so the readings
				// can be read without a second command.
				ctx.ui.notify(state.view.summary(Date.now(), { enabled: state.prefs.enabled, position: state.prefs.position }), "info");
				return;
			}
			if (action === "reset") {
				// Emptied in place rather than replaced, so the trace resolution and the
				// learned calibration survive the reset.
				state.model.reset();
				render(true);
				ctx.ui.notify("Token rate statistics cleared for this run (records already stored in the session are kept)", "info");
				return;
			}
			if (action === "") {
				state.prefs.enabled = !state.prefs.enabled;
			} else if (action === "on" || action === "off") {
				state.prefs.enabled = action === "on";
			} else if (isChoiceAction(action)) {
				const allowed = CHOICES[action];
				if (!(allowed as readonly string[]).includes(argument)) {
					// The usage line names the default too, so a mistyped value can be
					// corrected without a second command.
					ctx.ui.notify(`Usage: /token-rate ${action} ${choiceList(action)}`, "warning");
					return;
				}
				if (action === "position") {
					state.prefs.position = argument as Position;
					change = `Position: ${argument} the editor`;
				} else if (action === "detail") {
					state.prefs.detail = argument as DetailLevel;
					state.view.detailLevel = state.prefs.detail;
					change = `Detail: ${argument}`;
				} else if (action === "tick") {
					state.prefs.tick = argument;
					applyResolution();
					change = `Tick: ${argument} per bar`;
				} else {
					state.prefs.window = argument;
					applyResolution();
					change = `Window: ${argument} of history`;
				}
			} else {
				ctx.ui.notify(`Unknown option "${action}". Run /token-rate help for the list.`, "warning");
				return;
			}

			savePrefs();
			render(true);
			ctx.ui.notify(describePrefs(change), "info");
		},
	});

	/**
	 * What changed, echoed after every command.
	 *
	 * The line leads with the change rather than the whole state, so a setting
	 * command confirms itself even while the display is off, and the readings
	 * follow so the effect can be judged without waiting for the next message.
	 */
	function describePrefs(change?: string): string {
		const { enabled, position, detail, tick, window: span } = state.prefs;
		const reading = state.view.reading(Date.now());
		const headline = change === undefined ? `Token rate ${enabled ? "on" : "off"}` : change;
		// A hidden line is stated plainly, with the one command that brings it
		// back, rather than leaving the reader to work it out.
		const hidden = enabled ? "" : " · display is off, /token-rate on to show it";
		return [
			`${headline}${hidden}`,
			`${position} the editor · detail ${detail} · ${reading.bars} bars of ${tick} (${span})`,
			`now ${reading.rate} · session ${reading.session}`,
		].join("\n");
	}

	/**
	 * The full option list with the current state on top, so one screen answers
	 * both "what can this do" and "what is it doing now".
	 */
	function helpText(): string {
		const { enabled, position, detail, tick, window: span } = state.prefs;
		const reading = state.view.reading(Date.now());
		const lines = [
			"/token-rate — live output-token meter",
			"",
			`  state    ${enabled ? `on · ${position} the editor · detail ${detail}` : "off"}`,
			`  trace    ${reading.bars} bars of ${tick} (${span})`,
			// Readings mean nothing while the line is hidden.
			...(enabled ? [`  now      ${reading.rate} live · ${reading.session} session average`] : []),
			"",
			"  usage    /token-rate [option] [value]",
			"",
		];
		// The column is derived from the longest name so a new option cannot end
		// up with its arguments glued to it.
		const column = Math.max(...Object.keys(ACTIONS).map((action) => action.length)) + 2;
		for (const [action, description] of Object.entries(ACTIONS)) {
			lines.push(`  ${action.padEnd(column)}${description}`);
		}
		lines.push(
			`  ${"(none)".padEnd(column)}toggle the line`,
			"",
			"  Options accept Tab completion. Changing tick or window restarts the",
			"  trace and keeps the statistics. Rates marked ~ are not a fresh provider",
			"  report: they are estimated from stream deltas, still hold a subagent's",
			"  turn, or are held from one that has gone quiet.",
		);
		return lines.join("\n");
	}
}

/**
 * Read the rate records and display preferences this session already
 * holds, so statistics cover the whole session rather than starting at the
 * last load. One walk of the branch serves both readers.
 */
function readPersistedState(ctx: ExtensionContext): { records: MessageRecord[]; prefs: Partial<DisplayPrefs> } {
	const records: MessageRecord[] = [];
	const prefs: Partial<DisplayPrefs> = {};
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom") continue;
		if (entry.customType === RECORD_ENTRY_TYPE) {
			const record = parseRecordEntry(entry.data);
			if (record) records.push(record);
		} else if (entry.customType === PREFS_ENTRY_TYPE) {
			applyPrefsEntry(entry.data, prefs);
		}
	}
	return { records, prefs };
}

/** One stored rate record; undefined for an entry this version cannot read back. */
function parseRecordEntry(data: unknown): MessageRecord | undefined {
	const entry = data as Partial<RateRecordEntry> | undefined;
	if (!entry || typeof entry.tokens !== "number" || typeof entry.elapsedMs !== "number") return undefined;
	return {
		tokens: entry.tokens,
		elapsedMs: entry.elapsedMs,
		// Times measured from the old reference are dropped rather than mixed
		// in with the current definition.
		ttftMs: entry.ttftFrom === "turn" && typeof entry.ttftMs === "number" ? entry.ttftMs : undefined,
		ttftFrom: entry.ttftFrom,
		// A buffered response has to stay out of the peak and the spread across a
		// reload too: the record that is read back has to be the record that was
		// written, or the rate it was held back from reappears with no caveat.
		frontLoadedFirstChunk: entry.frontLoadedFirstChunk === true ? true : undefined,
		peakRate: 0,
		exact: entry.exact === true,
		// An unknown kind is dropped rather than trusted: the session file is
		// writable data, and a record that cannot be identified is not one this
		// version knows how to keep out of the rates.
		kind: entry.kind === "compaction" || entry.kind === "branch-summary" ? entry.kind : undefined,
	};
}

/** Fold one stored preferences entry into `prefs`; later entries win, as the branch order makes them newer. */
function applyPrefsEntry(data: unknown, prefs: Partial<DisplayPrefs>): void {
	const entry = data as Partial<DisplayPrefs> | undefined;
	if (!entry) return;
	if (typeof entry.enabled === "boolean") prefs.enabled = entry.enabled;
	if (entry.position === "above" || entry.position === "below") prefs.position = entry.position;
	if (entry.detail && (DETAIL_LEVELS as readonly string[]).includes(entry.detail)) prefs.detail = entry.detail;
	if (entry.tick && entry.tick in TICK_CHOICES) prefs.tick = entry.tick;
	if (entry.window && entry.window in WINDOW_CHOICES) prefs.window = entry.window;
}

/** Strip undefined fields so the stored entry stays small. */
function toEntry(record: MessageRecord): RateRecordEntry {
	return {
		tokens: record.tokens,
		elapsedMs: record.elapsedMs,
		...(record.ttftMs === undefined ? {} : { ttftMs: record.ttftMs }),
		exact: record.exact,
		...(record.ttftFrom === undefined ? {} : { ttftFrom: record.ttftFrom }),
		...(record.frontLoadedFirstChunk ? { frontLoadedFirstChunk: true } : {}),
		...(record.kind === undefined ? {} : { kind: record.kind }),
	};
}

/** Token text carried by one assistant stream event, or undefined. */
function deltaText(event: { type: string; delta?: string }): string | undefined {
	if (event.type === "text_delta" || event.type === "thinking_delta" || event.type === "toolcall_delta") {
		return event.delta;
	}
	return undefined;
}

/** Provider-reported output tokens, when the message carries usage. */
function outputTokens(message: unknown): number | undefined {
	const usage = (message as { usage?: { output?: number } } | null)?.usage;
	return typeof usage?.output === "number" ? usage.output : undefined;
}

/** True when the value is a record and not an array or `null`. */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A finite non-negative number, or undefined: the bus carries writable data. */
function nonNegativeNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * One field of a usage block, defaulting to zero rather than rejecting the
 * report: a field an engine did not write is an absence, not a corruption.
 */
function usageField(block: Record<string, unknown> | undefined, field: string): number {
	return nonNegativeNumber(block?.[field]) ?? 0;
}

/**
 * Finalized child accounting read out of pi-subagents' `cost` reply.
 *
 * The reply is data from another extension on the process event bus, so it is
 * validated the way session entries are: a report that cannot be identified is
 * not one this version knows how to count, and undefined means exactly that —
 * an account with nothing in it is a valid, empty report, so the segment can
 * drop what a branch switch made stale. Each child is keyed by what identifies
 * it best under the source's prefix, so the entries stay one child each and
 * can never collide with another engine's. A report that predates per-child
 * entries is read as one aggregate entry.
 */
function parseSubagentCostReport(data: unknown): CostChildUsage | undefined {
	if (!isRecord(data)) return undefined;
	const unresolved = nonNegativeNumber(data.unresolvedAsyncChildren) ?? 0;
	if (Array.isArray(data.children)) {
		const entries: ChildUsageEntry[] = [];
		for (const [index, child] of data.children.entries()) {
			if (!isRecord(child)) continue;
			const usage = isRecord(child.usage) ? child.usage : undefined;
			const key =
				typeof child.runId === "string" && child.runId
					? `pi-subagents:cost:run:${child.runId}`
					: typeof child.sessionFile === "string" && child.sessionFile
						? `pi-subagents:cost:session:${child.sessionFile}`
						: `pi-subagents:cost:child:${index}`;
			entries.push({
				key,
				output: usageField(usage, "output"),
				input: usageField(usage, "input"),
				cacheRead: usageField(usage, "cacheRead"),
			});
		}
		return { entries, unresolved };
	}
	// The aggregate-only shape: without a number to read there is no report.
	const childTotal = isRecord(data.childTotal) ? data.childTotal : undefined;
	const output = nonNegativeNumber(childTotal?.output);
	if (output === undefined) return undefined;
	return {
		entries: [
			{
				key: "pi-subagents:cost:total",
				output,
				input: usageField(childTotal, "input"),
				cacheRead: usageField(childTotal, "cacheRead"),
			},
		],
		unresolved,
	};
}

/**
 * The key of one pi-subflow ask: the source prefix, then its run and its id,
 * which no separator of theirs can blur. `undefined` when both are not named.
 */
function subflowAskKey(runId: unknown, askId: unknown): string | undefined {
	if (typeof runId !== "string" || !runId || typeof askId !== "string" || !askId) return undefined;
	return `pi-subflow:ask:${JSON.stringify([runId, askId])}`;
}

/**
 * Finalized child accounting read out of pi-subflow's `cost` reply.
 *
 * pi-subflow settles many asks under one run, so a child is keyed by its ask
 * as well as its run: a key per run would fold a workflow's asks into one
 * child. The key is the one the live events use too, so a report retires the
 * live total of exactly the asks it counts. Its `parent` total is ignored:
 * this extension measures the parent session itself, and counting it here
 * would double it. An ask that was replayed or cached is skipped as well: it
 * consumed nothing now, so it is no child to count.
 */
function parseSubflowCostReport(data: unknown): CostChildUsage | undefined {
	if (!isRecord(data) || !Array.isArray(data.children)) return undefined;
	const entries: ChildUsageEntry[] = [];
	for (const [index, child] of data.children.entries()) {
		if (!isRecord(child)) continue;
		// A replayed or cached ask was billed where it first ran, and the report
		// zeroes its usage: it would inflate the child count with nothing to show.
		if (child.billed === false) continue;
		const usage = isRecord(child.usage) ? child.usage : undefined;
		const key =
			subflowAskKey(child.runId, child.askId) ??
			(typeof child.sessionFile === "string" && child.sessionFile
				? `pi-subflow:cost:session:${child.sessionFile}`
				: `pi-subflow:cost:child:${index}`);
		entries.push({
			key,
			output: usageField(usage, "output"),
			input: usageField(usage, "input"),
			cacheRead: usageField(usage, "cacheRead"),
		});
	}
	return { entries, unresolved: nonNegativeNumber(data.unresolvedAsyncChildren) ?? 0 };
}

/** The fleet view of a status reply: the children that are still running. */
interface FleetView {
	/** Running children with their cumulative tokens, keyed per source. */
	entries: ChildUsageEntry[];
	/** Whether the view was bounded and omitted children. */
	truncated: boolean;
	/** Active children the view knows about, skipped aggregate rows included. */
	totalActive: number;
	/** Async workflow runs that are still going, by run id. */
	workflowRuns: string[];
}

/**
 * Read the live fleet view out of a `status` reply.
 *
 * The fleet lists exactly the children pi-subagents still counts as active — a
 * finished child drops out — with the cumulative tokens its own widgets draw.
 * Rows named after a run mode rather than an agent are skipped: their tokens
 * aggregate the whole run, finished children included. The run ids the
 * snapshot still reports as going are what the aggregate workflow rows are
 * replaced with. Undefined means the reply carried no fleet view at all.
 */
function parseFleetView(fleet: unknown, snapshot: unknown): FleetView | undefined {
	if (!isRecord(fleet)) return undefined;
	const entries: ChildUsageEntry[] = [];
	for (const entry of Array.isArray(fleet.entries) ? fleet.entries : []) {
		if (!isRecord(entry)) continue;
		const agent = typeof entry.agent === "string" ? entry.agent : "";
		if (AGGREGATE_FLEET_AGENTS.has(agent)) continue;
		if (typeof entry.key !== "string" || !entry.key) continue;
		const tokens = isRecord(entry.tokens) ? entry.tokens : undefined;
		entries.push({
			key: `pi-subagents:fleet:${entry.key}`,
			output: usageField(tokens, "output"),
			input: usageField(tokens, "input"),
			// The fleet view carries no cache split; its input is the raw input.
			cacheRead: 0,
		});
	}
	const workflowRuns: string[] = [];
	if (isRecord(snapshot) && Array.isArray(snapshot.runs)) {
		for (const run of snapshot.runs) {
			if (!isRecord(run) || run.kind !== "workflow") continue;
			if (!ACTIVE_RUN_STATES.has(String(run.state))) continue;
			if (typeof run.id === "string" && run.id) workflowRuns.push(run.id);
		}
	}
	return {
		entries,
		truncated: (nonNegativeNumber(fleet.omitted) ?? 0) > 0,
		totalActive: nonNegativeNumber(fleet.totalActive) ?? entries.length,
		workflowRuns,
	};
}

/**
 * Read a workflow's running steps out of a targeted `status` reply.
 *
 * A workflow run is one fleet row whose tokens cover every child it has
 * finished, so the per-child totals come from the run's own steps instead:
 * exactly the steps still running are counted, because the finished ones are
 * already in the cost report. Step tokens are cumulative per step and move as
 * each of the step's turns ends.
 */
function workflowStepEntries(runId: string, data: unknown): ChildUsageEntry[] {
	const details = isRecord(data) ? data.details : undefined;
	const steps = isRecord(details) && Array.isArray(details.steps) ? details.steps : [];
	const entries: ChildUsageEntry[] = [];
	for (const [index, step] of steps.entries()) {
		if (!isRecord(step) || !ACTIVE_RUN_STATES.has(String(step.status))) continue;
		const tokens = isRecord(step.tokens) ? step.tokens : undefined;
		const stepKey =
			typeof step.workflowKey === "string" && step.workflowKey
				? step.workflowKey
				: typeof step.runId === "string" && step.runId
					? step.runId
					: `step:${index}`;
		entries.push({
			key: `pi-subagents:workflow:${runId}:${stepKey}`,
			output: usageField(tokens, "output"),
			input: usageField(tokens, "input"),
			cacheRead: usageField(tokens, "cacheRead"),
		});
	}
	return entries;
}
