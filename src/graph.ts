// The person's understanding graph, rebuilt from the ledger.
//
// Reasoning layer (Discourse Graphs schema): query, claim (the person's own words), passage (evidence)
// and source nodes, joined by "informs", "addresses", "supports", "opposes" and "from" edges.
// A passage a judged claim left out "informs" the query the claim addresses and has no edge to the claim.
// Dependency layer: hidden "needs" edges between passages, and "restates" edges between passages that state the same
// idea, all proposed by the guide. Each link keeps every proposal of it and the query it was proposed under.
// Agreement is counted per unit: proposals of links whose passages share text at both ends agree.
// State (Knowledge Space Theory): the passages offered next are those not walked through or understood whose
// prerequisites all are. Walking through a passage is reading it; understanding it is restating it in a note whose
// judgement the person accepted. Only understanding is evidence, and only understanding fades.
import { MultiDirectedGraph } from "graphology";
import { type Card, createEmptyCard, fsrs, type Grade, Rating } from "ts-fsrs";
import type { LedgerEvent } from "./ledger.ts";
import { type Ref, refKey, sourceOfUnit } from "./units.ts";

/** Below this estimated retention an understood unit has faded. Provisional. */
export const FADE = 0.7;
/** Review given when the person accepted a judgement that their note is supported by the passage. Provisional. */
export const SUPPORTED_RATING: Grade = Rating.Easy;
/** Review given when they accepted that their note contradicts the passage. Provisional. */
export const CONTRADICTED_RATING: Grade = Rating.Again;
/** Weight of a prerequisite when ordering what to offer: walked through, or understood. Provisional. */
export const WALKED_LINK_WEIGHT = 1;
export const UNDERSTOOD_LINK_WEIGHT = 2;
/**
 * A link holds everywhere once it and the links agreeing with it were proposed under this many distinct queries; a
 * weaker one only under a query one of them was proposed under. Provisional.
 */
export const STRONG_AGREEMENT = 2;

/** seen: search_map showed the guide a link agreeing with this one in the turn it proposed it, so it may be a copy, not a finding. */
export interface Need {
	passage: Ref;
	needs: Ref;
	seen?: true;
}

export interface Restate {
	passage: Ref;
	same: Ref;
	seen?: true;
}

/** One proposal of a link: when, under which query, and whether the guide had just been shown a link agreeing with it. */
interface LinkProposal {
	at: string;
	query?: string;
	seen?: true;
}

const shareText = (a: Ref, b: Ref) => a.some((unit) => b.includes(unit));
/** Two needs links agree when their passages share a unit of text and so do their prerequisites. */
export const needsAgree = (a: Need, b: Need) => shareText(a.passage, b.passage) && shareText(a.needs, b.needs);
/** Two restates links agree when each passage of one shares a unit of text with a passage of the other, either way round. */
export const restatesAgree = (a: Restate, b: Restate) =>
	(shareText(a.passage, b.passage) && shareText(a.same, b.same)) || (shareText(a.passage, b.same) && shareText(a.same, b.passage));

/**
 * Where the person stands with a passage. contradicted: a note they accepted contradicts it, and they have not read
 * it or shown it since. understood: shown in a note they accepted, not faded. faded: understood before, faded, not
 * read since. walked: read, not (or no longer) understood. restated: not itself, but a passage stating the same is
 * understood or walked through. new: none of these.
 */
export type PassageState = "contradicted" | "understood" | "faded" | "walked" | "restated" | "new";

/**
 * What the person did with one unit of text. Times are milliseconds. The card schedules understanding only: its due
 * time is when retention falls to FADE. A passage stands as all its units do, so a wider read covers the passages
 * inside it.
 */
interface UnitState {
	card?: Card;
	walkedAt?: number;
	understoodAt?: number;
	contradictedAt?: number;
}

type NodeAttributes =
	| { type: "source"; id: string }
	| { type: "passage"; ref: Ref }
	| { type: "query"; text: string; at: string }
	| { type: "claim"; text: string; at: string; judged?: boolean; missing?: string[] };

