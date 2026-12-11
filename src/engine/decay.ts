/**
* The multiplicative strength of a memory.
* @param input - base, stability, age and exponent.
* @returns `base · (1 + t/S)^(−d)`.
*/
function strength({ base, stability, ageDays: ageDays$1, d }: { base: number; stability: number; ageDays: number; d: number }) {
	const safeStability = Math.max(stability, 1e-6);
	const safeAge = Math.max(ageDays$1, 0);
	return base * Math.pow(1 + safeAge / safeStability, -d);
}
/**
* Stability after an access. Growth slows as `S` grows, and the result never
* exceeds `sMax`.
* @param stability - current `S` in days.
* @param boost - growth coefficient (0 disables growth).
* @param sMax - hard cap, typically `sInitial × 50`.
* @returns the new `S`.
*/
function boostedStability(stability: number, boost: number, sMax: number) {
	if (boost <= 0) return Math.min(stability, sMax);
	const grown = stability * (1 + boost * Math.pow(Math.max(stability, 1e-6), -.2));
	return Math.min(Math.max(grown, stability), sMax);
}
/**
* Continuous penalty for a soft-expired memory (Q11). It starts at 1 on the
* expiry instant and halves every `halfLifeDays`, never dropping below the
* global floor.
* @param daysSinceExpiry - age since `expired_at`, in days.
* @param halfLifeDays - half-life of the penalty, default 45.
* @param floor - score floor, default 0.02.
* @returns a multiplier in [floor, 1].
*/
function expiryFactor(daysSinceExpiry: number, halfLifeDays: number, floor: number) {
	if (!Number.isFinite(daysSinceExpiry) || daysSinceExpiry < 0) return 1;
	const raw = Math.pow(.5, daysSinceExpiry / Math.max(halfLifeDays, 1e-6));
	return Math.max(raw, floor);
}
/**
* Couple the emotional salience of a memory to its base strength (Q23): a
* neutral memory keeps 0.55, a maximally salient one reaches 1.0.
* @param salience - emotional salience in [0,1].
* @returns the base strength.
*/
function baseFromSalience(salience: number) {
	return Math.min(1, Math.max(.5, .55 + .45 * clamp01(salience)));
}
/**
* Final score of one candidate, following the layered combination of Q56:
* strength (similarity × decay × base) multiplies; emotion and the layer-cost
* penalty add; soft expiry and a possible conflict multiply afterwards; the
* floor applies last.
* @param parts - the score parts, all already normalized.
* @returns a score clamped to [floor, ∞).
*/
function finalScore(parts: { similarity: number; strength: number; emotion: number; layerPenalty: number; expiryFactor: number; conflictFactor: number; floor: number }) {
	const scaled = (parts.similarity * parts.strength + parts.emotion + parts.layerPenalty) * parts.expiryFactor * parts.conflictFactor;
	return Math.max(parts.floor, Number.isFinite(scaled) ? scaled : parts.floor);
}
/** Clamp a number to [0,1]. */
function clamp01(value: number) {
	if (!Number.isFinite(value)) return 0;
	return Math.min(1, Math.max(0, value));
}
/** Age of a memory in days, never negative. */
function ageDays(now: number, since: number) {
	return Math.max(0, (now - since) / 864e5);
}

