/**
 * 夹具：在没有「可核验的引文」时，把一条**已经是用户的**偏好 / 计划放进测试库。
 *
 * 为什么需要它：D1-F3 之后，`memory_write` 写出的东西主体恒为 `unknown`——
 * 它拿不到指向 `l0` 某一行的引文，所以「用户说过」这件事证明不了。读侧因此
 * 有权拒绝：`instruction` 不再进偏好区，`promisor != 'user'` 的计划不进计划区、
 * 不追问、不能收尾。这是**产品上的取舍**（宁可少提醒，不错误归责），不是 bug。
 *
 * 于是旧的探针夹具失效了：它们用 `memory_write(kind:'instruction'|'plan')` 造
 * 「用户要求 / 用户计划」，而现在那只造出一条主体未知的记录。这里给出两条
 * 替代路径，都只动测试库：
 *
 * 1. `attribute(dbPath, id)`：先用 `memory_write` 正常落库（解析、去重、时间换算
 *    全走产品代码），再把**主体**这一列补成 `user`。等价于「这条记录的引文已经
 *    被核验过」，是生产里要由抽取器给出 quote 才能走到的状态。
 * 2. `seedPreference(dbPath, text)`：偏好区在 `preferences` 表，`memory_write`
 *    已经不再往里写，所以只能直接插一行（`preferences_fts` 由触发器同步）。
 *
 * 不复制 `parseDue` / `judgeAgainst` 这些逻辑：夹具只负责「主体已确认」这一个
 * 产品当前造不出的前提，其余一律走真实代码。`tokens` 是唯一要复刻的东西，
 * 因为 FTS 索引要它——见 `indexText` 的说明。
 */
import { DatabaseSync } from 'node:sqlite';

