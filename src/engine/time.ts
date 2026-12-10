const formatters = /* @__PURE__ */ new Map<string, Intl.DateTimeFormat>();
function formatterFor(timeZone: string) {
	let formatter = formatters.get(timeZone);
	if (formatter === void 0) {
		formatter = new Intl.DateTimeFormat("en-US", {
			timeZone,
			hourCycle: "h23",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit"
		});
		formatters.set(timeZone, formatter);
	}
	return formatter;
}
/** Whether a string is a valid IANA time-zone name this runtime understands. */
/** 时区名合法性的一次性结论。见 `isValidTimeZone`。 */
const VALID_ZONES = /* @__PURE__ */ new Map<string, boolean>();
function isValidTimeZone(timeZone: string) {
	if (timeZone === "UTC") return true;
	/*
	* **必须缓存。** 这个函数原来每次调用都 `new Intl.DateTimeFormat(...)` 探一次
	* 合法性，而它是 `localParts` 的第一步，`localParts` 又是每一次日期换算的第一步
	* ——`zonedToUtc` 一次要调两次。带 `timeZone` 的 `Intl.DateTimeFormat` 构造要做
	* 时区数据查找，几十万纳秒量级。
	*
	* 实测代价：把「今天该做的事」这一路接上之后，常驻块首次构建从 46 ms 涨到
	* **28,273 ms**（6,506 行的库，1,605 行过粗筛 → 每行 17 ms）。缓存之后回到
	* 百毫秒以内。这条路径在 `eventDayKey`、`dayKey`、块渲染里都是热点。
	*/
	let verdict = VALID_ZONES.get(timeZone);
	if (verdict === void 0) {
		try {
			new Intl.DateTimeFormat("en-US", {
				timeZone
			});
			verdict = true;
		} catch {
			verdict = false;
		}
		VALID_ZONES.set(timeZone, verdict);
	}
	return verdict;
}
/**
* The local wall clock of `ts` in `timeZone`.
* @param ts - epoch milliseconds.
* @param timeZone - IANA zone; invalid names fall back to UTC.
*/
function localParts(ts: number, timeZone: string | null | undefined) {
	const parts = formatterFor(timeZone !== null && timeZone !== void 0 && isValidTimeZone(timeZone) ? timeZone : "UTC").formatToParts(new Date(ts));
	const get = (type: string) => {
		const found = parts.find((part) => part.type === type);
		return found === void 0 ? 0 : Number.parseInt(found.value, 10);
	};
	const year = get("year");
	const month = get("month");
	const day = get("day");
	return {
		year,
		month,
		day,
		hour: get("hour"),
		minute: get("minute"),
		second: get("second"),
		weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay()
	};
}
function offsetAt(ts: number, timeZone: string | null | undefined) {
	const parts = localParts(ts, timeZone);
	return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - Math.floor(ts / 1e3) * 1e3;
}
/** A wall-clock reading; the time-of-day fields are optional and default to midnight. */
interface ZonedParts {
	year: number;
	month: number;
	day: number;
	hour?: number;
	minute?: number;
	second?: number;
	ms?: number;
}
/**
* Convert a wall-clock time in a zone to an epoch instant.
* @param parts - year, month (1-12), day, optional time fields.
* @param timeZone - IANA zone.
* @returns epoch milliseconds.
*/
function zonedToUtc(parts: ZonedParts, timeZone: string | null | undefined) {
	const zone = timeZone !== null && timeZone !== void 0 && isValidTimeZone(timeZone) ? timeZone : "UTC";
	const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour ?? 0, parts.minute ?? 0, parts.second ?? 0, parts.ms ?? 0);
	let guess = asUtc - offsetAt(asUtc, zone);
	guess = asUtc - offsetAt(guess, zone);
	return guess;
}
/** `YYYY-MM-DD` in the given zone, used as the diary day key. */
function dayKey(ts: number, timeZone: string | null | undefined) {
	const parts = localParts(ts, timeZone);
	return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}
