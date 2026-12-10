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
*/
const TEST_READ_ONLY_SUFFIXES = /* @__PURE__ */ new Set([
	"search",
	"expand",
	"index",
	"doctor",
	"episodes",
	"pack",
	"attribution"
]);
/** testMode 在两相解析后被追加的运行时字段：schema 与冻结 d.ts 都没有；ingest 只写 resolvedPath，tools.ts 的 doctor 用 ?? "?" 吸收。 */
interface ResolvedTestMode {
	resolvedPath: string;
	sourcePath?: string;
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
/**
* 进入测试模式：在库被打开之前把 `config.path` 搬走。
*
* 重点不是「跑得快」，是「碰不到产品的库」。回放在插件眼里和真实对话没有区别，
* 所以两相都在开库之前换路径；跑完再删行并不等价——`memory_forget` 会留下墓碑，
* 中途崩溃还会把烂摊子留在原地。
*
* `ingest` 写 `path`（留空则新建临时目录）并**保留**，因为那是下一相和重跑的输入。
* `eval` 要求 `path` 已存在，复制一份再工作，于是被打分的那份库在整场运行前后
* 逐字节相同，模型做了什么都不会改变它。
*
* 直接改 `config`（不返回副本）：宿主手里那个对象就是后面每一次读取的入口
* （`toEngineConfig`、工具依赖、doctor 那一行），返回副本会让只有引擎用临时库，
* 其余还指着真实库。
*
* @param config - 已经过 schema 的插件配置（就地修改）。
* @param logger - 插件日志。
*/
function enterTestMode(config: ConfigT, logger: Logger) {
	const mode = testModeOf(config);
	const configured = config.testMode.path.trim();
	if (mode === "eval") {
		if (configured.length === 0 || configured === ":memory:") throw new Error("memory-loom: testMode.mode=\"eval\" 需要 testMode.path 指向一份已有的库；评测模式不新建空库——空库跑出来的分是 0，而且不会报错");
		if (!existsSync(configured)) throw new Error(`memory-loom: testMode.path "${configured}" 不存在。评测只读已有库；先把库建好（mode: "ingest"）再切到 eval`);
		const dir = join(tmpdir(), `memory-loom-eval-${process.pid}-${Date.now().toString(36)}`);
		mkdirSync(dir, { recursive: true });
		const working = join(dir, "loom.db");
		/*
		* 字节复制，不用 `VACUUM INTO` / `backup()`：那两个都会打开源库，而打开就可能写
		* （一次 WAL checkpoint 就是写）。`-wal` / `-shm` 一起复制，副本才恢复到源库现在
		* 的状态——少了 `-wal`，最后几次提交就不在副本里。
		*/
		copyFileSync(configured, working);
		for (const suffix of ["-wal", "-shm"]) if (existsSync(configured + suffix)) copyFileSync(configured + suffix, working + suffix);
		config.path = working;
		config.testMode.resolvedPath = working;
		config.testMode.sourcePath = configured;
		config.testMode.readOnly = true;
		/*
		* 整场关掉整合。捕获必须留着：常驻块要拿当前问句（`lastUserText` 读 L0），
		* 而副本跑完就丢。整合不关的话，评测自己的提问会被整理成记忆——第 40 题
		* 面对的是被第 12 题改过的库。
		*/
		config.consolidation.enabled = false;
		logger.info(`memory-loom: testMode eval — 源库 ${configured}（只读到复制为止）→ 工作副本 ${working}；写入类工具拒绝，整合关闭`);
		return;
	}
	let storePath = configured;
	if (storePath.length === 0) {
		const dir = join(tmpdir(), `memory-loom-ingest-${process.pid}-${Date.now().toString(36)}`);
		mkdirSync(dir, { recursive: true });
		storePath = join(dir, "loom.db");
	} else if (storePath !== ":memory:" && isAbsolute(storePath)) {
		if (config.path !== "" && resolve(storePath) === resolve(config.path)) throw new Error(`memory-loom: testMode.mode="ingest" 的 path 和产品的 path 是同一个文件（${storePath}）；建库必须写隔离库，否则回放会写进真实记忆`);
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
