import type { SessionId } from "../../domain/ids.js";

/**
 * 时钟与本地日期。
 *
 * 为什么是接口而不是 `() => number`：旧版用函数注入 `now`，但时区另走一路
 * （`engine.timezoneOf`），于是"用哪个时区判断今天到期"分散在两处。这里把两者
 * 收进同一个 port，测试可以给出固定时区，不依赖机器所在时区。
 */
export interface Clock {
	/** 毫秒时间戳。 */
	now(): number;
	/** 该会话的 IANA 时区；未知返回 null（调用方必须显式处理，不得回落本机时区）。 */
	timeZoneOf(sessionId: SessionId): string | null;
}

/** 便于测试与默认装配：固定时钟。 */
export function fixedClock(at: number, timeZone: string | null = null): Clock {
	return {
		now: () => at,
		timeZoneOf: (_sessionId: SessionId) => timeZone
	};
}