type EdgeAttributes = {
	type: "from" | "needs" | "restates" | "informs" | "addresses" | "supports" | "opposes";
	at: string;
	/** needs and restates only. */
	proposals?: LinkProposal[];
};

export interface Counts {
	passages: number;
	understood: number;
	/** Walked through and not understood now. */
	walked: number;
	faded: number;
	contradicted: number;
	needs: number;
	/** Strong needs links: agreement of at least STRONG_AGREEMENT, or proposed (or agreed with) under the current query. */
	strongNeeds: number;
	restates: number;
	claims: number;
	judged: number;
}

/** Due when retention falls to FADE, in whole days, with no same-day steps. */
const scheduler = fsrs({ request_retention: FADE, enable_short_term: false, enable_fuzz: false });
const passageKey = (ref: Ref) => `passage:${refKey(ref)}`;
const never = -Infinity;

function unitStands(s: UnitState | undefined, now: number): Exclude<PassageState, "restated"> {
	if (!s) return "new";
	const contradicted = s.contradictedAt ?? never;
	const walked = (s.walkedAt ?? never) > contradicted;
	if (s.card && (s.understoodAt ?? never) > contradicted) {
		const due = s.card.due.getTime();
		if (now < due) return "understood";
		return (s.walkedAt ?? never) >= due ? "walked" : "faded";
	}
	if (walked) return "walked";
	return s.contradictedAt === undefined ? "new" : "contradicted";
}
/** In place of a query: every restates link joins passages, however weak. */
const EVERY_LINK = Symbol("every link");

export class Understanding {
	readonly graph = new MultiDirectedGraph<NodeAttributes, EdgeAttributes>();
	private readonly units = new Map<string, UnitState>();
	/** Old unit ids whose text was edited, and the units that hold that text now. */
	private readonly alias: ReadonlyMap<string, string>;
	/** Restatement classes, per query that decides which restates links count. Cleared when the graph changes. */
	private classes = new Map<string | typeof EVERY_LINK, Map<string, string[]>>();
	/** Needs links by each unit of the passage that needs, restates links by each unit of both. Built when first asked for. */
	private linksByUnit?: Map<string, string[]>;
	/** The proposals agreeing with each link, by edge. Cleared when the graph changes. */
	private agreeing = new Map<string, LinkProposal[]>();
	/** Passages read under each query, which inform the notes written under it. */
	private readUnder = new Map<string, Set<string>>();
	private counter = 0;
	/** Claim node keys by note id, so a later judgement finds its claim. */
	private claims = new Map<string, string>();
	/** Judgements by id, waiting for the person's verdict. */
	private judgements = new Map<string, Extract<LedgerEvent, { kind: "judged" }>>();
	/** The person's latest verdict on each judgement: the refs they reject. */
	private verdicts = new Map<string, Set<string>>();
	/** Judgements applied in this build, each at its first verdict. */
	private applied = new Set<string>();
	/** Every event applied, so a verdict that replaces an earlier one can rebuild the graph as if it had been given then. */
	private history: LedgerEvent[] = [];
	private replaying = false;

	constructor(alias: ReadonlyMap<string, string> = new Map()) {
		this.alias = alias;
	}

	static fromLedger(events: readonly LedgerEvent[], alias?: ReadonlyMap<string, string>): Understanding {
		const u = new Understanding(alias);
		u.build(events);
		return u;
	}

	/** Builds from these events with every verdict already final, so a replaced verdict needs no second build. */
	private build(events: readonly LedgerEvent[]): void {
		this.history = [...events];
		for (const e of events) if (e.kind === "verdict") this.verdicts.set(e.judgement, new Set(e.rejects.map(refKey)));
		this.replaying = true;
		try {
			for (const e of events) this.apply(e);
		} finally {
			this.replaying = false;
		}
	}

