import type { AccessScope } from "../../domain/access.js";
import { Unauthorized } from "../../domain/errors.js";
import type { IdentityId } from "../../domain/ids.js";

/**
 * 授权端口 —— 唯一可信的 scope 来源。
 *
 * 核心约束：**Domain 与 Application 不认识 DSH**。所以入参是一个
 * `HostAuthContext`（宿主已经认证过的最小事实），出参是 `AccessScope`。
 * 谁把宿主上下文填成这个形状，谁就是可信边界，且**只能是 Host Adapter**。
 *
 * 防伪造三件事（与 B1 preflight 的结论一致，本批只落地形状，不落地全部机制）：
 *   1. `AccessScope` 不是调用方随手能造的业务对象——它的唯一生产者是这个 port。
 *   2. Host Adapter 的实现必须从宿主上下文取主体，**不得**读工具参数里的
 *      `identityId`（旧版 `args.identityId` 只配用来和 `actor.id` 比较）。
 *   3. 主体为空或宿主未提供时抛 `Unauthorized`，不得回落到 master。
 *      旧版 `identityOf` 对未注册 session 回落 master，等于"默认给最高权限"。
 */
export interface HostAuthContext {
	/** 宿主认证后的主体标识。空字符串意味着"没有可信主体"。 */
	readonly subject: string;
	/** 会话标识（若有）。 */
	readonly sessionId: string | null;
	/** 宿主声明的管理员位。只能由宿主给出，不能由工具参数给出。 */
	readonly isMaster: boolean;
	/** 来源标记，进审计。 */
	readonly source: string;
}

export interface Authorizer {
	/** 从宿主上下文推导 scope。不可信时抛 `Unauthorized`（fail closed）。 */
	resolve(context: HostAuthContext): AccessScope;
	/** 读判定。默认实现应转调 domain 的 `mayRead`，不得自行放宽。 */
	canRead(scope: AccessScope, owner: IdentityId): boolean;
}

/**
 * 拒绝一切。装配时的默认值——本批没有可信宿主认证接线，因此默认不可用，
 * 而不是"默认放行"。这不是空实现：它每次调用都抛 `Unauthorized`，并带上原因。
 */
export function refusingAuthorizer(reason: string): Authorizer {
	const deny = (): never => {
		throw new Unauthorized("没有可信的授权上下文", { reason });
	};
	return { resolve: deny, canRead: deny };
}

/** 仅用于测试与显式装配：把已知主体包成 scope。生产装配不得使用。 */
export function staticAuthorizer(scope: AccessScope): Authorizer {
	return {
		resolve: () => scope,
		canRead: (current, owner) => current.isMaster || current.identityId === owner
	};
}