/** 与 `lib/index.js` 的 `tokensOf` 同一套切分（中文二元组 + 拉丁词 + 数字）。 */
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const LATIN_RUN = /[A-Za-z][A-Za-z0-9_'-]*/g;
const DIGIT_RUN = /\d+(?:[.:-]\d+)*/g;

/**
 * 与 `indexText` 逐字等价的分词。
 *
 * 它会漂：产品换了切分方式而这里没跟上，偏好就搜不到。所以用它的探针都要先
 * 跑一次 `assertTokenizerMatchesEngine`——拿一行**引擎自己写过**的 `tokens`
 * 跟这边算出来的比。比不过就说明这份夹具已经过期，而不是行为变了。
 */
export function indexText(text) {
  const tokens = [];
  for (const match of text.matchAll(CJK_RUN)) {
    const chars = [...match[0]];
    for (let index = 0; index < chars.length - 1; index++) tokens.push(`${chars[index]}${chars[index + 1]}`);
    if (chars.length === 1) tokens.push(chars[0]);
  }
  for (const match of text.matchAll(LATIN_RUN)) tokens.push(match[0].toLowerCase());
  for (const match of text.matchAll(DIGIT_RUN)) tokens.push(match[0]);
  return tokens;
}

const withDb = (dbPath, fn) => {
  const db = new DatabaseSync(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
};

/**
 * 把一条已经落库的记录标成「用户说的」。
 *
 * @param dbPath - 测试库路径（`loom.settings.path`）。
 * @param id - `memory_write` 返回的编号（`#N` 里的 N）。
 * @param promisor - 默认 `user`；给 `assistant` 可以造「助手承诺」的反例。
 * @returns 改动行数（1 = 命中）。
 */
export function attribute(dbPath, id, promisor = 'user') {
  return withDb(dbPath, (db) => {
    /*
     * 用 `json_set` 合并，绝不整段覆盖 `evidence`：那里还有 `duePrecision`、
     * `ttlPhrase`、`pendingDue` 这些列。第一版写成 `SET evidence = ?`，把
     * 「过几天」的模糊精度一起抹掉了，于是块里少了「约」，看起来像渲染坏了。
     */
    return db.prepare(`UPDATE facts SET evidence = json_set(
        CASE WHEN json_valid(evidence) AND json_type(evidence) = 'object' THEN evidence ELSE '{}' END,
        '$.promisor', ?, '$.promisorBasis', 'fixture-quote', '$.promisorVersion', 1
      ) WHERE id = ?`).run(promisor, id).changes;
  });
}

/**
 * 直接插一条常驻偏好。
 *
 * `preferences` 是独立的表（不是 `facts.kind='preference'`），列很少：
 * 身份、正文、分词、来源 l0、创建时间、active。`preferences_fts` 由触发器填。
 *
 * @param dbPath - 测试库路径。
 * @param text - 偏好正文。
 * @param options.createdAt - 创建时间，默认现在。
 * @param options.sourceL0 - 来源 l0 编号，默认 NULL（夹具没有原话）。
 * @param options.identityId - 归属身份；默认第一个建的身份。
 * @param options.sessionId - 或给出会话，按 `sessions.identity_id` 反查身份。
 *   多身份探针要用它，否则偏好会挂到 master 上，跨身份断言就成了自证。
 * @returns 新行 id（就是 `#P` 后面的号）。
 */
export function seedPreference(dbPath, text, { createdAt = Date.now(), sourceL0 = null, identityId, sessionId } = {}) {
  return withDb(dbPath, (db) => {
    let owner = identityId;
    if (owner === undefined && sessionId !== undefined) {
      const row = db.prepare('SELECT identity_id FROM sessions WHERE session_id = ?').get(sessionId);
      if (row === undefined) throw new Error(`fixture: 没有会话 ${sessionId}`);
      owner = String(row.identity_id);
    }
    if (owner === undefined) {
      const row = db.prepare('SELECT id FROM identities ORDER BY created_at LIMIT 1').get();
      if (row === undefined) throw new Error('fixture: 库里还没有身份，先让插件跑一轮');
      owner = String(row.id);
    }
    return Number(db.prepare('INSERT INTO preferences (identity_id, text, tokens, source_l0, created_at, active) VALUES (?, ?, ?, ?, ?, 1) RETURNING id').get(owner, text, indexText(text).join(' '), sourceL0, createdAt).id);
  });
}

/**
 * 取一行引擎自己写的分词结果，用来验证 `indexText` 没跟产品漂开。
 *
 * @param dbPath - 测试库路径。
 * @param text - 一行已经落库的正文。
 * @returns `{ engine, fixture }` 两份 tokens。
 */
export function tokenSample(dbPath, text) {
  return withDb(dbPath, (db) => {
    const row = db.prepare('SELECT tokens FROM facts WHERE text = ? ORDER BY id DESC LIMIT 1').get(text);
    if (row === undefined) throw new Error(`fixture: 找不到文本为「${text}」的记录`);
    return { engine: String(row.tokens), fixture: indexText(text).join(' ') };
  });
}

/**
 * 「用户本人说过这条」这条路：正常 `memory_write` 落库，再把主体补成 user。
 *
 * 落库本身一点没绕过——去重、时间短语换算、kind 归一都走产品代码；被改的只有
 * `evidence.promisor` 这一列，而那正是生产里要由抽取器给出 quote 才能得到的
 * 结论。探针想测的是「主体确认之后读侧怎么表现」，不是「未确认会不会被拦」。
 *
 * @param loom - harness 实例。
 * @param args - `memory_write` 的参数。
 * @param sessionId - 会话 id。
 * @param promisor - 默认 `user`；`assistant` 用来造反例。
 * @returns `{ id, out }`。
 */
export async function writeAsUser(loom, args, sessionId, promisor = 'user') {
  const out = String(await loom.call('memory_write', args, sessionId));
  const id = /#(\d+)/u.exec(out)?.[1];
  if (id === undefined) throw new Error(`fixture: memory_write 没回编号：${out}`);
  attribute(loom.settings.path, Number(id), promisor);
  return { id: Number(id), out };
}