/** Sunday-first, matching `localParts().weekday`. */
const WEEKDAY_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
/** `YYYY-MM-DD HH:mm` in the given zone. */
function formatDateTime(ts: number, timeZone: string | null | undefined) {
	const parts = localParts(ts, timeZone);
	return `${dayKey(ts, timeZone)} ${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}`;
}
/**
* The instant at which the local day containing `ts` ends.
* @param ts - any instant in the day.
* @param timeZone - the conversation's zone.
*/
function endOfLocalDay(ts: number, timeZone: string | null | undefined) {
	const parts = localParts(ts, timeZone);
	return zonedToUtc({
		year: parts.year,
		month: parts.month,
		day: parts.day,
		hour: 23,
		minute: 59,
		second: 59,
		ms: 999
	}, timeZone);
}
const DAY_MS$2 = 864e5;
/** Add whole days to an instant, keeping the local time of day across DST changes. */
function addDays(ts: number, days: number, timeZone: string | null | undefined) {
	const parts = localParts(ts, timeZone);
	return zonedToUtc({
		year: parts.year,
		month: parts.month,
		day: parts.day + days,
		hour: parts.hour,
		minute: parts.minute,
		second: parts.second
	}, timeZone);
}
const CN_NUMERALS: Record<string, number> = {
	一: 1,
	二: 2,
	两: 2,
	三: 3,
	四: 4,
	五: 5,
	六: 6,
	七: 7,
	八: 8,
	九: 9,
	十: 10,
	十一: 11,
	十二: 12,
	十三: 13,
	十四: 14,
	十五: 15,
	二十: 20,
	三十: 30
};
function numberFrom(raw: string | undefined) {
	if (raw === void 0) return void 0;
	if (/^\d+$/.test(raw)) return Number.parseInt(raw, 10);
	if (CN_NUMERALS[raw] !== void 0) return CN_NUMERALS[raw];
	/*
	* Composed forms: 二十三 (23), 三十一 (31), 十 (10). The lookup table only
	* covers the small ones people use for durations; dates go further, and
	* "十二月二十号" is how a date is actually said out loud.
	*/
	const composed = /^([一二三四五六七八九])?十([一二三四五六七八九])?$/u.exec(raw);
	if (composed === null) return void 0;
	return (composed[1] === void 0 ? 1 : CN_NUMERALS[composed[1]]) * 10 + (composed[2] === void 0 ? 0 : CN_NUMERALS[composed[2]]);
}
/** ISO weekday of a date: Monday = 1 … Sunday = 7. */
function isoWeekday(parts: { weekday: number }) {
	return parts.weekday === 0 ? 7 : parts.weekday;
}
const CN_WEEKDAY: Record<string, number> = {
	一: 1,
	二: 2,
	三: 3,
	四: 4,
	五: 5,
	六: 6,
	日: 7,
	天: 7
};
const EN_WEEKDAY: Record<string, number> = {
	monday: 1,
	tuesday: 2,
	wednesday: 3,
	thursday: 4,
	friday: 5,
	saturday: 6,
	sunday: 7
};
/**
* The instant at which the local day containing `ts` begins.
* @param ts - any instant in the day.
* @param timeZone - the conversation's zone.
*/
function startOfLocalDay(ts: number, timeZone: string | null | undefined) {
	const parts = localParts(ts, timeZone);
	return zonedToUtc({
		year: parts.year,
		month: parts.month,
		day: parts.day,
		hour: 0,
		minute: 0,
		second: 0,
		ms: 0
	}, timeZone);
}
/** One whole local day as an interval. */
function dayWindow(ts: number, timeZone: string | null | undefined) {
	return {
		from: startOfLocalDay(ts, timeZone),
		to: endOfLocalDay(ts, timeZone)
	};
}
/**
* Resolve a time phrase into the interval it names — no judgement about whether
* that interval is still ahead. `parseDue` (below) is the entry point callers
* want; this half exists so "does the sentence name a time at all" can be asked
* separately from "is that time still to come".
*
* Every deadline is stored as a window, not a point, because "下周一" and
* "下周" are the same promise at two precisions: one day, or seven. Collapsing
* both into a single `expires_at` throws away the only part a model can act
* on — whether to answer "明天" or "这周内" back to the user.
*
* `precision` exists so the block can hedge. A `fuzzy` window is a guess and
* renders with 约; a `day` is not and does not. `phrase` is the original
* wording, kept so a later turn can tell "他们把时间说清了" from "他们改主意了".
*
* Resolution is deliberately arithmetic, not model work: a language model asked
* to turn "下周三" into a date is being asked to do calendar math in its head,
* and quietly getting it wrong is the default outcome. The model's job is to
* copy the phrase out verbatim (see `extractPrompt`); deciding what the phrase
* means is this function's job.
*
* Forms understood, in the order they are tried (specific before vague):
*   2026-11-09 / 2026/11/9 / 2026年11月9日 / 11月9号 / 十二月二十号
*   下下周末 · 下周末 · 本周末 · 下下周五 · 下周五 · 这周五 · 周五/周天/星期天
*   三天后 · 两周后 · 三个月后 · 三天内 · in 3 days · next friday
*   大后天 · 后天 · 明天/明晚 · 今天/今晚
*   下周 · 下下周 · 这周 · next week
*   下个月五号 · 这个月五号 · 下下个月 · 下个月 · 这个月/月底 · next month
*   过几天 · 过几周 · 过几个月（fuzzy，带 约）
* Deliberately not forms: 昨天/前天/上周五 — history, see `parseDue`. 过段时间 /
* 以后 / 改天 — too vague to date without inventing one.
*
* @param text - the sentence that may carry a deadline.
* @param baseTs - when the sentence was said; every relative phrase resolves against it.
* @param timeZone - the conversation's zone.
* @returns the window, or undefined when the sentence names none.
*/
function resolveDue(text: string, baseTs: number, timeZone: string | null | undefined): DueWindow | undefined {
	const lower = text.toLowerCase();
	const base = localParts(baseTs, timeZone);
	const weekdayOf = (ts: number) => isoWeekday(localParts(ts, timeZone));
	const endOfMonth = (year: number, month: number) => zonedToUtc({
		year,
		month: month + 1,
		day: 1
	}, timeZone) - 1;
	const dayOf = (offsetDays: number, phrase: string, precision: DueWindow["precision"] = "day"): DueWindow => ({
		kind: "relative",
		...dayWindow(addDays(baseTs, offsetDays, timeZone), timeZone),
		precision,
		phrase
	});
	const explicit = /(?<!\d)(20\d{2})[-/年.](\d{1,2})[-/月.](\d{1,2})[日号]?/u.exec(text);
	if (explicit !== null) {
		const year = Number(explicit[1]);
		const month = Number(explicit[2]);
		const day = Number(explicit[3]);
		if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return {
			kind: "absolute",
			...dayWindow(zonedToUtc({
				year,
				month,
				day
			}, timeZone), timeZone),
			precision: "day",
			phrase: explicit[0]
		};
	}
	// "十二月二十号" is how a date is said out loud; digits are how it is typed.
	const monthDay = /(?<!\d)(\d{1,2}|[一二三四五六七八九]?十[一二三四五六七八九]?|[一二三四五六七八九十])月(\d{1,2}|[一二三四五六七八九]?十[一二三四五六七八九]?|[一二三四五六七八九十])[日号]/u.exec(text);
	if (monthDay !== null) {
		const month = numberFrom(monthDay[1]);
		const day = numberFrom(monthDay[2]);
		if (month !== void 0 && day !== void 0 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
			let year = base.year;
			/*
			* A bare "1月5日" said in December means next year's, so a date that
			* lands in the past gets bumped a year — but only when it is most of a
			* year back, which is the year-end case. "10月15日" said in November is
			* last month, and bumping it would invent a deadline eleven months out.
			* The nearer past is left alone and dropped by the guard in parseDue.
			*/
			const asThisYear = zonedToUtc({
				year,
				month,
				day
			}, timeZone);
			if (asThisYear < startOfLocalDay(baseTs, timeZone) && startOfLocalDay(baseTs, timeZone) - asThisYear > 300 * 864e5) year += 1;
			return {
				kind: "absolute",
				...dayWindow(zonedToUtc({
					year,
					month,
					day
				}, timeZone), timeZone),
				precision: "day",
				phrase: monthDay[0]
			};
		}
	}
	const iso = /(?<!\d)(20\d{2})-(\d{2})-(\d{2})(?!\d)/u.exec(text);
	if (iso !== null) return {
		kind: "absolute",
		...dayWindow(zonedToUtc({
			year: Number(iso[1]),
			month: Number(iso[2]),
			day: Number(iso[3])
		}, timeZone), timeZone),
		precision: "day",
		phrase: iso[0]
	};
	/*
	* Weekday names inside a named week. "下周一" resolves to a date, not to a
	* week: the user picked the day, so hedging with a seven-day window would be
	* throwing away precision they gave us for free.
	*/
	/*
	* Weekends are checked before weeks: 「下周末」 opens with a perfectly valid
	* 「下周」 and would otherwise be read as the whole seven days.
	*/
	const cnWeekend = /(?<![上])(下下|下)?(?:个)?(?:周|星期|礼拜)末/u.exec(text);
	if (cnWeekend !== null) {
		const ahead = cnWeekend[1] === "下下" ? 14 : cnWeekend[1] === "下" ? 7 : 0;
		const saturday = addDays(baseTs, 6 - weekdayOf(baseTs) + ahead, timeZone);
		return {
			kind: "relative",
			from: startOfLocalDay(saturday, timeZone),
			to: endOfLocalDay(addDays(saturday, 1, timeZone), timeZone),
			precision: "day",
			phrase: cnWeekend[0]
		};
	}
	/*
	* Double prefixes before single ones: 「下下周五」 contains 「下周五」, and
	* matching the shorter form first returns a date a week early — a plausible
	* answer to the wrong question, which is the worst kind.
	*/
	const cnDoubleNextWeekday = /下下(?:个)?(?:周|星期|礼拜)([一二三四五六日天])/u.exec(text);
	if (cnDoubleNextWeekday !== null) {
		const target = CN_WEEKDAY[cnDoubleNextWeekday[1]];
		if (target !== void 0) return dayOf(14 - weekdayOf(baseTs) + target, cnDoubleNextWeekday[0]);
	}
	const cnNextWeekday = /下(?:个)?(?:周|星期|礼拜)([一二三四五六日天])/u.exec(text);
	if (cnNextWeekday !== null) {
		const target = CN_WEEKDAY[cnNextWeekday[1]];
		if (target !== void 0) return dayOf(8 - weekdayOf(baseTs) + target - 1, cnNextWeekday[0]);
	}
	const cnThisWeekday = /这(?:个)?(?:周|星期|礼拜)([一二三四五六日天])/u.exec(text);
	if (cnThisWeekday !== null) {
		const target = CN_WEEKDAY[cnThisWeekday[1]];
		if (target !== void 0) return dayOf(1 - weekdayOf(baseTs) + target - 1, cnThisWeekday[0]);
	}
	/*
	* A bare weekday — 周天, 周日, 星期天 — with no 这 or 下 in front means the
	* next one to arrive, today included: that is what people mean when they
	* say it. 上周五 is excluded on purpose. It is history, and a window that
	* has already closed is not a deadline (see the guard in parseDue).
	*
	* Recurring forms are excluded too: 「每周一」 names a habit, and turning it
	* into one date would report the habit as overdue from that day on.
	*/
	const recurring = /每(?:天|日|个?(?:周|星期|礼拜|月|年))/u.test(text);
	const cnBareWeekday = /(?<![下这上])(?:周|星期|礼拜)([一二三四五六日天])(?![到至~～-])/u.exec(text);
	if (!recurring && cnBareWeekday !== null) {
		const target = CN_WEEKDAY[cnBareWeekday[1]];
		if (target !== void 0) return dayOf((target - weekdayOf(baseTs) + 7) % 7, cnBareWeekday[0]);
	}

	const enNextWeekday = /\bnext\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/iu.exec(lower);
	if (enNextWeekday !== null) {
		const target = EN_WEEKDAY[enNextWeekday[1].toLowerCase()];
		if (target !== void 0) return dayOf(8 - weekdayOf(baseTs) + target - 1, enNextWeekday[0]);
	}
	const relative = /(\d+|[一二两三四五六七八九十]+)\s*(天|日|周|星期|个月|月|小时|年)(?:之?后|以后|后)/u.exec(text);
	if (relative !== null) {
		const amount = numberFrom(relative[1]);
		if (amount !== void 0) {
			const unit = relative[2];
			if (unit === "小时") return dayOf(amount / 24, relative[0]);
			if (unit === "年") return dayOf(amount * 365, relative[0]);
			if (unit === "月" || unit === "个月") return dayOf(amount * 30, relative[0]);
			return dayOf(unit === "天" || unit === "日" ? amount : amount * 7, relative[0]);
		}
	}
	/*
	* "三天内" is a window, not a point: it says the thing happens somewhere
	* between now and then, and that "somewhere in between" is what the user
	* would confirm against if asked.
	*/
	const within = /(\d+|[一二两三四五六七八九十]+)\s*(天|日|周|星期|个月|月)\s*(?:之?内|以内)/u.exec(text);
	if (within !== null) {
		const amount = numberFrom(within[1]);
		if (amount !== void 0) {
			const unit = within[2];
			const span = unit === "天" || unit === "日" ? amount : unit === "周" || unit === "星期" ? amount * 7 : amount * 30;
			return {
				kind: "relative",
				from: startOfLocalDay(baseTs, timeZone),
				to: endOfLocalDay(addDays(baseTs, span, timeZone), timeZone),
				precision: "fuzzy",
				phrase: within[0]
			};
		}
	}
	const enRelative = /\bin\s+(\d+)\s+(hour|day|week|month|year)s?\b/iu.exec(lower);
	if (enRelative !== null) {
		const amount = Number(enRelative[1]);
		const unit = enRelative[2].toLowerCase();
		const phrase = enRelative[0];
		if (unit === "hour") return dayOf(amount / 24, phrase);
		return dayOf(unit === "day" ? amount : unit === "week" ? amount * 7 : unit === "month" ? amount * 30 : amount * 365, phrase);
	}
	for (const [pattern, offset] of [
		[/大后天/u, 3],
		[/后天/u, 2],
		[/明晚|明早|明儿/u, 1],
		[/明天|明日|tomorrow/iu, 1],
		[/今天|今日|今晚|tonight|today/iu, 0]
	] as [RegExp, number][]) if (pattern.test(text)) return dayOf(offset, pattern.source);
	/*
	* A named week spans Monday to Sunday. The window matters: "下周我要搬家"
	* answered as a single date would put a seven-day promise on one day, and
	* then report it as overdue on day two.
	*/
	const nextMonday = addDays(baseTs, 8 - weekdayOf(baseTs), timeZone);
	if (/下下(?:个)?(?:周|星期|礼拜)/u.test(text)) return {
		kind: "relative",
		from: startOfLocalDay(addDays(nextMonday, 7, timeZone), timeZone),
		to: endOfLocalDay(addDays(nextMonday, 13, timeZone), timeZone),
		precision: "week",
		phrase: text.match(/下下(?:个)?(?:周|星期|礼拜)/u)![0]
	};
	if (/下(?:个)?(?:周|星期|礼拜)|next week/iu.test(lower)) return {
		kind: "relative",
		from: startOfLocalDay(nextMonday, timeZone),
		to: endOfLocalDay(addDays(nextMonday, 6, timeZone), timeZone),
		precision: "week",
		phrase: /next week/iu.test(lower) ? "next week" : text.match(/下(?:个)?(?:周|星期|礼拜)/u)![0]
	};
	if (/这(?:个)?(?:周|星期|礼拜)|本(?:周|星期)|this week/iu.test(lower)) return {
		kind: "relative",
		from: startOfLocalDay(baseTs, timeZone),
		to: endOfLocalDay(addDays(baseTs, 7 - weekdayOf(baseTs), timeZone), timeZone),
		precision: "week",
		phrase: /this week/iu.test(lower) ? "this week" : "这周"
	};
	/*
	* A day inside a named month — 「下个月五号」 — is the most precise deadline
	* people actually give. Read as a whole month it is still defensible and
	* still useless: the block would say 下个月 rather than the fifth, and the
	* reminder would arrive four weeks early.
	*/
	const namedMonthDay = /(下下(?:个)?月|下(?:个)?月|这个?月|本月)(\d{1,2}|[一二三四五六七八九十]{1,3})[日号]/u.exec(text);
	if (namedMonthDay !== null) {
		const day = numberFrom(namedMonthDay[2]);
		const shift = namedMonthDay[1].startsWith("下下") ? 2 : namedMonthDay[1].startsWith("下") ? 1 : 0;
		const index = base.month - 1 + shift;
		const year = base.year + Math.floor(index / 12);
		const month = index % 12 + 1;
		if (day !== void 0 && day >= 1) {
			const at = zonedToUtc({
				year,
				month,
				day
			}, timeZone);
			const landed = localParts(at, timeZone);
			// "2月30号" is not a date; rolling into March would invent one.
			if (landed.year === year && landed.month === month && landed.day === day) return {
				kind: "relative",
				...dayWindow(at, timeZone),
				precision: "day",
				phrase: namedMonthDay[0]
			};
		}
	}
	const nextMonth = base.month === 12 ? {
		year: base.year + 1,
		month: 1
	} : {
		year: base.year,
		month: base.month + 1
	};
	if (/下下(?:个)?月/u.test(lower)) return {
		kind: "relative",
		from: zonedToUtc({
			year: nextMonth.month === 12 ? nextMonth.year + 1 : nextMonth.year,
			month: nextMonth.month === 12 ? 1 : nextMonth.month + 1,
			day: 1
		}, timeZone),
		to: endOfMonth(nextMonth.month === 12 ? nextMonth.year + 1 : nextMonth.year, nextMonth.month === 12 ? 1 : nextMonth.month + 1),
		precision: "month",
		phrase: "下下个月"
	};
	if (/下(?:个)?月|next month/iu.test(lower)) return {
		kind: "relative",
		from: zonedToUtc({
			year: nextMonth.year,
			month: nextMonth.month,
			day: 1
		}, timeZone),
		to: endOfMonth(nextMonth.year, nextMonth.month),
		precision: "month",
		phrase: "下个月"
	};
	if (/这个?月|本(?:个)?月|月底|end of (?:the )?month/iu.test(lower)) return {
		kind: "relative",
		from: startOfLocalDay(baseTs, timeZone),
		to: endOfMonth(base.year, base.month),
		precision: "month",
		phrase: "月底"
	};
	/*
	* "过几天" is a real answer, just an imprecise one. The user's own reading is
	* 2–10 days; a single day would be a made-up fact and `null` would throw away
	* something they did tell us, so the window is stored and rendered with 约.
	*/
	if (/过几(?:天|日)|这几(?:天)|这几天|这几日|最近几(?:天|日)/u.test(text)) return {
		kind: "relative",
		from: startOfLocalDay(addDays(baseTs, 2, timeZone), timeZone),
		to: endOfLocalDay(addDays(baseTs, 10, timeZone), timeZone),
		precision: "fuzzy",
		phrase: "过几天"
	};
	if (/过几(?:个)?(?:周|星期|礼拜)/u.test(text)) return {
		kind: "relative",
		from: startOfLocalDay(addDays(baseTs, 7, timeZone), timeZone),
		to: endOfLocalDay(addDays(baseTs, 28, timeZone), timeZone),
		precision: "fuzzy",
		phrase: "过几周"
	};
	if (/过几(?:个)?月/u.test(text)) return {
		kind: "relative",
		from: startOfLocalDay(addDays(baseTs, 30, timeZone), timeZone),
		to: endOfLocalDay(addDays(baseTs, 120, timeZone), timeZone),
		precision: "fuzzy",
		phrase: "过几个月"
	};
}
/**
* The deadline a sentence names, or nothing.
*
* A window that has already closed is history, not a deadline, and it is
* dropped here rather than by every caller. Storing one would make the fact
* read 「截止 11-01 · 已到期」 the instant it is written, and a plan would be
* counted overdue from birth — for a sentence like 「前天我把车卖了」, which
* names no deadline at all. Past references stay where they belong: in the
* text and in `created_at`.
*
* @param text - the sentence that may carry a deadline.
* @param baseTs - when it was said.
* @param timeZone - the conversation's zone.
* @param options - `{ festive: true }` 时把**节日、农历、节气**也当日期来源（默认关，
*   和 `quotesOnDay` 的开关同一个语义：这条通道只在「今天该做的事」里启用，
*   让每一条事实抽取都认「下一个中秋」会把到期判断整体改掉）。
* @returns the window, or undefined when it names none, or names one already gone.
*/
function parseDue(text: string, baseTs: number, timeZone: string | null | undefined, options?: { festive?: boolean }) {
	const festive = options !== void 0 && options.festive === true;
	const hit = festive ? latestDue(text, baseTs, timeZone, {
		festive: true
	}) : resolveDue(text, baseTs, timeZone);
	if (hit === undefined || hit === null) return void 0;
	if (hit.to < startOfLocalDay(baseTs, timeZone)) return void 0;
	return hit;
}

