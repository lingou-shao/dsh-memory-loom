/** Human labels used when rendering. */
const DOMAIN_LABELS = {
	work: {
		zh: "工作",
		en: "work"
	},
	study: {
		zh: "学习",
		en: "study"
	},
	life: {
		zh: "日常",
		en: "daily life"
	},
	relationship: {
		zh: "情感",
		en: "relationships"
	},
	family: {
		zh: "家庭",
		en: "family"
	},
	health: {
		zh: "健康",
		en: "health"
	},
	money: {
		zh: "财务",
		en: "money"
	},
	travel: {
		zh: "出行",
		en: "travel"
	},
	leisure: {
		zh: "娱乐",
		en: "leisure"
	},
	tech: {
		zh: "技术",
		en: "technology"
	},
	other: {
		zh: "其他",
		en: "other"
	}
};
const LEXICON = {
	work: [
		"工作",
		"项目",
		"会议",
		"同事",
		"老板",
		"领导",
		"加班",
		"客户",
		"汇报",
		"面试",
		"offer",
		"辞职",
		"公司",
		"部门",
		"deadline",
		"project",
		"meeting",
		"manager",
		"colleague",
		"client",
		"boss"
	],
	study: [
		"学习",
		"考试",
		"课程",
		"论文",
		"作业",
		"老师",
		"同学",
		"复习",
		"毕业",
		"学校",
		"专业",
		"读书",
		"考试",
		"study",
		"exam",
		"course",
		"paper",
		"school",
		"class",
		"thesis"
	],
	life: [
		"起床",
		"睡觉",
		"吃饭",
		"做饭",
		"买菜",
		"打扫",
		"房租",
		"快递",
		"洗澡",
		"散步",
		"周末",
		"日常",
		"睡",
		"吃",
		"生活",
		"sleep",
		"eat",
		"cook",
		"clean",
		"weekend",
		"groceries"
	],
	relationship: [
		"分手",
		"吵架",
		"想念",
		"约会",
		"男朋友",
		"女朋友",
		"恋爱",
		"表白",
		"暧昧",
		"伴侣",
		"婚姻",
		"感情",
		"心动",
		"喜欢的人",
		"date",
		"boyfriend",
		"girlfriend",
		"breakup",
		"miss you",
		"crush"
	],
	family: [
		"妈妈",
		"爸爸",
		"父母",
		"孩子",
		"儿子",
		"女儿",
		"爷爷",
		"奶奶",
		"家里",
		"亲戚",
		"姐姐",
		"妹妹",
		"哥哥",
		"弟弟",
		"mother",
		"father",
		"parents",
		"daughter",
		"son",
		"family"
	],
	health: [
		"生病",
		"医院",
		"医生",
		"吃药",
		"头疼",
		"发烧",
		"感冒",
		"失眠",
		"体检",
		"手术",
		"焦虑",
		"抑郁",
		"健康",
		"sick",
		"doctor",
		"hospital",
		"medicine",
		"fever",
		"anxiety",
		"health"
	],
	money: [
		"钱",
		"工资",
		"存款",
		"投资",
		"股票",
		"基金",
		"房贷",
		"账单",
		"花销",
		"省钱",
		"买",
		"预算",
		"salary",
		"money",
		"invest",
		"stock",
		"rent",
		"bill",
		"budget",
		"save"
	],
	travel: [
		"旅行",
		"出差",
		"飞机",
		"高铁",
		"酒店",
		"机票",
		"签证",
		"旅游",
		"车站",
		"机场",
		"假期",
		"trip",
		"flight",
		"hotel",
		"train",
		"visa",
		"travel",
		"airport"
	],
	leisure: [
		"电影",
		"游戏",
		"音乐",
		"小说",
		"追剧",
		"综艺",
		"演唱会",
		"运动",
		"健身",
		"画画",
		"摄影",
		"movie",
		"game",
		"music",
		"novel",
		"series",
		"concert",
		"gym",
		"hiking"
	],
	tech: [
		"代码",
		"程序",
		"bug",
		"服务器",
		"数据库",
		"部署",
		"模型",
		"ai",
		"接口",
		"版本",
		"编译",
		"code",
		"program",
		"server",
		"database",
		"deploy",
		"model",
		"api",
		"build",
		"typescript",
		"python"
	]
};
/**
* Detect the top-level domain of a passage by lexicon hits.
* @param text - any text, usually a turn or an event summary.
* @returns the strongest domain, or `other` when nothing matches.
*/
function detectDomain(text: string) {
	const lower = text.toLowerCase();
	const scores = /* @__PURE__ */ new Map();
	let total = 0;
	for (const [domain, words] of Object.entries(LEXICON)) {
		const hits: string[] = [];
		for (const word of words) if (lower.includes(word)) {
			hits.push(word);
			total++;
		}
		if (hits.length > 0) scores.set(domain, {
			count: hits.length,
			hits
		});
	}
	let best = "other";
	let bestCount = 0;
	let bestHits = [];
	for (const [domain, { count, hits }] of scores) if (count > bestCount) {
		best = domain;
		bestCount = count;
		bestHits = hits;
	}
	return {
		domain: best,
		confidence: total === 0 ? 0 : bestCount / total,
		hits: bestHits
	};
}

