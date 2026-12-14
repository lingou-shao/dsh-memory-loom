import { Unauthorized } from "./errors.js";
import { sameIdentity, type IdentityId, type SessionId } from "./ids.js";

/**
 * 访问范围（AccessScope）—— 唯一被允许用来决定"这条记忆能不能读"的东西。
 *
 * 设计约束（任务书："身份隔离必须有明确的权限接口，**不允许由检索通道自行决定
 * 访问权限**"）：
 *
 *   - 检索通道拿到的是 `AccessScope`，不是裸的 `identityId`。通道只能把 scope
 *     往仓储层传，**不能**自己拿 identityId 去拼查询——因为一旦通道能决定，
 *     每新增一个通道就多一个越权面（旧版的 boundary 出口就是这么漏的）。
 *   - `scope` 只能由 Host Adapter 的 `Authorizer` 产生。域内没有任何函数可以
 *     "构造一个 master scope"给调用方用。
 *
 * `isMaster` 只影响**读**。写永不越权：主人也不能往别人的身份里写记忆，
 * 因为"以别人名义产生记忆"比"读到别人的记忆"更难在事后发现。
 */
export interface AccessScope {
	/** 本次调用的真实主体。不为空（由 `toIdentityId` 保证）。 */
	readonly identityId: IdentityId;
	/** 当次会话；没有会话上下文时为 null。 */
	readonly sessionId: SessionId | null;
	/** 是否具备跨身份读权限（主人/管理员）。写权限不受此位影响。 */
	readonly isMaster: boolean;
	/** 这个 scope 是怎么来的（`"host:agent"` / `"test:static"`）。只用于审计与诊断。 */
	readonly source: string;
}

export function mayRead(scope: AccessScope, owner: IdentityId): boolean {
	if (scope.isMaster) return true;
	return sameIdentity(scope.identityId, owner);
}

export function assertMayRead(scope: AccessScope, owner: IdentityId): void {
	if (mayRead(scope, owner)) return;
	throw new Unauthorized("没有读取该身份记忆的权限", {
		actor: scope.identityId,
		owner,
		source: scope.source
	});
}

/**
 * 写权限严格到"只能写自己"。
 *
 * 与 `assertMayRead` 分开是刻意的：把两者合成一个"canAccess"会诱导后来的人
 * 给写路径也加上 master 旁路。
 */
export function mayWrite(scope: AccessScope, owner: IdentityId): boolean {
	return sameIdentity(scope.identityId, owner);
}

export function assertMayWrite(scope: AccessScope, owner: IdentityId): void {
	if (mayWrite(scope, owner)) return;
	throw new Unauthorized("不能以其他身份写入记忆", {
		actor: scope.identityId,
		owner,
		source: scope.source
	});
}
