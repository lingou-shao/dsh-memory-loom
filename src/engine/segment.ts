/** 一段的输入单元：一个用户轮及其助手回复的聚合（`toTurnUnits` 的唯一产形）。 */
interface SegmentUnit {
	id: number;
	lastId: number;
	turn: number;
	text: string;
	createdAt: number;
	salience: number;
	valence: number;
	arousal: number;
	domain: string;
}
/** 分段阈值，逐项来自 `config.segmentation`。 */
interface SegmentConfig {
	gapMinutes: number;
	hardTopicJaccard: number;
	softSalience: number;
	softDelta: number;
	microTopicJaccard: number;
	microSalience: number;
	minSecondary: number;
}
/** 动态上界的样本窗口，来自 `consolidate` 的近期段长统计。 */
interface SegmentContext {
	recentSegmentTurns?: number[];
	totalTurnsSoFar?: number;
	sampleK?: number;
	sampleM?: number;
}
/** `makeSegment` 的产物；索引与时间戳都是闭区间两端。 */
interface Segment {
	fromIndex: number;
	toIndex: number;
	turnFrom: number;
	turnTo: number;
	l0From: number;
	l0To: number;
	startedAt: number;
	endedAt: number;
	salience: number;
	valence: number;
	arousal: number;
	domain: string;
	reason: string;
	secondary: boolean;
	text: string;
}
/** Median of a numeric list; 0 for an empty list. */
function median(values: number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
/**
* Choose the dynamic bound `N` for this pass (Q7/Q8).
* @param context - recent segment lengths and the sample counter.
* @param config - segmentation knobs.
* @returns the bound and whether its sample was large enough to trust.
*/
function dynamicBound(context: SegmentContext, config: SegmentConfig): { bound: number; sampleInsufficient: boolean; reason: string } {
	const recent = (context.recentSegmentTurns ?? []).slice(-(context.sampleK ?? 20));
	const totalTurns = context.totalTurnsSoFar ?? 0;
	const sampleM = context.sampleM ?? 100;
	const sampleInsufficient = totalTurns < sampleM || recent.length < 3;
	const raw = median(recent);
	const bound = Math.max(config.minSecondary, Math.round(raw > 0 ? raw : config.minSecondary));
	return {
		bound,
		sampleInsufficient,
		reason: sampleInsufficient ? `样本不足（${totalTurns}/${sampleM} 轮），使用下限 ${config.minSecondary}` : `近期事件中位数 ${raw.toFixed(1)} 轮，取 ${bound}`
	};
}
function makeSegment(units: SegmentUnit[], fromIndex: number, toIndex: number, reason: string, secondary: boolean): Segment {
	const first = units[fromIndex];
	const last = units[toIndex];
	let salience = 0;
	let valenceSum = 0;
	let arousalSum = 0;
	const domains = /* @__PURE__ */ new Map();
	const texts: string[] = [];
	for (let index = fromIndex; index <= toIndex; index++) {
		const unit = units[index];
		salience = Math.max(salience, unit.salience);
		valenceSum += unit.valence * (.3 + unit.salience);
		arousalSum += unit.arousal * (.3 + unit.salience);
		domains.set(unit.domain, (domains.get(unit.domain) ?? 0) + 1);
		texts.push(unit.text);
	}
	let weight = 0;
	for (let index = fromIndex; index <= toIndex; index++) weight += .3 + units[index].salience;
	let domain = "other";
	let best = 0;
	for (const [candidate, count] of domains) if (candidate !== "other" && count > best) {
		best = count;
		domain = candidate;
	}
	return {
		fromIndex,
		toIndex,
		turnFrom: first.turn,
		turnTo: last.turn,
		l0From: first.id,
		l0To: last.lastId,
		startedAt: first.createdAt,
		endedAt: last.createdAt,
		salience,
		valence: weight === 0 ? 0 : valenceSum / weight,
		arousal: weight === 0 ? 0 : arousalSum / weight,
		domain,
		reason,
		secondary,
		text: texts.join("\n")
	};
}
/** Topic coherence of two adjacent segments: Jaccard of their text. */
function coherence(left: Segment, right: Segment): number {
	return jaccard(left.text, right.text);
}
/** Emotional-arc continuity of two adjacent segments, in [0,1]. */
function arc(left: Segment, right: Segment): number {
	return 1 - Math.min(1, Math.abs(left.salience - right.salience));
}
/** Merge two adjacent segments and recompute their aggregate fields. */
function mergePair(units: SegmentUnit[], left: Segment, right: Segment): Segment {
	const merged = makeSegment(units, left.fromIndex, right.toIndex, left.reason, left.secondary || right.secondary);
	merged.salience = Math.max(left.salience, right.salience);
	const weightLeft = left.toIndex - left.fromIndex + 1;
	const weightRight = right.toIndex - right.fromIndex + 1;
	merged.valence = (left.valence * weightLeft + right.valence * weightRight) / (weightLeft + weightRight);
	merged.arousal = (left.arousal * weightLeft + right.arousal * weightRight) / (weightLeft + weightRight);
	return merged;
}
/**
* Split a turn list into episodic segments.
* @param units - the turns to segment, oldest first, all from one identity.
* @param config - segmentation knobs.
* @param context - recent history used for the dynamic bound.
* @returns the segments plus the bound that produced them.
*/
function segmentTurns(units: SegmentUnit[], config: SegmentConfig, context: SegmentContext = {}): { segments: Segment[]; bound: number; sampleInsufficient: boolean; boundReason: string } {
	if (units.length === 0) {
		const { bound: bound$1, sampleInsufficient: sampleInsufficient$1, reason: reason$1 } = dynamicBound(context, config);
		return {
			segments: [],
			bound: bound$1,
			sampleInsufficient: sampleInsufficient$1,
			boundReason: reason$1
		};
	}
	const { bound, sampleInsufficient, reason } = dynamicBound(context, config);
	const maxGapMs = config.gapMinutes * 6e4;
	const boundaries = [{
		index: 0,
		reason: "start"
	}];
	for (let index = 1; index < units.length; index++) {
		const previous = units[index - 1];
		const current = units[index];
		const gap = current.createdAt - previous.createdAt;
		const window = units.slice(Math.max(0, index - 3), index).map((unit) => unit.text).join("\n");
		const topical = jaccard(current.text, window);
		const domainShift = current.domain !== previous.domain && current.domain !== "other" && previous.domain !== "other";
		if (gap > maxGapMs) {
			boundaries.push({
				index,
				reason: "hard-gap"
			});
			continue;
		}
		if (domainShift && topical < config.hardTopicJaccard) {
			boundaries.push({
				index,
				reason: "hard-topic"
			});
			continue;
		}
		if (current.salience >= config.softSalience && current.salience - previous.salience >= config.softDelta) {
			boundaries.push({
				index,
				reason: "soft-emotion"
			});
			continue;
		}
		const lastBoundary = boundaries[boundaries.length - 1].index;
		if (index - lastBoundary >= bound * 2) boundaries.push({
			index,
			reason: "absolute"
		});
	}
	const firstLevel: Segment[] = [];
	for (let position = 0; position < boundaries.length; position++) {
		const start = boundaries[position];
		const end = boundaries[position + 1];
		const toIndex = end === void 0 ? units.length - 1 : end.index - 1;
		if (toIndex < start.index) continue;
		const blocks: { from: number; to: number; reason: string }[] = [{
			from: start.index,
			to: toIndex,
			reason: start.reason
		}];
		let cursor = start.index;
		for (let index = start.index + 1; index <= toIndex; index++) {
			if (index - cursor < 2) continue;
			const current = units[index];
			const micro = units.slice(Math.max(cursor, index - 2), index).map((unit) => unit.text).join("\n");
			const drift = jaccard(current.text, micro) < config.microTopicJaccard;
			const spike = current.salience >= config.microSalience && current.salience - units[index - 1].salience >= .15;
			const forceSplit = index - cursor >= bound * 2;
			if (forceSplit || drift || spike) {
				const last = blocks[blocks.length - 1];
				last.to = index - 1;
				blocks.push({
					from: index,
					to: toIndex,
					reason: forceSplit ? "absolute" : drift ? "secondary-topic" : "secondary-emotion"
				});
				cursor = index;
			}
		}
		if (blocks.length === 1) {
			firstLevel.push(makeSegment(units, start.index, toIndex, start.reason, false));
			continue;
		}
		while (blocks.length > bound) {
			let bestIndex = 0;
			let bestScore = -1;
			for (let index = 0; index < blocks.length - 1; index++) {
				const left$1 = makeSegment(units, blocks[index].from, blocks[index].to, "start", true);
				const right$1 = makeSegment(units, blocks[index + 1].from, blocks[index + 1].to, "start", true);
				const score = coherence(left$1, right$1) * .6 + arc(left$1, right$1) * .4;
				if (score > bestScore) {
					bestScore = score;
					bestIndex = index;
				}
			}
			const left = blocks[bestIndex];
			const right = blocks[bestIndex + 1];
			blocks.splice(bestIndex, 2, {
				from: left.from,
				to: right.to,
				reason: left.reason
			});
		}
		for (let index = 0; index < blocks.length; index++) {
			const block = blocks[index];
			firstLevel.push(makeSegment(units, block.from, block.to, block.reason, index > 0 || block.reason.startsWith("secondary")));
		}
	}
	const merged: ReturnType<typeof makeSegment>[] = [];
	for (const segment of firstLevel) {
		const previous = merged[merged.length - 1];
		if (previous !== void 0 && previous.secondary && segment.secondary) {
			if (coherence(previous, segment) * .6 + arc(previous, segment) * .4 > .75) {
				merged[merged.length - 1] = mergePair(units, previous, segment);
				continue;
			}
		}
		merged.push(segment);
	}
	return {
		segments: merged,
		bound,
		sampleInsufficient,
		boundReason: reason
	};
}

