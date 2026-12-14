import { InvalidIdentityId } from "./errors.js";

/**
 * 身份与会话标识的品牌类型。
 *
 * 为什么必须品牌化：旧版把 `identityId` 当普通 `string` 传遍 7 个文件、295 处调用，
 * 于是"把 sessionId 当 identityId 传"在类型上完全合法，在运行时就是跨身份读取。
 * 品牌类型让这种误传在编译期失败——这是 §11.4 "区分可信身份上下文与普通用户输入"
 * 的最低成本实现。
 *
 * 注意：品牌是**编译期**的，不能防伪造。运行期的可信边界在 Host Adapter 的
 * `Authorizer`（见 `application/ports/authorizer.ts`），不在这里。
 */

declare const identityBrand: unique symbol;
declare const sessionBrand: unique symbol;

export type IdentityId = string & { readonly [identityBrand]: "IdentityId" };
export type SessionId = string & { readonly [sessionBrand]: "SessionId" };

/**
 * 把外部字符串收成 `IdentityId`。
 *
 * 空串与纯空白在这里就拒绝：旧库里确实存在 `identity_id = ''` 的行
 * （`archive.ts:96` 的写入路径），而 `WHERE identity_id = ''` 是一类静默的
 * "匹配到所有脏数据"。这个检查必须在拼 SQL 之前发生。
 */
export function toIdentityId(raw: string): IdentityId {
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		throw new InvalidIdentityId("身份标识不能为空", { raw });
	}
	return trimmed as IdentityId;
}

/** 同上，会话侧。 */
export function toSessionId(raw: string): SessionId {
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		throw new InvalidIdentityId("会话标识不能为空", { raw });
	}
	return trimmed as SessionId;
}

/** 身份比较：品牌类型退化为 `string` 后仍可用 `===`，这里显式化意图。 */
export function sameIdentity(left: IdentityId, right: IdentityId): boolean {
	return left === right;
}

export function sameSession(left: SessionId, right: SessionId): boolean {
	return left === right;
}
