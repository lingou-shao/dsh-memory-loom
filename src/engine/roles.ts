const DAY_MS$1 = 864e5;
/** `claimIdentity` 的入参：引擎补 store/now/session，工具补 claimant/name/evidence。 */
interface ClaimInput {
	store: InstanceType<typeof MemoryStore>;
	now: number;
	sessionId: string;
	claimant: IdentityRow;
	displayName: string;
	platform?: string | null;
	platformUserId?: string | null;
	evidence?: string;
}
/** `reviewClaim` 的入参：主人对一条待审认领的裁决。 */
interface ReviewClaimInput {
	store: InstanceType<typeof MemoryStore>;
	now: number;
	claimId: number;
	approve: boolean;
	note?: string;
}
/** `requestDeletion` 的入参；`actor` 是审计里的执行者 id（工具传字符串）。 */
interface EraseInput {
	store: InstanceType<typeof MemoryStore>;
	config: EngineConfig;
	identity: IdentityRow;
	actor: string;
	now: number;
	keepFacts?: boolean;
}
/**
* The identity a session speaks for, creating the session binding on first use.
* @param store - the store.
* @param sessionId - harness session id.
* @param now - clock.
* @param timezone - the client's zone, when known.
* @returns the identity bound to the session.
*/
function identityForSession(store: InstanceType<typeof MemoryStore>, sessionId: string, now: number, timezone: string | null = null): IdentityRow {
	const session = store.getSession(sessionId);
	if (session !== void 0) return store.getIdentity(session.identityId) ?? store.getIdentity("master")!;
	store.upsertSession(sessionId, "master", now, timezone);
	return store.getIdentity("master")!;
}
/**
* Record a self-claimed identity (Q61). Approval is the master's decision
* only; until then the claimant stays an unidentified visitor.
* @returns the claim id.
*/
function claimIdentity(input: ClaimInput): number {
	const { store, now, sessionId, claimant, displayName } = input;
	const id = store.insertClaim({
		claimantSession: sessionId,
		claimantIdentity: claimant.id,
		claimedIdentity: null,
		displayName,
		platform: input.platform ?? null,
		platformUserId: input.platformUserId ?? null,
		evidence: input.evidence ?? "",
		now
	});
	store.upsertIdentity({
		...claimant,
		status: "pending_review",
		metadata: {
			...claimant.metadata,
			claimedName: displayName
		}
	});
	store.audit(claimant.id, "identity.claim", "identity_claim", String(id), { displayName }, now);
	return id;
}
/**
* Merge `from` into `to`: every layer moves to the surviving identity.
* @returns counts of moved rows.
*/
function mergeIdentities(store: InstanceType<typeof MemoryStore>, fromId: string, toId: string, now: number): { l0: number; facts: number; events: number } {
	const db = store.db;
	const l0 = db.prepare("UPDATE l0 SET identity_id = ? WHERE identity_id = ? RETURNING id").all(toId, fromId);
	const facts = db.prepare("UPDATE facts SET identity_id = ? WHERE identity_id = ? RETURNING id").all(toId, fromId);
	const events = db.prepare("UPDATE events SET identity_id = ? WHERE identity_id = ? RETURNING id").all(toId, fromId);
	db.prepare("UPDATE sessions SET identity_id = ? WHERE identity_id = ?").run(toId, fromId);
	db.prepare("UPDATE diary SET identity_id = ? WHERE identity_id = ?").run(toId, fromId);
	db.prepare("UPDATE OR IGNORE persona_overlays SET identity_id = ? WHERE identity_id = ?").run(toId, fromId);
	const source = store.getIdentity(fromId);
	if (source !== void 0) store.upsertIdentity({
		...source,
		status: "merged",
		mergedInto: toId,
		purgeAt: null
	});
	store.audit("master", "identity.merge", "identity", fromId, { into: toId }, now);
	return {
		l0: l0.length,
		facts: facts.length,
		events: events.length
	};
}
/**
* Apply the master's verdict to a pending claim (Q61).
* @param approve - true merges the claimant into the named friend, or promotes
* the claimant when no such friend exists; false discards the claim.
*/
function reviewClaim(input: ReviewClaimInput): { status: "approved" | "rejected"; identityId?: string } {
	const { store, now, claimId } = input;
	const claim = store.claims().find((item) => item.id === claimId);
	if (claim === void 0 || claim.status !== "pending") return { status: "rejected" };
	store.reviewClaim(claimId, input.approve, input.note ?? "", now);
	const claimant = store.getIdentity(claim.claimantIdentity);
	if (claimant === void 0) return { status: input.approve ? "approved" : "rejected" };
	if (!input.approve) {
		store.upsertIdentity({
			...claimant,
			status: "active"
		});
		store.audit("master", "identity.claim.reject", "identity", claimant.id, {}, now);
		return { status: "rejected" };
	}
	const existing = store.listIdentities().find((item) => item.role === "friend" && item.name === claim.displayName && item.status === "active");
	if (existing !== void 0) {
		mergeIdentities(store, claimant.id, existing.id, now);
		return {
			status: "approved",
			identityId: existing.id
		};
	}
	const promoted: IdentityRow = {
		...claimant,
		name: claim.displayName,
		role: "friend",
		status: "active",
		purgeAt: null
	};
	store.upsertIdentity(promoted);
	store.audit("master", "identity.claim.approve", "identity", claimant.id, { name: claim.displayName }, now);
	return {
		status: "approved",
		identityId: claimant.id
	};
}
/**
* Schedule or perform deletion (Q20/Q43/Q62).
*
* - A visitor's request is immediate: raw turns and facts are removed, the
*   impression of them stays.
* - A friend's request is reversible for the configured grace period: facts
*   become `pending_delete`, raw turns get a purge deadline, and both are
*   hard-deleted when the deadline passes.
* @param actor - who asked; the master may erase a visitor instantly.
* @returns what was scheduled or deleted.
*/
function requestDeletion(input: EraseInput): { mode: "immediate"; l0: number; facts: number; events: number; preferences: number; diary: number; impressions: number; overlays: number; archive: number } | { mode: "grace"; l0: number; facts: number; archive: number } {
	const { store, config, identity, actor, now } = input;
	if (identity.role === "visitor") {
		/*
		* 先清派生层再清 L0：`purgeIdentityLayers` 会删归档事件并返回条数，
		* 而 `deleteL0ForIdentity` 也会顺手清归档。反过来写的话，审计里的
		* `archive` 恒为 0——删过了但报告说没删，正是这个项目最怕的那种
		* 「数字看起来正常、事情已经发生」。
		*/
		const rest = store.purgeIdentityLayers(identity.id);
		const l0 = store.deleteL0ForIdentity(identity.id);
		const facts$1 = input.keepFacts === true ? markVisitorFacts(store, identity.id, now) : store.deleteFactsForIdentity(identity.id);
		store.audit(actor, "identity.erase", "identity", identity.id, {
			mode: "immediate",
			l0,
			facts: facts$1,
			...rest
		}, now);
		return {
			mode: "immediate",
			l0,
			facts: facts$1,
			...rest
		};
	}
	const deadline = now + config.roles.pendingDeleteDays * DAY_MS$1;
	const facts = store.factsForIdentity(identity.id, 1e4);
	for (const fact of facts) store.updateFactState(fact.id, {
		status: "pending_delete",
		weight: 0,
		updatedAt: now
	});
	store.db.prepare("UPDATE l0 SET purge_at = ? WHERE identity_id = ?").run(deadline, identity.id);
	/*
	* 归档跟着同一条时间线，且**不把更早的期限推后**：访客的 6 小时可能早于
	* 冷静期，覆盖成更晚的时间等于把已核定的删除延后。
	*/
	const archive = Number(store.db.prepare("UPDATE arc_event SET purge_at = ? WHERE identity_id = ? AND (purge_at IS NULL OR purge_at > ?)").run(deadline, identity.id, deadline).changes);
	store.upsertIdentity({
		...identity,
		metadata: {
			...identity.metadata,
			deletionScheduledAt: now,
			deletionDeadline: deadline
		}
	});
	store.audit(actor, "identity.delete.schedule", "identity", identity.id, {
		deadline,
		archive
	}, now);
	return {
		mode: "grace",
		l0: 0,
		facts: facts.length,
		archive
	};
}
/** Mark a visitor's facts as retained-but-dimmed instead of deleting them (Q20). */
function markVisitorFacts(store: InstanceType<typeof MemoryStore>, identityId: string, now: number): number {
	let count = 0;
	for (const fact of store.factsForIdentity(identityId, 1e4)) {
		store.updateFactState(fact.id, {
			weight: Math.min(fact.weight, .4),
			updatedAt: now,
			evidence: {
				...fact.evidence,
				fromVisitor: true
			}
		});
		count++;
	}
	return count;
}
/**
* Whether `actor` may read across identities (Q21): the master only.
*/
function canCrossQuery(actor: IdentityRow): boolean {
	return actor.role === "master";
}
/**
* Whether a cross-identity fact may be shown to the master. A visitor's facts
* default to sensitive and need `evidence.public === true` (Q21).
*/
function isVisibleCrossIdentity(role: string, fact: FactRow): boolean {
	if (role !== "visitor") return true;
	if (!fact.fromVisitor) return true;
	return fact.evidence["public"] === true;
}