	private rebuild(): void {
		this.graph.clear();
		this.units.clear();
		this.readUnder.clear();
		this.claims.clear();
		this.judgements.clear();
		this.applied.clear();
		this.counter = 0;
		this.build(this.history);
	}

	apply(event: LedgerEvent): void {
		if (!this.replaying) this.history.push(event);
		const at = event.at;
		const when = Date.parse(at);
		this.classes.clear();
		this.linksByUnit = undefined;
		this.agreeing.clear();
		if (event.kind === "query") {
			const key = `query:${event.id}`;
			if (!this.graph.hasNode(key)) this.graph.addNode(key, { type: "query", text: event.text, at });
		} else if (event.kind === "mapped") {
			const query = this.queryOf(event);
			for (const ref of event.paths) {
				const key = this.passage(ref, at);
				if (query) this.link(key, query, "informs", at);
			}
			const proposal = (seen?: true): LinkProposal => ({ at, query: event.query, ...(seen && { seen }) });
			for (const need of event.needs) this.addNeed(need, proposal(need.seen));
			for (const restate of event.restates ?? []) this.addRestate(restate, proposal(restate.seen));
		} else if (event.kind === "read") {
			const key = this.passage(event.path, at);
			for (const unit of this.stateOf(key)) unit.walkedAt = when;
			const query = this.queryOf(event) ?? "";
			if (!this.readUnder.has(query)) this.readUnder.set(query, new Set());
			this.readUnder.get(query)!.add(key);
		} else if (event.kind === "note") {
			const key = `claim:${++this.counter}`;
			this.graph.addNode(key, { type: "claim", text: event.text, at });
			this.claims.set(event.id, key);
			const query = this.queryOf(event);
			if (query) this.link(key, query, "addresses", at);
			for (const passage of this.readUnder.get(query ?? "") ?? []) this.link(passage, key, "informs", at);
			if (event.about) this.link(this.passage(event.about, at), key, "informs", at);
		} else if (event.kind === "judged") {
			this.judgements.set(event.id, event);
		} else if (event.kind === "verdict") {
			// A judgement counts from the person's first verdict on it, as their latest verdict says.
			if (!this.replaying) {
				this.verdicts.set(event.judgement, new Set(event.rejects.map(refKey)));
				if (this.applied.has(event.judgement)) return this.rebuild();
			}
			if (!this.applied.has(event.judgement)) this.applyJudgement(event.judgement, at);
		}
	}

	/** What the person kept of a judgement: supports understand, contradictions contradict, left-out passages inform. */
	private applyJudgement(id: string, at: string): void {
		const event = this.judgements.get(id);
		const claim = event && this.claims.get(event.note);
		if (!event || !claim) return;
		this.applied.add(id);
		const when = Date.parse(at);
		const rejected = this.verdicts.get(id) ?? new Set<string>();
		const kept = (refs: Ref[]) => refs.filter((ref) => !rejected.has(refKey(ref)));
		for (const ref of kept(event.supports)) {
			const key = this.passage(ref, at);
			this.link(key, claim, "supports", at);
			for (const unit of this.stateOf(key)) {
				this.review(unit, SUPPORTED_RATING, at);
				unit.understoodAt = when;
			}
		}
		for (const ref of kept(event.opposes)) {
			const key = this.passage(ref, at);
			this.link(key, claim, "opposes", at);
			for (const unit of this.stateOf(key)) {
				// Only a unit understood before gets the review, which shortens how long it holds when shown again.
				if (unit.card) this.review(unit, CONTRADICTED_RATING, at);
				unit.contradictedAt = when;
			}
		}
		const addressed = this.graph.filterOutEdges(claim, (_e, attrs) => attrs.type === "addresses").map((e) => this.graph.target(e));
		const missing: string[] = [];
		for (const ref of kept(event.missing)) {
			const key = this.passage(ref, at);
			missing.push(key);
			for (const query of addressed) this.link(key, query, "informs", at);
		}
		const attrs = this.graph.getNodeAttributes(claim);
		if (attrs.type === "claim") {
			// Judged: the person kept something of what the guide said of it.
			attrs.judged = kept([...event.supports, ...event.opposes, ...event.missing]).length > 0;
			attrs.missing = missing;
		}
	}

