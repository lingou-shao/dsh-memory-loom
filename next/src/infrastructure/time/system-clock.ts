import type { Clock } from "../../application/ports/clock.js";
import type { SessionId } from "../../domain/ids.js";

/**
 * 系统时钟。时区来源是构造参数里的映射，**不是** `Intl` 的机器时区：
 * 机器时区在多用户部署里是错的，而错得很安静（到期判断整体偏移几小时）。
 */
export class SystemClock implements Clock {
	readonly #timeZones: ReadonlyMap<string, string>;

	constructor(timeZones: ReadonlyMap<string, string> = new Map()) {
		this.#timeZones = timeZones;
	}

	now(): number {
		return Date.now();
	}

	timeZoneOf(sessionId: SessionId): string | null {
		return this.#timeZones.get(sessionId) ?? null;
	}
}
