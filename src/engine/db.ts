/** Monotonic on-disk schema version. */
const SCHEMA_VERSION = 12;
/**
* 这份代码自己的版本号，不是磁盘上那个包的版本号。
*
* 为什么只能写死：DSH 的即时重组是在「bundle 第一次出现在列表里」时触发的，
* 同一个 bundle 原地换版本并不保证重新 import——旧模块可能还在缓存里，于是
* `node_modules` 写着 0.2.23、真正在跑的还是启动那一刻的代码。宿主没有接口
* 能问「你现在跑的是哪一版」，所以代码自己报：`memory_doctor` 打这一行，
* `check-docs.mjs` 在 CI 里盯它和 `package.json` 是否一致，改版忘了同步就红。
*/
const BUILD_VERSION = "0.2.79";
/**
* 别名那一列在 bm25 里的权重（v7）。
*
* 四列 5.0 / 1.0 / 2.0 / 权重 ← 正文二元组、正文原文、标签、别名。
*
* 取 5.0（与正文二元组同档）是量出来的，不是没想过降：2.0 和 3.0 都让第三方
* 事实掉 3.4–5.2 个点——「我姐那口味」的答案是一条只靠别名的画像，别名一轻
* 它就沉下去。而分列本身已经把两件事分开了：别名有了自己的列，长度归一化按
* 自己的平均长度算，不再和正文共用一条分母。62 题定位因此在等权下多了 1 题
* （93.5 → 95.2），全卷逐考点零变动。
*
* 换句话说：BM25F 的收益在这份数据上来自**字段长度归一化**，不来自降权。降权
* 等于用别名通道去换排序，换不过。
*/
const ALIAS_FIELD_WEIGHT = 5;
/**
* `facts` 的全文索引，单独成块，因为迁移要原样重建它。
*
* `alias_tokens` 是 v7 加的第四列：别名从这里进索引，不再并进 `tokens`。
* 并进去时两列共用一条长度归一化，别名命中按正文的词频算，短句画像因此能压住
* 逐字重合的原话（§51.2 量到的正是这一条）。
*/
const FACTS_INDEX_DDL = `
  CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(
    tokens, text, tags, alias_tokens,
    content='facts', content_rowid='id',
    tokenize='unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER IF NOT EXISTS facts_ai AFTER INSERT ON facts BEGIN
    INSERT INTO facts_fts (rowid, tokens, text, tags, alias_tokens) VALUES (new.id, new.tokens, new.text, new.tags, new.alias_tokens);
  END;
  CREATE TRIGGER IF NOT EXISTS facts_ad AFTER DELETE ON facts BEGIN
    INSERT INTO facts_fts (facts_fts, rowid, tokens, text, tags, alias_tokens) VALUES ('delete', old.id, old.tokens, old.text, old.tags, old.alias_tokens);
  END;
  CREATE TRIGGER IF NOT EXISTS facts_au AFTER UPDATE ON facts BEGIN
    INSERT INTO facts_fts (facts_fts, rowid, tokens, text, tags, alias_tokens) VALUES ('delete', old.id, old.tokens, old.text, old.tags, old.alias_tokens);
    INSERT INTO facts_fts (rowid, tokens, text, tags, alias_tokens) VALUES (new.id, new.tokens, new.text, new.tags, new.alias_tokens);
  END;
`;
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS identities (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('master','friend','visitor')),
    platform TEXT,
    platform_user_id TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','pending_review','rejected','merged')),
    merged_into TEXT,
    created_at INTEGER NOT NULL,
    last_active_at INTEGER NOT NULL,
    purge_at INTEGER,
    metadata TEXT NOT NULL DEFAULT '{}'
  );

  CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    identity_id TEXT NOT NULL REFERENCES identities(id),
    timezone TEXT,
    started_at INTEGER NOT NULL,
    last_active_at INTEGER NOT NULL,
    last_provider TEXT,
    last_model TEXT,
    turn_count INTEGER NOT NULL DEFAULT 0,
    token_count INTEGER NOT NULL DEFAULT 0,
    consolidated_through INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS sessions_identity ON sessions(identity_id, last_active_at DESC);

  CREATE TABLE IF NOT EXISTS l0 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    identity_id TEXT NOT NULL,
    turn INTEGER NOT NULL DEFAULT 0,
    role TEXT NOT NULL CHECK (role IN ('user','assistant')),
    text TEXT NOT NULL,
    tokens TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    timezone TEXT,
    event_id INTEGER,
    consolidated INTEGER NOT NULL DEFAULT 0,
    purge_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS l0_session ON l0(session_id, id);
  CREATE INDEX IF NOT EXISTS l0_pending ON l0(consolidated, identity_id, id);
  CREATE INDEX IF NOT EXISTS l0_purge ON l0(purge_at);

  /*
   * 两条「按 session 找某几行」的索引（v8）。
   *
   * 整合入口是 「WHERE session_id = ? AND consolidated = 0 ORDER BY id LIMIT ?」。
   * 它只能走 「l0_session(session_id, id)」，于是 SQLite 从 id=0 起**逐行**看过
   * 所有已整合的行，才凑够 400 条未整合的。「l0_pending」 本来是给这件事准备的，
   * 但它的第一列是 「consolidated」、第二列是 「identity_id」，查询里没有
   * 「identity_id」，用不上。库长到 4800 行时这条从 0.22 ms 涨到 19 ms，每轮
   * 执行两次——「自然榜 76 题跑 33 分钟」里最长的一段。
   *
   * 另一条是 「WHERE identity_id = ? AND session_id = ? AND turn = ?」（把
   * 「#L」 行号区间翻成轮次号，每次检索调五次）。同样只有 「(session_id, id)」
   * 可用，要扫完整个 session 才找到那一轮。
   *
   * 两条都是纯索引，不改任何查询的结果。
   */
  CREATE INDEX IF NOT EXISTS l0_session_pending ON l0(session_id, consolidated, id);
  CREATE INDEX IF NOT EXISTS l0_turn ON l0(session_id, turn);

  /*
   * 到期区的解析结果（v8）。
   *
   * 「今天该做的事」要按日子翻原话，翻的是 「l0」：先用 LIKE 粗筛，再逐行
   * 「latestDue」 解析。解析是纯函数——「(text, created_at, tz)」 定了，命中与否
   * 和窗口就定了——所以结果可以存下来，不必每次重新算。
   *
   * 之前只存在内存里（挂在 store 上的 「DUE_CACHE」），这只解决「同一个实例
   * 反复调用」。实例是会被换掉的：评测每题 「rewind」 都重建一个，产品每次
   * 重启也是。换掉之后游标归零，每题第一次渲染块都要把整库从 id=0 扫一遍，
   * M02 的 5000 行库上是 4,056 ms，温的 1 ms。落到表里之后，重启只需解析
   * 「上次之后新说的那几轮」。
   *
   * 只存命中的行，不是全表拷贝：绝大多数句子不指任何日子。
   */
  CREATE TABLE IF NOT EXISTS l0_due (
    l0_id INTEGER PRIMARY KEY,
    identity_id TEXT NOT NULL,
    turn INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    tz TEXT NOT NULL,
    /* 两套窗口都可空：一句只在节日模式命中时（「中秋得加班」），普通模式那两个
       格子是 NULL。写成 NOT NULL 会让这次插入整个失败，而 quotesOnDay 外面
       有一层 catch——结果是**到期区静默变空**，76 题里有 32 条这么丢的。
       （别在这段里写反引号：它会把模板串提前闭合，node --check 才看得出来。） */
    due_from INTEGER,
    due_to INTEGER,
    fest_from INTEGER,
    fest_to INTEGER,
    text TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS l0_due_created ON l0_due(identity_id, created_at);
  /*
   * 用户让忘记的那几轮是真的删掉（「purge_at」），缓存必须跟着走——否则到期区
   * 会继续端出一条「已经忘了」的话，而且没有任何地方看得出来。
   */
  CREATE TRIGGER IF NOT EXISTS l0_due_ad AFTER DELETE ON l0 BEGIN
    DELETE FROM l0_due WHERE l0_id = old.id;
  END;

  /*
   * The only index over the raw turns.
   *
   * l0 is the record: everything else is something the extractor read out of
   * it. Every search path used to go through the derived layer, so a turn the
   * extractor dropped was unreachable by any tool even though its text was
   * still here — 「找到那一句话」 was impossible in exactly the case that
   * mattered. Contentless pointers would not do: this has to match on the
   * sentence as it was said, which is what the tokens column already holds.
   */
  CREATE VIRTUAL TABLE IF NOT EXISTS l0_fts USING fts5(
    tokens, text,
    content='l0', content_rowid='id',
    tokenize='unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER IF NOT EXISTS l0_ai AFTER INSERT ON l0 BEGIN
    INSERT INTO l0_fts (rowid, tokens, text) VALUES (new.id, new.tokens, new.text);
  END;
  CREATE TRIGGER IF NOT EXISTS l0_ad AFTER DELETE ON l0 BEGIN
    INSERT INTO l0_fts (l0_fts, rowid, tokens, text) VALUES ('delete', old.id, old.tokens, old.text);
  END;
  CREATE TRIGGER IF NOT EXISTS l0_au AFTER UPDATE ON l0 BEGIN
    INSERT INTO l0_fts (l0_fts, rowid, tokens, text) VALUES ('delete', old.id, old.tokens, old.text);
    INSERT INTO l0_fts (rowid, tokens, text) VALUES (new.id, new.tokens, new.text);
  END;

  /*
   * 词表（v9）：fts5vocab 的 row 模式，只读视图，不占存储——它读的是
   * l0_fts 自己的倒排索引。
   *
   * 存在的理由只有一个：**文档频率要变成 O(log n)**。检索期有三十多次「这个词
   * 出现过几行」的提问，原来每次都跑一遍完整排序检索（取回正文、只为数个数），
   * 于是检索耗时随库线性甚至超线性增长：5,458 行 71ms、43,664 行 460ms。
   * 从词表读 term 的 doc 数是常数级，与库多大无关。
   *
   * 边界：它的口径是整张 FTS 表，不认 identity。单身份库里等价；多身份时
   * termDf 会退回逐身份计数（见 MemoryStore.termDf）。
   */
  CREATE VIRTUAL TABLE IF NOT EXISTS l0_vocab USING fts5vocab(l0_fts, 'row');

  CREATE TABLE IF NOT EXISTS facts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    identity_id TEXT NOT NULL,
    text TEXT NOT NULL,
    tokens TEXT NOT NULL,
    aliases TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL CHECK (kind IN ('fact','preference','instruction','plan','relationship')),
    source TEXT NOT NULL,
    domain TEXT NOT NULL DEFAULT 'other',
    subdomain TEXT,
    salience REAL NOT NULL DEFAULT 0,
    base REAL NOT NULL,
    stability REAL NOT NULL,
    stability_max REAL NOT NULL,
    access_count INTEGER NOT NULL DEFAULT 0,
    last_access_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    confidence REAL NOT NULL DEFAULT 0.7,
    ttl TEXT NOT NULL DEFAULT 'none' CHECK (ttl IN ('none','absolute','relative')),
    expires_at INTEGER,
    due_from INTEGER,
    nudged_at INTEGER,
    resolved_at INTEGER,
    outcome TEXT,
    expired_at INTEGER,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded','disputed','pending_delete')),
    superseded_by INTEGER,
    pinned INTEGER NOT NULL DEFAULT 0,
    from_visitor INTEGER NOT NULL DEFAULT 0,
    isolated INTEGER NOT NULL DEFAULT 0,
    weight REAL NOT NULL DEFAULT 1,
    source_ids TEXT NOT NULL DEFAULT '[]',
    evidence TEXT NOT NULL DEFAULT '{}',
    subject TEXT NOT NULL DEFAULT '',
    attr TEXT NOT NULL DEFAULT '',
    value TEXT,
    alias_tokens TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS facts_identity ON facts(identity_id, status, updated_at DESC);
  CREATE INDEX IF NOT EXISTS facts_domain ON facts(identity_id, domain);
  CREATE INDEX IF NOT EXISTS facts_expiry ON facts(expires_at);
  CREATE INDEX IF NOT EXISTS facts_pinned ON facts(identity_id, pinned, updated_at DESC);

  ${FACTS_INDEX_DDL}

  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    identity_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    tokens TEXT NOT NULL,
    aliases TEXT NOT NULL DEFAULT '',
    domain TEXT NOT NULL DEFAULT 'other',
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL,
    turn_from INTEGER NOT NULL,
    turn_to INTEGER NOT NULL,
    salience REAL NOT NULL DEFAULT 0,
    valence REAL NOT NULL DEFAULT 0,
    arousal REAL NOT NULL DEFAULT 0,
    l0_from INTEGER NOT NULL,
    l0_to INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
    created_at INTEGER NOT NULL,
    body TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS events_identity ON events(identity_id, ended_at DESC);

  CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
    tokens, title, summary, body,
    content='events', content_rowid='id',
    tokenize='unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN
    INSERT INTO events_fts (rowid, tokens, title, summary, body) VALUES (new.id, new.tokens, new.title, new.summary, new.body);
  END;
  CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN
    INSERT INTO events_fts (events_fts, rowid, tokens, title, summary, body) VALUES ('delete', old.id, old.tokens, old.title, old.summary, old.body);
  END;
  CREATE TRIGGER IF NOT EXISTS events_au AFTER UPDATE ON events BEGIN
    INSERT INTO events_fts (events_fts, rowid, tokens, title, summary, body) VALUES ('delete', old.id, old.tokens, old.title, old.summary, old.body);
    INSERT INTO events_fts (rowid, tokens, title, summary, body) VALUES (new.id, new.tokens, new.title, new.summary, new.body);
  END;

  CREATE TABLE IF NOT EXISTS event_facts (
    event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    fact_id INTEGER NOT NULL,
    PRIMARY KEY (event_id, fact_id)
  );

  CREATE TABLE IF NOT EXISTS memory_edges (
    from_id INTEGER NOT NULL,
    to_id INTEGER NOT NULL,
    edge_type TEXT NOT NULL CHECK (edge_type IN ('SUPERSEDES','CONTRADICTS','CORROBORATES')),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (from_id, to_id, edge_type)
  );

  CREATE TABLE IF NOT EXISTS narrative (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    version INTEGER NOT NULL,
    text TEXT NOT NULL,
    evidence_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS impressions (
    identity_id TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    confidence REAL NOT NULL DEFAULT 0.5,
    observations INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS diary (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    identity_id TEXT NOT NULL,
    entry TEXT NOT NULL,
    day_key TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS diary_identity ON diary(identity_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS persona_zones (
    zone TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    editable_by TEXT NOT NULL CHECK (editable_by IN ('master','ai','both','none')),
    locked INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    source TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS persona_overlays (
    identity_id TEXT NOT NULL,
    zone TEXT NOT NULL,
    text TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (identity_id, zone)
  );

  CREATE TABLE IF NOT EXISTS persona_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    zone TEXT NOT NULL,
    old_text TEXT NOT NULL,
    new_text TEXT NOT NULL,
    source TEXT NOT NULL,
    actor TEXT NOT NULL,
    at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS preferences (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    identity_id TEXT NOT NULL,
    text TEXT NOT NULL,
    tokens TEXT NOT NULL,
    source_l0 INTEGER,
    created_at INTEGER NOT NULL,
    active INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX IF NOT EXISTS preferences_identity ON preferences(identity_id, created_at DESC);

  CREATE VIRTUAL TABLE IF NOT EXISTS preferences_fts USING fts5(
    tokens, text,
    content='preferences', content_rowid='id',
    tokenize='unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER IF NOT EXISTS preferences_ai AFTER INSERT ON preferences BEGIN
    INSERT INTO preferences_fts (rowid, tokens, text) VALUES (new.id, new.tokens, new.text);
  END;
  CREATE TRIGGER IF NOT EXISTS preferences_ad AFTER DELETE ON preferences BEGIN
    INSERT INTO preferences_fts (preferences_fts, rowid, tokens, text) VALUES ('delete', old.id, old.tokens, old.text);
  END;
  CREATE TRIGGER IF NOT EXISTS preferences_au AFTER UPDATE ON preferences BEGIN
    INSERT INTO preferences_fts (preferences_fts, rowid, tokens, text) VALUES ('delete', old.id, old.tokens, old.text);
    INSERT INTO preferences_fts (rowid, tokens, text) VALUES (new.id, new.tokens, new.text);
  END;

  CREATE TABLE IF NOT EXISTS identity_claims (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    claimant_session TEXT NOT NULL,
    claimant_identity TEXT NOT NULL,
    claimed_identity TEXT,
    display_name TEXT NOT NULL,
    platform TEXT,
    platform_user_id TEXT,
    evidence TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
    created_at INTEGER NOT NULL,
    reviewed_at INTEGER,
    review_note TEXT
  );
  CREATE INDEX IF NOT EXISTS claims_status ON identity_claims(status, created_at);

  CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    entity TEXT NOT NULL,
    entity_id TEXT,
    detail TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS audit_at ON audit(at DESC);

  CREATE TABLE IF NOT EXISTS usage_daily (
    identity_id TEXT NOT NULL,
    day TEXT NOT NULL,
    calls INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (identity_id, day)
  );

  CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','dead')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    next_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    dedupe_key TEXT UNIQUE
  );
  CREATE INDEX IF NOT EXISTS jobs_due ON jobs(status, next_at);

  CREATE TABLE IF NOT EXISTS traces (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    session_id TEXT,
    operation TEXT NOT NULL,
    channel TEXT,
    detail TEXT NOT NULL DEFAULT '{}',
    duration_ms INTEGER,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS traces_at ON traces(at DESC);

  /*
   * 上下文事件归档（v11）。与 L0 并列，不是它的一列：l0.role 只允许
   * user/assistant（工具调用写不进去）、文本已被脱敏与截断、而且会被整合消费
   * 掉。归档只负责「原始事件可重放」，L0 继续做它原来那件事。
   *
   * 只加表，不 ALTER 既有表：旧库打开时 db.exec(SCHEMA) 会把它们建出来，
   * 不需要 ensureColumn，也不需要一份「v11 迁移」。
   *
   * type 不做白名单：DSH 声明了 14 种，插件还能追加（compaction/start /
   * compaction/end），枚举写死会在压缩开始时静默丢事件。
   */
  CREATE TABLE IF NOT EXISTS arc_event (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    identity_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    time INTEGER NOT NULL,
    turn INTEGER,
    step INTEGER,
    role TEXT,
    call_id TEXT,
    body TEXT NOT NULL,
    body_bytes INTEGER NOT NULL,
    fidelity TEXT NOT NULL DEFAULT 'exact',
    ignorable INTEGER NOT NULL DEFAULT 0,
    digest TEXT NOT NULL,
    purge_at INTEGER,
    captured_at INTEGER NOT NULL,
    UNIQUE (session_id, seq)
  );
  CREATE INDEX IF NOT EXISTS arc_event_session ON arc_event(session_id, seq);
  CREATE INDEX IF NOT EXISTS arc_event_type ON arc_event(type);
  CREATE INDEX IF NOT EXISTS arc_event_purge ON arc_event(purge_at);

  CREATE TABLE IF NOT EXISTS arc_tool (
    session_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    turn INTEGER,
    step INTEGER,
    name TEXT NOT NULL,
    args TEXT NOT NULL,
    call_seq INTEGER NOT NULL,
    call_time INTEGER,
    result_seq INTEGER,
    result_time INTEGER,
    result TEXT,
    is_error INTEGER NOT NULL DEFAULT 0,
    error_name TEXT,
    error_code TEXT,
    error_reason TEXT,
    meta TEXT,
    fidelity TEXT NOT NULL DEFAULT 'exact',
    PRIMARY KEY (session_id, call_id)
  );
  CREATE INDEX IF NOT EXISTS arc_tool_call_seq ON arc_tool(session_id, call_seq);

  /*
   * 事件 ↔ L0 的映射。l0.event_id 已经被 L2 的事件摘要占用，不能复用，
   * 所以单开一张链接表。ON DELETE CASCADE 让 L0 被清理时链接自动消失。
   */
  CREATE TABLE IF NOT EXISTS arc_l0 (
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    l0_id INTEGER NOT NULL REFERENCES l0(id) ON DELETE CASCADE,
    PRIMARY KEY (session_id, seq)
  );
  CREATE INDEX IF NOT EXISTS arc_l0_l0 ON arc_l0(l0_id);

  /*
   * 卸载指针（v12, ARC-02）。一行 = 一段从 surface 卸下、仍能从 arc_event
   * 逐字取回的区间。
   *
   * state='invalid' 表示这段取不回来了（提交失败、事后被清理）。行**不删**：
   * doctor 要能说「这里曾经丢过东西」，删掉它等于把唯一的那条记录也抹了。
   * 真正的删除只发生在按身份清除时，因为那是用户明确要求的遗忘。
   */
  CREATE TABLE IF NOT EXISTS arc_ref (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    identity_id TEXT NOT NULL,
    start_seq INTEGER NOT NULL,
    end_seq INTEGER NOT NULL,
    events INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    digest TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'active',
    reason TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    last_read_at INTEGER,
    UNIQUE (session_id, start_seq, end_seq)
  );
  CREATE INDEX IF NOT EXISTS arc_ref_identity ON arc_ref(identity_id, state);
`;
/**
* 高版本库必须在任何可能改写数据库的操作之前被拒绝。
*
* `PRAGMA journal_mode = WAL` 会把 DELETE journal 库持久化切成 WAL（改数据库头），
* 所以 user_version 检查必须发生在设置 journal_mode 之前。这里作为共享文案，
* openDatabase 的前置检查与 migrate 入口各调用一次；文案不承诺"库文件未改动"，
* 因为 migrate 内的第二道检查被调用时 journal_mode 可能已经设置过。
* @param current - 数据库的 PRAGMA user_version。
*/
function rejectFutureSchema(current: number): void {
	if (current > SCHEMA_VERSION) throw new Error(`memory-loom: 数据库 user_version=${current} 高于本版本支持的 ${SCHEMA_VERSION}；可能被更新版本的 memory-loom 写过。为避免旧代码把新结构改回去（补表 / 补列 / 重建索引），已拒绝打开。请升级 memory-loom 到与库匹配的版本，或改用备份库`);
}
/**
* Open (creating if absent) the store and apply the schema.
* @param path - database file path, or `:memory:` for an ephemeral store.
* @returns the open connection.
*/
function openDatabase(path: string): DatabaseSync {
	if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
	const db = new DatabaseSync(path);
	/* 打开之后任何一步失败都要关连接：迁移可能抛，泄漏的句柄会让副本删不掉。 */
	try {
		/*
		* 前置检查必须早于 journal_mode：后者会把 DELETE journal 库持久化切成 WAL，
		* 即使随后拒绝打开也会留下改动。只读 user_version 的这一行不写盘。
		*/
		rejectFutureSchema(Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0));
		// WAL needs shared-memory support. Network shares, some FUSE mounts and a few
		// corporate roaming homes refuse it, and a throw here would take the whole
		// profile down before a single turn is recorded. Fall back to the rollback
		// journal instead: slower, but the store still works.
		try {
			db.exec("PRAGMA journal_mode = WAL");
		} catch {
			try {
				db.exec("PRAGMA journal_mode = DELETE");
			} catch {}
		}
		db.exec("PRAGMA synchronous = NORMAL");
		db.exec("PRAGMA foreign_keys = ON");
		db.exec("PRAGMA busy_timeout = 5000");
		migrate(db);
		return db;
	} catch (error) {
		try {
			db.close();
		} catch {}
		throw error;
	}
}
/**
* Add a column to an existing table when it is missing.
*
* `CREATE TABLE IF NOT EXISTS` leaves an older store untouched, so every
* column added after the first release needs this pass. `ALTER TABLE … ADD
* COLUMN` is cheap even on a large table: SQLite only rewrites the header.
* @param db - the open connection.
* @param table - table name (trusted, never user input).
* @param column - column name.
* @param ddl - the full column definition.
* @returns whether the column had to be added.
*/
function ensureColumn(db: DatabaseSync, table: string, column: string, ddl: string): boolean {
	const existing = db.prepare(`PRAGMA table_info(${table})`).all();
	if (existing.some((row) => row["name"] === column)) return false;
	db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
	return true;
}
function migrate(db: DatabaseSync): void {
	const current = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
	/*
	* 第二道保护：openDatabase 已在设置 journal_mode 之前拒绝过高版本库；这里
	* 在迁移入口再挡一次（覆盖直接调用 migrate 的路径）。必须在 SCHEMA 之前：
	* 下面每一条 `CREATE … IF NOT EXISTS` 都会往一个不认识的库里补表 / 补列 /
	* 重建索引，把未来版本刻意删掉的对象静默加回来（对照实验见 Batch 4 §19.3）。
	* 抛错由 openDatabase 的 catch 关连接。
	*/
	rejectFutureSchema(current);
	db.exec(SCHEMA);
	// Retrieval aliases (v2). An older store keeps every row; only the new
	// column starts empty, and `memory_doctor` reports how many facts still
	// lack aliases so the gap is visible instead of silent.
	ensureColumn(db, "facts", "aliases", "aliases TEXT NOT NULL DEFAULT ''");
	ensureColumn(db, "events", "aliases", "aliases TEXT NOT NULL DEFAULT ''");
	/*
	* Due windows (v3). `expires_at` already held the end of the window; what
	* was missing is its start, which is the difference between "下周一" (one
	* day) and "下周" (seven). Old rows keep `due_from = NULL` and render as a
	* single date, which is what they were.
	*/
	ensureColumn(db, "facts", "due_from", "due_from INTEGER");
	/*
	* Plan outcomes (v4). A plan that reached its date is not a result, it is a
	* question: did it happen? `resolved_at` and `outcome` are the answer, and
	* they are the only thing that stops the question — `nudged_at` is when the
	* block last asked, i.e. the anchor of the re-ask interval (v0.2.23), not a
	* one-shot latch. Old rows keep all three NULL, which reads as "still open,
	* never asked" — and that is correct: nobody ever asked them.
	*/
	ensureColumn(db, "facts", "nudged_at", "nudged_at INTEGER");
	ensureColumn(db, "facts", "resolved_at", "resolved_at INTEGER");
	ensureColumn(db, "facts", "outcome", "outcome TEXT");
	/*
	* Slots (v5). `subject` / `attr` / `value` are the same sentence, written
	* three times in a form a query can be matched against without sharing a
	* single word with it: 「周舟 的立场转为 沉默」 becomes
	* (周舟, 立场, 沉默), and 「满儿 的立场是什么」 reaches it through the
	* rename closure instead of through bm25.
	*
	* Old rows keep all three empty, which reads as "this sentence was never
	* parsed into a slot" — true, and harmless: an empty subject never matches
	* a query, so the slot channel simply does not fire on them. The FTS index
	* is untouched, so nothing that could be found before is lost.
	*
	* The index has to be created here rather than in SCHEMA: SCHEMA runs
	* before the columns exist, and `CREATE INDEX` on a missing column throws,
	* which would leave an older store unable to open at all.
	*/
	ensureColumn(db, "facts", "subject", "subject TEXT NOT NULL DEFAULT ''");
	ensureColumn(db, "facts", "attr", "attr TEXT NOT NULL DEFAULT ''");
	ensureColumn(db, "facts", "value", "value TEXT");
	db.exec("CREATE INDEX IF NOT EXISTS facts_slot ON facts(identity_id, subject, attr)");
	/*
	* Raw-turn index (v6). The table and its triggers are declared in SCHEMA, so
	* a fresh store gets them for free; an older store gets them from the same
	* `CREATE … IF NOT EXISTS` pass and then needs the contents filled in, because
	* FTS5 only populates itself through the triggers it did not exist for.
	*
	* `rebuild` re-reads the whole content table, which is the documented way to
	* backfill an external-content index — no row rewriting, and it is idempotent:
	* running it twice yields the same index.
	*/
	if (current < 6) db.exec("INSERT INTO l0_fts (l0_fts) VALUES ('rebuild')");
	/*
	* 别名单独一列（v7）。
	*
	* 别名原来并进 `tokens`，而那一列的 bm25 权重是 5.0——「我妈」命中一次，
	* 等于正文命中五次。于是「我妈托我周一送的合影，后来送到了吗」的第一条
	* 变成了「她61了，从社区超市理货员退下来」：两句话只共享一个称谓，正文
	* 一个字都不重合，可它排在了两条真正的原话前面。
	*
	* 这正是 BM25F 说的那件事（Robertson/Zaragoza/Taylor 2004；SIGIR 2009 的
	* anchor 实验复述得很清楚）：字段分数不能线性相加，要在词频上加权混合，
	* 而且短的高精度字段（标题、锚文本）不能直接拿正文那一列的权重。别名
	* 在这套结构里的角色就是锚文本——它证明「这段说的是同一个人」，不证明
	* 「这段回答了这个问题」。
	*
	* 旧库要重算两列：`tokens` 去掉别名，`alias_tokens` 只放别名。没做这一步
	* 的话 `rebuild` 会把旧的混合索引原样搬回来，迁移看起来成功、行为一点没变。
	*/
	ensureColumn(db, "facts", "alias_tokens", "alias_tokens TEXT NOT NULL DEFAULT ''");
	if (current < 7) {
		db.exec("DROP TRIGGER IF EXISTS facts_ai; DROP TRIGGER IF EXISTS facts_ad; DROP TRIGGER IF EXISTS facts_au");
		db.exec("DROP TABLE IF EXISTS facts_fts");
		const reseed = db.prepare("UPDATE facts SET tokens = ?, alias_tokens = ? WHERE id = ?");
		for (const row of db.prepare("SELECT id, text, tags, aliases FROM facts").all()) {
			reseed.run(indexText(`${asString$1(row["text"])} ${asString$1(row["tags"])}`), indexText(asString$1(row["aliases"])), row["id"]);
		}
		db.exec(FACTS_INDEX_DDL);
		db.exec("INSERT INTO facts_fts (facts_fts) VALUES ('rebuild')");
	}
	// Only stamp forward: opening a store written by a newer build must not
	// pretend to have downgraded it.
	/*
	* 事件原话列（v10，§126）。
	*
	* `events.summary` 是抽取器改写的第三人称摘要，字面被洗掉：M02 上摘要与
	* 原话的二元组覆盖只有 21.4%（M01 是 37.8%），于是「问句字面命中不到承载
	* 证据的那一行」。`body` 存这一事件覆盖的 `l0` 原文，只进 `events_fts` 的
	* 第 4 列（权重由 `retrieval.eventBodyWeight` 给），渲染、`containment`、
	* `solidHit` 读到的仍然是 `summary`。
	*
	* `INSERT` 走触发器，所以 `events_fts` 必须按 4 列重建：外部内容表的列一旦
	* 变化，`CREATE … IF NOT EXISTS` 会跳过旧表，`rebuild` 也只会按旧列数读。
	* DDL 在这里重写一遍而不是引用 `SCHEMA`，是因为迁移是那一刻的快照——以后
	* 再改 `SCHEMA` 不该改变这条迁移在旧库上做过的事。
	*/
	const eventBody = ensureColumn(db, "events", "body", "body TEXT NOT NULL DEFAULT ''");
	if (current < 10) {
		db.exec(`
      DROP TRIGGER IF EXISTS events_ai;
      DROP TRIGGER IF EXISTS events_ad;
      DROP TRIGGER IF EXISTS events_au;
      DROP TABLE IF EXISTS events_fts;
      CREATE VIRTUAL TABLE events_fts USING fts5(
        tokens, title, summary, body,
        content='events', content_rowid='id',
        tokenize='unicode61 remove_diacritics 2'
      );
      CREATE TRIGGER events_ai AFTER INSERT ON events BEGIN
        INSERT INTO events_fts (rowid, tokens, title, summary, body) VALUES (new.id, new.tokens, new.title, new.summary, new.body);
      END;
      CREATE TRIGGER events_ad AFTER DELETE ON events BEGIN
        INSERT INTO events_fts (events_fts, rowid, tokens, title, summary, body) VALUES ('delete', old.id, old.tokens, old.title, old.summary, old.body);
      END;
      CREATE TRIGGER events_au AFTER UPDATE ON events BEGIN
        INSERT INTO events_fts (events_fts, rowid, tokens, title, summary, body) VALUES ('delete', old.id, old.tokens, old.title, old.summary, old.body);
        INSERT INTO events_fts (rowid, tokens, title, summary, body) VALUES (new.id, new.tokens, new.title, new.summary, new.body);
      END;
      INSERT INTO events_fts (events_fts) VALUES ('rebuild');
    `);
	} else if (eventBody) {
		db.exec("INSERT INTO events_fts (events_fts) VALUES ('rebuild')");
	}
	if (current < SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}
/** Flush the write-ahead log so another process sees every committed turn (Q50 emergency flush). */
function checkpoint(db: DatabaseSync): void {
	try {
		db.exec("PRAGMA wal_checkpoint(PASSIVE)");
	} catch {}
}