	/**
	 * The links among these that would make a circle, counting passages that restate each other as one, or that
	 * restate a passage they share text with. Empty lists mean they are safe to record.
	 */
	check(links: { needs?: readonly Need[]; restates?: readonly Restate[] }): { needs: Need[]; restates: Restate[] } {
		const trial = new Understanding(this.alias);
		trial.graph.import(this.graph);
		const proposal = { at: "" };
		return {
			needs: (links.needs ?? []).filter((need) => !trial.addNeed(need, proposal)),
			restates: (links.restates ?? []).filter((restate) => !trial.addRestate(restate, proposal)),
		};
	}

	/** Every passage in the graph. */
	passages(): Ref[] {
		return this.graph.filterNodes((_key, attrs) => attrs.type === "passage").map((key) => this.refOf(key));
	}

	/**
	 * A passage's links as search_map shows them: what it needs, what restates it, each with its agreement, and the
	 * texts of the queries it informs.
	 */
	linksOf(ref: Ref): { needs: { ref: Ref; agreement: number }[]; restates: { ref: Ref; agreement: number }[]; queries: string[] } {
		const key = passageKey(this.ids(ref));
		const empty = { needs: [], restates: [], queries: [] };
		if (!this.graph.hasNode(key)) return empty;
		const needs = this.graph.filterInEdges(key, (_e, attrs) => attrs.type === "needs").map((e) => ({
			ref: this.refOf(this.graph.source(e)),
			agreement: agreement(this.proposalsAgreeing(e)),
		}));
		const restates = this.graph.filterEdges(key, (_e, attrs) => attrs.type === "restates").map((e) => ({
			ref: this.refOf(this.graph.opposite(key, e)),
			agreement: agreement(this.proposalsAgreeing(e)),
		}));
		const queries = this.graph
			.filterOutEdges(key, (_e, attrs) => attrs.type === "informs")
			.flatMap((e) => {
				const attrs = this.graph.getNodeAttributes(this.graph.target(e));
				return attrs.type === "query" ? [attrs.text] : [];
			});
		return { needs, restates, queries };
	}

	/**
	 * One word for where the person stands with a passage: the worst of its units, so one contradicted unit
	 * contradicts it and one unread unit leaves it new. Under current, a passage restated by one they understand or
	 * walked through is restated.
	 */
	state(ref: Ref, now = new Date(), current?: string): PassageState {
		const own = this.own(ref, now);
		if (own !== "new" && own !== "faded") return own;
		const key = passageKey(this.ids(ref));
		if (this.graph.hasNode(key) && this.classOf(key, current).some((m) => m !== key && this.covered(this.refOf(m), now))) return "restated";
		return own;
	}

	/** Understood now: shown in a note they accepted, not faded, not contradicted since. */
	understands(ref: Ref, now = new Date()): boolean {
		return this.own(ref, now) === "understood";
	}

	/** Walked through or understood, so the passages that need it open. */
	covered(ref: Ref, now = new Date()): boolean {
		const own = this.own(ref, now);
		return own === "understood" || own === "walked";
	}

	private own(ref: Ref, now: Date): Exclude<PassageState, "restated"> {
		const states = this.ids(ref).map((u) => unitStands(this.units.get(u), now.getTime()));
		for (const worst of ["contradicted", "new", "faded", "walked"] as const) if (states.includes(worst)) return worst;
		return "understood";
	}

