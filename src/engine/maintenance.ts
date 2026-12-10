const DAY_MS = 864e5;
const TRACE_RETENTION_DAYS = 14;
const DEDUP_SWEEP_DAYS = 30;
/**
* Run every housekeeping step once.
* @param deps - store, config, clock and pending access counts.
* @returns a report of the changes.
*/
function runMaintenance(deps: { store: InstanceType<typeof MemoryStore>; config: EngineConfig; now: number; pendingAccess: Map<number, number> }) {
	const { store, config, now, pendingAccess } = deps;
	const report: {
		expired: number;
		visitorL0Purged: number;
		factsPurged: number;
		l0Purged: number;
		demoted: number;
		accessed: number;
		deduped: number;
		conflicts: number;
		tracesPruned: number;
		dlq: { count: number; oldestDays: number | null; overflow: boolean };
	} = {
		expired: 0,
		visitorL0Purged: 0,
		factsPurged: 0,
		l0Purged: 0,
		demoted: 0,
		accessed: 0,
		deduped: 0,
		conflicts: 0,
		tracesPruned: 0,
		dlq: {
			count: 0,
			oldestDays: null,
			overflow: false
		}
	};
	/*
	* A friend's erase is a promise with a deadline. Facts go through
	* `pending_delete` and L0 through `purge_at`, but events, preferences, diary
	* and the impression have no status column — nothing ever removed them, so
	* the deadline passed and half the memory stayed readable. This pass is the
	* other half of that promise; the metadata stamp is cleared so it runs once.
	*/
	for (const identity of store.listIdentities()) {
		const deadline = asNumber$1(identity.metadata["deletionDeadline"] ?? 0);
		if (deadline === 0 || deadline > now) continue;
		const purged = store.purgeIdentityLayers(identity.id);
		const metadata = {
			...identity.metadata
		};
		delete metadata.deletionDeadline;
		delete metadata.deletionScheduledAt;
		store.upsertIdentity({
			...identity,
			metadata
		});
		store.audit("system", "identity.purge.layers", "identity", identity.id, purged, now);
	}
	for (const fact of store.expireDueFacts(now)) {
		store.updateFactState(fact.id, {
			expiredAt: now,
			updatedAt: fact.updatedAt
		});
		report.expired++;
	}
	/*
	* Conflict scan runs after expiry, so a TTL'd row that legitimately changed
	* is not flagged for disagreeing with its own replacement.
	*
	* Nothing here decides which side is true — the older row is marked
	* `disputed`, which lowers its score and prints "possibly out of date" next
	* to it. The alternative (leaving both `active`) means the block presents two
	* contradicting sentences with equal authority, and the model picks whichever
	* it happens to read first.
	*/
	for (const identity of store.listIdentities()) {
		for (const pair of scanContradictions(store, identity.id, 3)) {
			store.updateFactState(pair.older.id, {
				status: "disputed",
				updatedAt: now
			});
			store.addEdge(pair.newer.id, pair.older.id, "CONTRADICTS", now);
			store.audit("system", "fact.dispute", "fact", String(pair.older.id), {
				against: pair.newer.id,
				overlap: Number(pair.overlap.toFixed(2))
			}, now);
			report.conflicts++;
		}
	}
	for (const identity of store.listIdentities()) {
		if (identity.role !== "visitor") continue;
		if (identity.purgeAt === null || identity.purgeAt > now) continue;
		if (store.pendingL0ForIdentity(identity.id, 1).length > 0) continue;		const deleted = store.purgeExpiredL0ForIdentity(identity.id, now);
		if (deleted > 0) {
			markVisitorFacts(store, identity.id, now);
			store.audit("system", "visitor.purge", "identity", identity.id, { l0: deleted }, now);
			report.visitorL0Purged += deleted;
		}
	}
	report.l0Purged += store.purgeExpiredL0(now);
	for (const id of store.factsDueForPurge(now)) {
		if (store.purgeFact(id)) report.factsPurged++;
		store.audit("system", "fact.purge", "fact", String(id), {}, now);
	}
	for (const identity of store.listIdentities()) {
		if (identity.role !== "friend" || identity.metadata["provisional"] !== true) continue;
		if (now - identity.lastActiveAt < config.roles.demotionDays * DAY_MS) continue;
		store.setIdentityRole(identity.id, "visitor", "active", now + config.roles.visitorPurgeHours * 36e5);
		store.audit("system", "identity.demote", "identity", identity.id, {}, now);
		report.demoted++;
	}
	for (const [id, count$1] of pendingAccess) {
		const fact = store.getFact(id);
		if (fact === void 0) continue;
		let stability = fact.stability;
		for (let index = 0; index < count$1; index++) stability = boostedStability(stability, config.decay.retrievalBoost, fact.stabilityMax);
		store.markAccessed(id, now, stability, fact.accessCount + count$1);
		report.accessed++;
	}
	pendingAccess.clear();
	if (now - Number(store.getMeta("dedup.sweptAt") ?? 0) >= DEDUP_SWEEP_DAYS * DAY_MS) {
		report.deduped += sweepDuplicates(store, now);
		store.setMeta("dedup.sweptAt", String(now));
	}
	report.tracesPruned = store.pruneTraces(now - TRACE_RETENTION_DAYS * DAY_MS);
	const count = store.deadJobCount();
	const oldest = store.oldestDeadJobAt();
	const oldestDays = oldest === null ? null : ageDays(now, oldest);
	const overflow = count >= config.consolidation.dlqItems || oldestDays !== null && oldestDays >= config.consolidation.dlqDays;
	report.dlq = {
		count,
		oldestDays,
		overflow
	};
	if (overflow) {
		if (now - Number(store.getMeta("dlq.notifiedAt") ?? 0) >= DAY_MS) {
			store.setMeta("dlq.notifiedAt", String(now));
			store.audit("system", "dlq.overflow", "job", null, {
				count,
				oldestDays
			}, now);
		}
	}
	return report;
}
/** Merge near-duplicate facts inside the recent, high-risk region. */
function sweepDuplicates(store: InstanceType<typeof MemoryStore>, now: number) {
	let merged = 0;
	for (const identity of store.listIdentities()) {
		const facts = store.factsForIdentity(identity.id, 200);
		const duplicates: [number, number][] = [];
		for (let left = 0; left < facts.length; left++) for (let right = left + 1; right < facts.length; right++) {
			const a = facts[left];
			const b = facts[right];
			if (a.kind !== b.kind) continue;
			if (jaccard(a.text, b.text) < .8) continue;
			duplicates.push([a.id, b.id]);
		}
		for (const [keepId, dropId] of duplicates) {
			const keep = store.getFact(keepId);
			const drop = store.getFact(dropId);
			if (keep === void 0 || drop === void 0) continue;
			if (keep.status !== "active" || drop.status !== "active") continue;
			store.updateFactState(dropId, {
				status: "superseded",
				supersededBy: keepId,
				weight: .5,
				updatedAt: now
			});
			store.addEdge(keepId, dropId, "SUPERSEDES", now);
			store.markAccessed(keepId, now, boostedStability(keep.stability, .15, keep.stabilityMax), keep.accessCount + 1);
			merged++;
		}
	}
	if (merged > 0) store.audit("system", "dedup.sweep", "fact", null, { merged }, now);
	return merged;
}

