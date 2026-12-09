const POSITIVE = [
	"喜欢",
	"爱",
	"开心",
	"高兴",
	"幸福",
	"谢谢",
	"感谢",
	"太好了",
	"棒",
	"满意",
	"放心",
	"期待",
	"感动",
	"骄傲",
	"哈哈",
	"笑",
	"温柔",
	"可爱",
	"舒服",
	"安心",
	"love",
	"happy",
	"glad",
	"great",
	"thanks",
	"thank you",
	"excited",
	"proud",
	"wonderful",
	"amazing",
	"cute"
];
const NEGATIVE = [
	"讨厌",
	"恨",
	"难过",
	"伤心",
	"生气",
	"愤怒",
	"害怕",
	"担心",
	"焦虑",
	"痛苦",
	"失望",
	"委屈",
	"烦",
	"累",
	"崩溃",
	"孤独",
	"后悔",
	"羞",
	"尴尬",
	"不行",
	"糟糕",
	"讨厌",
	"hate",
	"sad",
	"angry",
	"afraid",
	"scared",
	"worried",
	"anxious",
	"tired",
	"exhausted",
	"upset",
	"lonely",
	"sorry"
];
const INTENSIFIERS = [
	"非常",
	"特别",
	"十分",
	"极其",
	"真的",
	"太",
	"超",
	"最",
	"死",
	"巨",
	"超级",
	"极其",
	"好想",
	"really",
	"very",
	"extremely",
	"so",
	"totally",
	"absolutely"
];
const INTIMACY = [
	"我",
	"你",
	"我们",
	"一起",
	"陪",
	"答应",
	"秘密",
	"只有你",
	"别告诉",
	"第一次",
	"永远",
	"一直",
	"i ",
	"you",
	"we ",
	"us ",
	"secret",
	"promise",
	"always",
	"never"
];
/** Count case-insensitive occurrences of any phrase. */
function countHits(text: string, phrases: string[]) {
	let hits = 0;
	for (const phrase of phrases) {
		let from = 0;
		while (true) {
			const at = text.indexOf(phrase, from);
			if (at < 0) break;
			hits++;
			from = at + phrase.length;
		}
	}
	return hits;
}
/**
* Score the emotional charge of a passage with rules alone.
* @param text - the passage, usually one turn of the conversation.
* @returns salience plus valence/arousal, all bounded.
*/
function readEmotion(text: string) {
	if (text.trim().length === 0) return {
		salience: 0,
		valence: 0,
		arousal: 0,
		cues: []
	};
	const lower = text.toLowerCase();
	const positive = countHits(lower, POSITIVE);
	const negative = countHits(lower, NEGATIVE);
	const intense = countHits(lower, INTENSIFIERS);
	const intimate = countHits(lower, INTIMACY);
	const exclamations = (text.match(/[!！]/gu) ?? []).length;
	const questions = (text.match(/[?？]/gu) ?? []).length;
	const repeats = /([!！?？。])\1{1,}/u.test(text) ? 1 : 0;
	const lengthFactor = Math.min(1, text.length / 220);
	const emotional = positive + negative;
	const valenceRaw = positive - negative;
	const valence = emotional === 0 ? 0 : Math.max(-1, Math.min(1, valenceRaw / Math.max(2, emotional)));
	const arousal = Math.min(1, exclamations * .18 + intense * .12 + repeats * .1 + emotional * .1 + questions * .02);
	let salience = .08;
	salience += Math.min(.42, emotional * .14);
	salience += Math.min(.18, intense * .06);
	salience += Math.min(.12, exclamations * .04);
	salience += repeats * .05;
	salience += Math.min(.1, intimate * .02);
	salience += lengthFactor * .05;
	salience += Math.abs(valence) * .12;
	salience = Math.max(0, Math.min(1, salience));
	const cues: string[] = [];
	if (positive > 0) cues.push("positive");
	if (negative > 0) cues.push("negative");
	if (intense > 0) cues.push("intensifier");
	if (intimate > 0) cues.push("intimacy");
	if (exclamations > 0 || repeats > 0) cues.push("punct");
	return {
		salience,
		valence,
		arousal,
		cues
	};
}
/**
* Combine a rule reading with a model reading. The model wins on salience
* when it is present, but the rule value still smooths extreme swings.
* @param rule - the online reading.
* @param model - the offline reading, when the consolidation call produced one.
* @returns the reading consolidation stores.
*/
function blendEmotion(rule: { salience: number; valence: number; arousal: number; cues: string[] }, model: { salience?: number; valence?: number; arousal?: number } | undefined) {
	if (model === void 0 || model.salience === void 0) return rule;
	return {
		salience: Math.max(0, Math.min(1, model.salience * .75 + rule.salience * .25)),
		valence: Math.max(-1, Math.min(1, model.valence ?? rule.valence)),
		arousal: Math.max(0, Math.min(1, model.arousal ?? rule.arousal)),
		cues: [...new Set([...rule.cues, "model"])]
	};
}