	/**
	 * The outer fringe within reach of the targets: passages among the targets and everything they depend on that
	 * are not covered (walked through or understood), and whose prerequisites all are. Passages that restate each
	 * other count as one step: what any of them needs, the step needs, since they state the same; covering any of them
	 * covers the step, and only one of them is offered. A link holds a
	 * passage back only when it is strong, or was proposed under the current query, so one stray link from an old
	 * query cannot block a passage for good. Passages that build on more of what the person covered come first
	 * (understood prerequisites and links more queries agree on weigh more); passages with no prerequisites, which
	 * attach to nothing, come last. With `available`, only passages it accepts (those in the open folder) are
	 * offered, and a prerequisite with no passage it accepts that is not covered holds nothing back, so no folder
	 * can be stuck behind text it does not have.
	 */
	fringe(
		targets: readonly Ref[],
		now = new Date(),
		options: { current?: string; available?: (ref: Ref) => boolean } = {},
	): Ref[] {
		const { current } = options;
		const available = (key: string) => options.available?.(this.refOf(key)) ?? true;
		const members = (key: string) => this.classOf(key, current);
		const gating = (key: string) =>
			this.graph.filterInEdges(key, (e, attrs) => attrs.type === "needs" && this.strong(e, current)).map((e) => this.graph.source(e));
		// A step needs what any of its passages needs.
		const stepGating = (key: string) => [...new Set(members(key).flatMap(gating))];
		const satisfied = (key: string) => members(key).some((m) => this.covered(this.refOf(m), now));
		const clear = (key: string) => satisfied(key) || !members(key).some(available);

		const reach: string[] = [];
		const seen = new Set<string>();
		const visit = (key: string) => {
			if (seen.has(key) || !this.graph.hasNode(key)) return;
			const all = members(key);
			for (const m of all) seen.add(m);
			// A step already covered needs nothing walked below it: whoever got past it is not sent back.
			if (satisfied(key)) return void reach.push(...all);
			// A step with no passage in this folder holds nothing back (see clear), so nothing below it is on the way.
			if (all.some(available)) for (const p of stepGating(key)) visit(p);
			reach.push(...all);
		};
		const targetKeys = new Set(targets.map((t) => passageKey(this.ids(t))));
		for (const key of targetKeys) visit(key);

		const strength = (key: string) =>
			this.graph.filterInEdges(key, (_e, attrs) => attrs.type === "needs").reduce((sum, e) => {
				const p = this.graph.source(e);
				if (!satisfied(p)) return sum;
				const weight = members(p).some((m) => this.understands(this.refOf(m), now)) ? UNDERSTOOD_LINK_WEIGHT : WALKED_LINK_WEIGHT;
				return sum + weight * Math.min(agreement(this.proposalsAgreeing(e)), 3);
			}, 0);
		const result: Array<{ ref: Ref; strength: number }> = [];
		const done = new Set<string>();
		for (const key of reach) {
			if (done.has(key)) continue;
			const all = members(key);
			for (const m of all) done.add(m);
			if (satisfied(key) || !stepGating(key).every(clear)) continue;
			// One passage per step: one the guide named for this query, else the best connected, else the first reached.
			const ready = all
				.filter(available)
				.map((m) => ({ key: m, target: targetKeys.has(m), strength: strength(m) }));
			const [best] = ready.sort((a, b) => Number(b.target) - Number(a.target) || b.strength - a.strength);
			if (best) result.push({ ref: this.refOf(best.key), strength: best.strength });
		}
		// Stable, so equally connected passages keep the order of the targets (the guide is asked to follow the
		// sources' teaching order), prerequisites first.
		return result.sort((a, b) => b.strength - a.strength).map((r) => r.ref);
	}

	/** current: the query whose own links count as strong, for strongNeeds. */
	counts(now = new Date(), current?: string): Counts {
		const counts: Counts = { passages: 0, understood: 0, walked: 0, faded: 0, contradicted: 0, needs: 0, strongNeeds: 0, restates: 0, claims: 0, judged: 0 };
		this.graph.forEachNode((_key, attrs) => {
			if (attrs.type === "claim") {
				counts.claims++;
				if (attrs.judged) counts.judged++;
			}
			if (attrs.type !== "passage") return;
			counts.passages++;
			const own = this.own(attrs.ref, now);
			if (own !== "new") counts[own]++;
		});
		this.graph.forEachEdge((edge, attrs) => {
			if (attrs.type === "needs") counts.needs++;
			if (attrs.type === "needs" && this.strong(edge, current)) counts.strongNeeds++;
			if (attrs.type === "restates") counts.restates++;
		});
		return counts;
	}

