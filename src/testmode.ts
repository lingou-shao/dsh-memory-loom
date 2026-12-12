import type { Logger } from "@deepseek-ai/cordis";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
/**
* 只读评测里仍然放行的工具。
*
* 白名单，不是黑名单：以后新加一个工具，默认就是被拒的——这是唯一不会静默写坏
* 真实库的方向。这里每一项都只读；`pack` 与 `episodes` 也是，它们渲染的是已经
* 存下来的东西。
*
* `attribution`（v12 的第 17 个工具）是主体归属自检，纯读。漏掉它，只读评测连
* 「库里有多少条不知道是谁说的」都问不出来，而拒绝文案还会说它「会改动记忆」。
*
* `index` 在这里只是「工具名在白名单里」；它自己的 action 另有更细的闸门
* （`testIndexActionAllowed`），激励在真正的执行入口而不是这张表。
*
* `pack` 不在表里：它调 `index.pack()`，会写 `loom_docs` / `loom_links` 并重建
* 索引——名字听着像读，实际是写。
*/
const TEST_READ_ONLY_SUFFIXES = /* @__PURE__ */ new Set([
	"search",
	"expand",
	"index",
	"doctor",
	"episodes",
	"attribution"
]);
/** testMode 在两相解析后被追加的运行时字段：schema 与冻结 d.ts 都没有；ingest 只写 resolvedPath，tools.ts 的 doctor 用 ?? "?" 吸收。 */
interface ResolvedTestMode {
	resolvedPath: string;
	sourcePath?: string;
}
/** eval 工作副本的归属：只有它自己的 dispose 会删这个目录。 */
interface TestModeWorkspace {
	dir: string;
	working: string;
}
/** 一条路径磁盘身份的可靠部分：realpath 之后的规范串，以及存在时的 dev / ino。 */
interface PathIdentity {
	canonical: string;
	dev: number;
	ino: number;
}
/**
* 收尾的结果：有没有哪一步抛过，与抛出来的那个值本身。
*
* 分开表示是必须的——JS 允许 `throw null`，用「值是不是 null」判断有没有出错会把
* 这类异常整个吞掉。
*/
interface TeardownResult {
	failed: boolean;
	error: unknown;
}
/**
* 这次运行是哪一相。
*
* `mode` 优先；`readOnly` 是 bench.1 的旧写法，`false` 等价于建库，其余等价于评测。
* @param config - 已经过 schema 的插件配置。
* @returns "ingest" 或 "eval"。
*/
function testModeOf(config: ConfigT): "ingest" | "eval" {
	const declared = config.testMode.mode;
	if (declared === "eval" || declared === "ingest") return declared;
	return config.testMode.readOnly === false ? "ingest" : "eval";
}
/** Windows 的文件系统大小写不敏感；比较规范串前先折平，POSIX 上保持原样。 */
function foldPathCase(input: string): string {
	return process.platform === "win32" ? input.toLowerCase() : input;
}
/**
* 把一条路径化成可比较的磁盘身份。
*
* 只做 `resolve()` 不够：同一个文件可以有相对路径、符号链接、硬链接、Windows
* 大小写几种写法。这里统一成「最近存在的祖先 realpath + 剩余段」；文件存在时
* 再记下 dev / ino，硬链接（realpath 不同、inode 相同）也能认出来。
*
* 解析失败但不属于「还不存在」（ENOENT / ENOTDIR）时直接抛错：隔离检查宁可
* 停下，也不能把「判断不了」当成「不是同一个库」。
*
* @param input - 用户给的路径，绝对或相对（相对按运行时 cwd 解析）。
* @param label - 出现在错误信息里的字段名。
* @returns 规范化身份。
*/
function identifyPath(input: string, label: string): PathIdentity {
	const absolute = resolve(input);
	let canonical: string;
	let dev = -1;
	let ino = -1;
	try {
		canonical = realpathSync.native(absolute);
		const stat = statSync(canonical);
		dev = Number(stat.dev);
		ino = Number(stat.ino);
	} catch (error) {
		const code = String(error?.code ?? "");
		if (code !== "ENOENT" && code !== "ENOTDIR") throw new Error(`memory-loom: 无法可靠解析 ${label} "${input}"（${code.length > 0 ? code : String(error?.message ?? error)}）；测试模式的隔离检查不能靠猜，请先修好这个路径`);
		/*
		* 文件还没建出来（产品库首次启动、ingest 的新库都走这里）：把最近存在的
		* 祖先 realpath 化，再把还不存在的目录段按原名拼回去。
		*/
		let parent = dirname(absolute);
		const tail = [basename(absolute)];
		for (;;) {
			try {
				canonical = join(realpathSync.native(parent), ...tail);
				break;
			} catch (inner) {
				const innerCode = String(inner?.code ?? "");
				if (innerCode !== "ENOENT" && innerCode !== "ENOTDIR") throw new Error(`memory-loom: 无法可靠解析 ${label} "${input}" 的上级目录（${innerCode.length > 0 ? innerCode : String(inner?.message ?? inner)}）；测试模式的隔离检查不能靠猜`);
				const above = dirname(parent);
				if (above === parent) {
					canonical = absolute;
					break;
				}
				tail.unshift(basename(parent));
				parent = above;
			}
		}
	}
	return {
		canonical: foldPathCase(canonical),
		dev,
		ino
	};
}
/**
* 两个身份是不是同一个数据库文件。
*
* 两边都存在且 inode 可用时以 dev / ino 为准（硬链接也拦得住）；否则退回规范串
* 比较（新文件、没有可靠 inode 的文件系统）。不把「一方不存在」当成同一文件。
*
* @param left - 一条路径的身份。
* @param right - 另一条路径的身份。
* @returns 可靠判定为同一文件时为 true。
*/
function sameDatabaseFile(left: PathIdentity, right: PathIdentity): boolean {
	if (left.dev >= 0 && right.dev >= 0 && left.ino > 0 && right.ino > 0) return left.dev === right.dev && left.ino === right.ino;
	return left.canonical === right.canonical;
}
/**
* 产品库路径与测试路径撞在一起时的那句拒绝。
* @param field - `testMode.path` 或 ingest。
* @param tested - 用户给的测试路径。
* @param product - 产品的 path。
* @returns 可操作的错误信息。
*/
function sameFileRefusal(tested: string, product: string): Error {
	return new Error(`memory-loom: testMode.path "${tested}" 与产品的 path "${product}" 是同一个文件；测试模式必须读写隔离库，不能拿产品的库（或它的别名）回放或评分`);
}
/**
* 用 SQLite 自己的一致性快照复制源库。
*
* 不用 main / -wal / -shm 三次文件复制：那不是原子快照，写到一半的提交会以
* 半截状态落进副本。这里只读打开源库一次，用 SQLite 的 `VACUUM INTO` 让引擎
* 自己写出一份包含未 checkpoint WAL 页的完整镜像。选它而不是
* `DatabaseSync.serialize()`，是因为后者只在 Node >= 24.16 才有，而项目的
* engines 仍声明支持 `^22.19.0`——VACUUM INTO 在两个版本上都可用。
*
* 目标路径用参数绑定（`VACUUM INTO ?`）传入，绝不拼进 SQL 字符串：路径里的单引号、
* 分号等字符由 SQLite 绑定处理，不构成注入。目标文件已存在时 SQLite 报
* "output file already exists"，不会覆盖——与原先 `writeFileSync(..., { flag: "wx" })`
* 的"目标不能已存在"语义一致；失败时不退回文件复制，而是带原因停下。
*
* 只读连接不会改源库的业务内容；SQLite 读 WAL 时可能在源目录创建 / 更新
* `-shm`（共享内存索引）与空 `-wal`，那不是业务数据。
*
* @param configured - 已经确认存在的源库路径。
* @param working - 工作副本路径（不能已存在）。
*/
function snapshotDatabaseTo(configured: string, working: string): void {
	let source: DatabaseSync | null = null;
	try {
		source = new DatabaseSync(configured, {
			readOnly: true,
			timeout: 5e3
		});
		source.prepare("VACUUM INTO ?").run(working);
	} catch (error) {
		throw new Error(`memory-loom: testMode eval 无法从 "${configured}" 取得一致性快照（${String(error?.message ?? error)}）。不会退回逐文件复制——main / -wal / -shm 分三次拷出来的副本不保证一致。请确认源库可读、没有被独占锁定，或先停掉仍在写它的进程再重试`);
	} finally {
		if (source !== null) try {
			source.close();
		} catch {}
	}
}
/**
* 收掉一次 eval 的工作副本与它所在的目录。
*
* 删除范围严格限定在本实例自己的工作区：`loom.db`、它的 SQLite 边车，以及这个
* 唯一命名的目录。目录里可能有日记镜像（`diary.mirror` 按工作副本路径解析），
* 所以目录本身递归删；但只删这一个路径，不按前缀扫别的实例。
*
* 重复调用安全：已经不存在的文件 / 目录 `rmSync(force)` 是空操作。
*
* 清理失败不假装成功：返回 false 并留下 warn（含路径与错误码），目录原样保留
* 供人排查。
*
* @param workspace - 本实例的工作区。
* @param logger - 插件日志。
* @returns 全部删干净时为 true。
*/
function releaseTestWorkspace(workspace: TestModeWorkspace, logger: Logger): boolean {
	let removed = true;
	for (const suffix of ["", "-wal", "-shm", "-journal"]) {
		const path = workspace.working + suffix;
		try {
			rmSync(path, { force: true });
		} catch (error) {
			removed = false;
			logger.warn(`memory-loom: testMode eval 清理工作副本 "${path}" 失败（${String(error?.code ?? error?.message ?? error)}）；文件仍留在 ${workspace.dir}，可手工检查`);
		}
	}
	try {
		rmSync(workspace.dir, {
			recursive: true,
			force: true
		});
	} catch (error) {
		removed = false;
		logger.warn(`memory-loom: testMode eval 清理工作目录 "${workspace.dir}" 失败（${String(error?.code ?? error?.message ?? error)}）；目录仍在，可手工检查（只涉及本实例自己的目录）`);
	}
	if (removed) logger.info(`memory-loom: testMode eval 工作副本已清理（${workspace.dir}）`);
	return removed;
}
/**
* 收尾：先关引擎（SQLite 连接），再删工作区。
*
* 两步互相独立——关引擎抛错也必须继续删工作区，否则 Windows 上还开着的句柄
* 会让副本留到下次重启。任何一步失败都记一行 warn，并在返回值里带上**最早**的
* 那个错误，后发生的错误不覆盖它；连日志本身抛错也不改变返回值。调用方决定怎么
* 处置这个返回值：启动失败时重抛原始的启动异常，正常 dispose 时把它抛出去（不静默吞）。
*
* @param close - 关闭引擎；引擎还没建出来时传一个空操作。
* @param cleanup - 删除本实例工作区；没有工作区时为 null。
* @param logger - 插件日志。
* @returns `{ failed, error }`：`failed` 表示有没有哪一步抛过，`error` 是最早那个异常
* 本身（两步都成功时为 null）。两者必须分开——抛出来的值本身可能就是 `null`，
* 拿 `error === null` 当「没出错」会把这类异常整个漏掉。
*/
function runTeardown(close: () => void, cleanup: (() => void) | null, logger: Logger): TeardownResult {
	let failed = false;
	let first: unknown = null;
	const note = (label: string, error: unknown) => {
		if (!failed) {
			failed = true;
			first = error;
		}
		const detail = error instanceof Error ? error.message : String(error);
		try {
			logger.warn(`memory-loom: ${label}失败（${detail}）`);
		} catch {}
	};
	try {
		close();
	} catch (error) {
		note("关闭引擎", error);
	}
	try {
		cleanup?.();
	} catch (error) {
		note("清理工作副本", error);
	}
	return { failed, error: first };
}
/**
* 进入测试模式：在库被打开之前把 `config.path` 搬走。
*
* 重点不是「跑得快」，是「碰不到产品的库」。回放在插件眼里和真实对话没有区别，
* 所以两相都在开库之前换路径；跑完再删行并不等价——`memory_forget` 会留下墓碑，
* 中途崩溃还会把烂摊子留在原地。
*
* `ingest` 写 `path`（留空则新建临时目录）并**保留**，因为那是下一相和重跑的输入。
* `eval` 要求 `path` 已存在，用 SQLite 一致性快照复制一份再工作；被打分的那份库
* 在整场运行前后内容不变，模型做了什么都不会漏回源库。返回的工作区由调用方在
* 引擎关闭之后收掉。
*
* 直接改 `config`（不返回副本）：宿主手里那个对象就是后面每一次读取的入口
* （`toEngineConfig`、工具依赖、doctor 那一行），返回副本会让只有引擎用临时库，
* 其余还指着真实库。
*
* @param config - 已经过 schema 的插件配置（就地修改）。
* @param logger - 插件日志。
* @returns eval 的工作区；ingest 为 null（它的库要留给下一相）。
*/
function enterTestMode(config: ConfigT, logger: Logger): TestModeWorkspace | null {
	const mode = testModeOf(config);
	const configured = config.testMode.path.trim();
	const productPath = config.path.trim();
	const hasProductFile = productPath.length > 0 && productPath !== ":memory:";
	if (mode === "eval") {
		if (configured.length === 0 || configured === ":memory:") throw new Error("memory-loom: testMode.mode=\"eval\" 需要 testMode.path 指向一份已有的库；评测模式不新建空库——空库跑出来的分是 0，而且不会报错");
		if (!existsSync(configured)) throw new Error(`memory-loom: testMode.path "${configured}" 不存在。评测只读已有库；先把库建好（mode: "ingest"）再切到 eval`);
		/*
		* 先拦「同一个文件」再复制：相对路径、符号链接、硬链接、Windows 大小写
		* 都可能让两条不同的写法落在同一份产品库上。只要可靠判定相同，就拒绝启动。
		*/
		if (hasProductFile && sameDatabaseFile(identifyPath(configured, "testMode.path"), identifyPath(productPath, "产品的 path"))) throw sameFileRefusal(configured, productPath);
		/*
		* 目录必须由内核原子分配：`pid + Date.now()` 在同一毫秒里会撞名，而
		* `mkdirSync(recursive)` 撞名不报错——两个实例会共用一个目录，后一个在
		* `wx` 写快照时抛错，再把前一个的副本一起删掉。mkdtemp 撞名会重试。
		*/
		const dir = mkdtempSync(join(tmpdir(), "memory-loom-eval-"));
		const workspace: TestModeWorkspace = {
			dir,
			working: join(dir, "loom.db")
		};
		try {
			snapshotDatabaseTo(configured, workspace.working);
		} catch (error) {
			releaseTestWorkspace(workspace, logger);
			throw error;
		}
		config.path = workspace.working;
		config.testMode.resolvedPath = workspace.working;
		config.testMode.sourcePath = configured;
		config.testMode.readOnly = true;
		/*
		* 整场关掉整合。捕获必须留着：常驻块要拿当前问句（`lastUserText` 读 L0），
		* 而副本跑完就丢。整合不关的话，评测自己的提问会被整理成记忆——第 40 题
		* 面对的是被第 12 题改过的库。
		*/
		config.consolidation.enabled = false;
		/*
		* 备份与日记镜像一起关掉：它们的落点可以是任意外部绝对路径（`backup.dir` /
		* `diary.mirrorDir`），而 `pruneSnapshots` 还会在那个目录里**删**旧快照。
		* 评测副本跑完就丢，这两类外部副作用没有任何用处，却能写到、删到工作区
		* 之外。关掉之后 `diaryRoot` 为 null，引擎关闭时的 `syncDiary(1)` 也就
		* 无事可做。ingest 与常态模式不动。
		*/
		config.backup.enabled = false;
		config.diary.mirror = false;
		logger.info(`memory-loom: testMode eval — 源库 ${configured}（只读打开取一致性快照）→ 工作副本 ${workspace.working}；写入类工具拒绝，整合关闭，备份与日记镜像关闭`);
		return workspace;
	}
	let storePath = configured;
	if (storePath.length === 0) {
		const dir = mkdtempSync(join(tmpdir(), "memory-loom-ingest-"));
		storePath = join(dir, "loom.db");
	} else if (storePath !== ":memory:") {
		if (hasProductFile && sameDatabaseFile(identifyPath(storePath, "testMode.path"), identifyPath(productPath, "产品的 path"))) throw sameFileRefusal(storePath, productPath);
		try {
			mkdirSync(dirname(storePath), { recursive: true });
		} catch (error) {
			throw new Error(`memory-loom: testMode.path "${storePath}" is not writable (${String(error?.message ?? error)})`);
		}
	}
	config.path = storePath;
	/** 记下来，`memory_doctor` 要报这次写在哪儿。 */
	config.testMode.resolvedPath = storePath;
	config.testMode.readOnly = false;
	logger.info(`memory-loom: testMode ingest — 库 ${storePath}，允许写入与整合；产品的库不会被打开`);
	return null;
}
/**
* 把一个会改记忆的工具换成「拒绝执行」的那一个。
*
* 用注册而不是不注册：模型仍然在工具目录里看到它，于是期待 `memory_write` 存在的
* 提示词不会换一种方式失败——它得到一句说明，而这也是调用方唯一能知道本轮只读的途径。
*
* 换掉的是 `execute`，`defineLoomTool` 那层统一改名也就跟着失效了；这里自己再过一次
* `renameToolNames`，否则 `toolPrefix: loom_` 时拒绝文案会指着一个不存在的 `memory_search`。
*
* @param definition - 真工具定义。
* @param prefix - 配置的 `toolPrefix`。
* @returns 同名同 schema、`execute` 只回一句拒绝的定义。
*/
function testReadOnlyTool(definition: ToolDefinition, prefix: string) {
	return {
		...definition,
		execute: async () => renameToolNames(`memory-loom 处于测试评测模式（testMode.mode="eval"）：${definition.name} 会改动记忆，本次调用被拒绝。读取请用 memory_search / memory_expand / memory_episodes。要建库或回放，把 testMode.mode 设为 "ingest"；这不会影响产品常态——testMode.enabled=false 时一切照常读写。`, prefix)
	};
}
/**
* 这个工具名在只读运行里能不能用。
* @param name - 注册名，含前缀。
* @param prefix - 配置的 `toolPrefix`。
* @returns 只读工具为 true。
*/
function testReadAllowed(name: string, prefix: string): boolean {
	const suffix = name.startsWith(prefix) ? name.slice(prefix.length) : name;
	return TEST_READ_ONLY_SUFFIXES.has(suffix);
}
/**
* `memory_index` 在只读评测里允许哪些 action。
*
* 工具级白名单只说这个工具「整体可读」；这个工具的 action 里有三个会写库
* （promote / rebuild / gc），所以执行入口还要按 action 再过一道。白名单语义与
* 工具层一致：缺失、大小写不对、以后新加的 action 都不在里面，默认拒绝。
*
* `view` 是否可用取决于调用方跳过「没有驻留就自动 rebuild」那条写分支；本函数
* 只回答 action 名是否在只读集合里。
*
* @param action - 调用参数里的 action，未知类型按拒绝处理。
* @returns 只读 action 为 true。
*/
function testIndexActionAllowed(action: unknown): boolean {
	return action === "search" || action === "view";
}
/**
* `memory_index` 被 action 闸门拦下时的返回文案。
* @param action - 调用参数里的 action（可能缺失或不是字符串）。
* @param prefix - 配置的 `toolPrefix`。
* @returns 说明「允许哪些 action」的一句话。
*/
function testIndexRefusal(action: unknown, prefix: string): string {
	const shown = typeof action === "string" && action.length > 0 ? `action="${action}"` : "缺少 action";
	return renameToolNames(`memory-loom 处于测试评测模式（testMode.mode="eval"）：memory_index 的 ${shown} 不在允许的只读范围，本次调用被拒绝。评测里只允许 action="search" 或 "view"（view 只读当前驻留，不触发自动重建）；promote / rebuild / gc 会改动索引。`, prefix);
}
