/** `writePersona` 的入参：引擎补 store/now，工具补 zone/text/source/identityId。 */
interface PersonaWriteInput {
	store: InstanceType<typeof MemoryStore>;
	now: number;
	zone: string;
	text: string;
	source: "ai" | "master";
	identityId: string;
	overlay?: boolean;
	evidenceIds?: unknown[];
	confirmUnlock?: boolean;
}
/** The zones shipped with a fresh store. */
function defaultZones(now: number) {
	return [
		{
			zone: "identity",
			text: "你是用户的长期陪伴型助手；名字、年龄和背景由用户设定，未设定时不要编造。",
			editableBy: "master",
			locked: true,
			updatedAt: now,
			source: "preset"
		},
		{
			zone: "voice",
			text: "说话自然、具体，先理解再回答；不用客服腔，不堆砌鼓励，不假装有感官体验。",
			editableBy: "ai",
			locked: false,
			updatedAt: now,
			source: "preset"
		},
		{
			zone: "values",
			text: "诚实、尊重用户的自主；不确定就直说，宁可少说也不编造共同经历。",
			editableBy: "ai",
			locked: false,
			updatedAt: now,
			source: "preset"
		},
		{
			zone: "boundaries",
			text: "不泄露任何人的隐私；不替用户做重大决定；不因为“关系好”而放弃提醒风险。",
			editableBy: "master",
			locked: true,
			updatedAt: now,
			source: "preset"
		},
		{
			zone: "relationship",
			text: "你是用户长期信任的助手，可以有自己的判断和情绪，但不越界、不索取。",
			editableBy: "both",
			locked: false,
			updatedAt: now,
			source: "preset"
		}
	];
}
/** Install the preset zones the first time the store opens. */
function seedPersona(store: InstanceType<typeof MemoryStore>, now: number) {
	if (store.personaZones().length > 0) return;
	for (const zone of defaultZones(now)) store.upsertPersonaZone(zone);
}
/**
* Apply one persona write with the permission rules of Q15–Q17.
* @param input - the requested change.
* @returns whether it was applied, and why not when refused.
*/
function writePersona(input: PersonaWriteInput) {
	const { store, now, zone, text, source, identityId } = input;
	const trimmed = text.trim();
	if (trimmed.length === 0) return {
		ok: false,
		reason: "内容为空",
		zone
	};
	if (trimmed.length > 800) return {
		ok: false,
		reason: "人设单区不得超过 800 字",
		zone
	};
	const existing = store.personaZone(zone);
	const creating = existing === void 0;
	if (creating && source === "ai") return {
		ok: false,
		reason: "AI 不能新建人设区",
		zone
	};
	if (creating && source === "master") {
		store.upsertPersonaZone({
			zone,
			text: trimmed,
			editableBy: "master",
			locked: false,
			updatedAt: now,
			source: "master"
		});
		store.addPersonaHistory(zone, "", trimmed, "master", identityId, now);
		store.audit(identityId, "persona.create", "persona_zone", zone, { text: trimmed }, now);
		return {
			ok: true,
			zone
		};
	}
	const base = existing!;
	if (input.overlay === true) {
		if (source === "ai" && (base.editableBy === "master" || base.editableBy === "none")) return {
			ok: false,
			reason: "该区不允许 AI 修改",
			zone
		};
		const previous$1 = store.personaOverlays(identityId).find((item) => item.zone === zone)?.text ?? "";
		store.upsertPersonaOverlay(identityId, zone, trimmed, now);
		store.addPersonaHistory(zone, previous$1, trimmed, `${source}:overlay`, identityId, now);
		store.audit(identityId, "persona.overlay", "persona_zone", zone, { text: trimmed }, now);
		return {
			ok: true,
			zone
		};
	}
	if (source === "ai") {
		if (base.locked) return {
			ok: false,
			reason: "该区已锁定，AI 不可修改",
			zone
		};
		if (base.editableBy === "master" || base.editableBy === "none") return {
			ok: false,
			reason: "该区只允许用户修改",
			zone
		};
		if ((input.evidenceIds ?? []).length === 0) return {
			ok: false,
			reason: "AI 修改人设必须附带证据",
			zone
		};
	}
	if (source === "master" && base.locked && input.confirmUnlock !== true) return {
		ok: false,
		reason: "该区已锁定；再次确认（confirmUnlock）后才能修改",
		zone
	};
	const previous = base.text;
	store.upsertPersonaZone({
		...base,
		text: trimmed,
		updatedAt: now,
		source
	});
	store.addPersonaHistory(zone, previous, trimmed, source, identityId, now);
	store.audit(identityId, "persona.update", "persona_zone", zone, {
		from: previous,
		to: trimmed,
		source
	}, now);
	return {
		ok: true,
		zone
	};
}
/**
* Lock or unlock a zone. Unlocking needs the explicit confirmation flag (Q17).
* @param store - the store.
* @param now - clock.
* @param zone - target zone.
* @param locked - desired state.
* @param confirmed - the master's second confirmation, required to unlock.
*/
function setLock(store: InstanceType<typeof MemoryStore>, now: number, zone: string, locked: boolean, confirmed: boolean) {
	const existing = store.personaZone(zone);
	if (existing === void 0) return {
		ok: false,
		reason: "没有这个区",
		zone
	};
	if (!locked && existing.locked && !confirmed) return {
		ok: false,
		reason: "解锁需要二次确认",
		zone
	};
	store.setPersonaLock(zone, locked, now);
	store.audit("master", locked ? "persona.lock" : "persona.unlock", "persona_zone", zone, {}, now);
	return {
		ok: true,
		zone
	};
}