	private review(state: UnitState, rating: Grade, at: string): void {
		const when = new Date(at);
		state.card = scheduler.next(state.card ?? createEmptyCard(when), when, rating).card;
	}

	private ids(ref: Ref): Ref {
		return ref.map((u) => this.alias.get(u) ?? u);
	}

	/**
	 * The query an event names. An event that names none belongs to none: with one record across folders, the
	 * query asked last may be about other sources.
	 */
	private queryOf(event: { query?: string }): string | undefined {
		const id = event.query;
		return id && this.graph.hasNode(`query:${id}`) ? `query:${id}` : undefined;
	}

	private refOf(key: string): Ref {
		const attrs = this.graph.getNodeAttributes(key);
		if (attrs.type !== "passage") throw new Error(`${key} is not a passage`);
		return attrs.ref;
	}

	private stateOf(key: string): UnitState[] {
		return this.refOf(key).map((u) => {
			if (!this.units.has(u)) this.units.set(u, {});
			return this.units.get(u)!;
		});
	}

	private passage(given: Ref, at: string): string {
		const ref = this.ids(given);
		const key = passageKey(ref);
		if (!this.graph.hasNode(key)) {
			const source = `source:${sourceOfUnit(ref[0])}`;
			if (!this.graph.hasNode(source)) this.graph.addNode(source, { type: "source", id: sourceOfUnit(ref[0]) });
			this.graph.addNode(key, { type: "passage", ref });
			this.graph.addEdge(key, source, { type: "from", at });
		}
		return key;
	}

	private link(from: string, to: string, type: EdgeAttributes["type"], at: string, proposal?: LinkProposal): void {
		const edge = this.graph.findEdge(from, to, (_edge, attrs) => attrs.type === type);
		if (edge === undefined) this.graph.addEdge(from, to, { type, at, ...(proposal && { proposals: [proposal] }) });
		else if (proposal) {
			// Replaced, not pushed to: a trial graph made by check() shares its attribute objects with this one.
			const attrs = this.graph.getEdgeAttributes(edge);
			this.graph.replaceEdgeAttributes(edge, { ...attrs, proposals: [...(attrs.proposals ?? []), proposal] });
		}
	}

	/** Edges run from the prerequisite to the passage that needs it. Returns false if it would make a circle. */
	private addNeed(need: Need, proposal: LinkProposal): boolean {
		const dependent = this.passage(need.passage, proposal.at);
		const prerequisite = this.passage(need.needs, proposal.at);
		if (dependent === prerequisite) return true;
		// Passages that restate each other are one step, so a step cannot need itself through any of them.
		const step = this.classOf(prerequisite, EVERY_LINK);
		if (step.includes(dependent) || this.reaches(this.classOf(dependent, EVERY_LINK), prerequisite)) return false;
		this.link(prerequisite, dependent, "needs", proposal.at, proposal);
		return true;
	}

	/** Stored once, from the lower key to the higher. Returns false if the two share text or it would make a circle. */
	private addRestate(restate: Restate, proposal: LinkProposal): boolean {
		const [a, b] = [this.passage(restate.passage, proposal.at), this.passage(restate.same, proposal.at)].sort();
		if (a === b) return true;
		const units = new Set(this.refOf(a));
		if (this.refOf(b).some((u) => units.has(u))) return false;
		const [ca, cb] = [this.classOf(a, EVERY_LINK), this.classOf(b, EVERY_LINK)];
		if (!ca.includes(b) && (this.reaches(ca, b) || this.reaches(cb, a))) return false;
		this.link(a, b, "restates", proposal.at, proposal);
		this.classes.clear();
		return true;
	}

	/**
	 * The passages that restate this one, itself included, in key order. Only restates links strong under the
	 * current query join them, or every link, as circle checks need.
	 */
	private classOf(key: string, current: string | undefined | typeof EVERY_LINK): string[] {
		const memoKey = current === EVERY_LINK ? current : `q ${current ?? ""}`;
		if (!this.classes.has(memoKey)) this.classes.set(memoKey, new Map());
		const memo = this.classes.get(memoKey)!;
		if (memo.has(key)) return memo.get(key)!;
		const found = new Set([key]);
		for (const k of found) {
			this.graph.forEachEdge(k, (e, attrs, source, target) => {
				if (attrs.type !== "restates" || (current !== EVERY_LINK && !this.strong(e, current))) return;
				found.add(source === k ? target : source);
			});
		}
		const members = [...found].sort();
		for (const m of members) memo.set(m, members);
		return members;
	}

	/**
	 * Every proposal of this link and of the links agreeing with it: links of its kind whose passages share text with
	 * its own at each end. Passages stay exact; only agreement is counted per unit.
	 */
	private proposalsAgreeing(edge: string): LinkProposal[] {
		const memo = this.agreeing.get(edge);
		if (memo) return memo;
		if (!this.linksByUnit) {
			const index = new Map<string, string[]>();
			this.graph.forEachEdge((e, attrs, source, target) => {
				if (attrs.type !== "needs" && attrs.type !== "restates") return;
				const units = attrs.type === "needs" ? this.refOf(target) : [...this.refOf(source), ...this.refOf(target)];
				for (const unit of new Set(units)) {
					const key = `${attrs.type} ${unit}`;
					if (!index.has(key)) index.set(key, []);
					index.get(key)!.push(e);
				}
			});
			this.linksByUnit = index;
		}
		const { type } = this.graph.getEdgeAttributes(edge);
		const ends = (e: string) => ({ passage: this.refOf(this.graph.target(e)), other: this.refOf(this.graph.source(e)) });
		const own = ends(edge);
		const agrees =
			type === "needs"
				? (e: string) => needsAgree({ passage: own.passage, needs: own.other }, { passage: ends(e).passage, needs: ends(e).other })
				: (e: string) => restatesAgree({ passage: own.passage, same: own.other }, { passage: ends(e).passage, same: ends(e).other });
		const near = new Set(own.passage.flatMap((unit) => this.linksByUnit!.get(`${type} ${unit}`) ?? []));
		const found = [...near].filter(agrees).flatMap((e) => this.graph.getEdgeAttributes(e).proposals ?? []);
		this.agreeing.set(edge, found);
		return found;
	}

	/** A link counts everywhere once enough queries agree on it, and under a query it or a link agreeing with it was proposed for. */
	private strong(edge: string, current: string | undefined): boolean {
		const proposals = this.proposalsAgreeing(edge);
		return agreement(proposals) >= STRONG_AGREEMENT || (current !== undefined && proposals.some((p) => p.query === current));
	}

	/** True when a passage of these, or one restating it, needs the passage `on`'s step, directly or through others. */
	private reaches(from: readonly string[], on: string): boolean {
		const goal = new Set(this.classOf(on, EVERY_LINK));
		const seen = new Set(from);
		const queue = [...from];
		for (const key of queue) {
			if (goal.has(key)) return true;
			this.graph.forEachOutEdge(key, (_edge, attrs, _source, target) => {
				if (attrs.type !== "needs") return;
				for (const m of this.classOf(target, EVERY_LINK)) {
					if (seen.has(m)) continue;
					seen.add(m);
					queue.push(m);
				}
			});
		}
		return false;
	}
}

/** The number of distinct queries these proposals were made under; a proposal under no query counts on its own. */
function agreement(proposals: readonly LinkProposal[]): number {
	return new Set(proposals.filter((p) => p.query).map((p) => p.query)).size + proposals.filter((p) => !p.query).length;
}
