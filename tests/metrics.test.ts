import { describe, expect, it } from "vitest";
import { crossing, details, matchesNext, measure, noTasks, percentLabel, progressFor } from "../src/metrics";
import { ProgressIndex, summarize } from "../src/progress-index";
import type { Profile } from "../src/rules";
import { DEFAULT_SETTINGS } from "../src/types";
import type { ProgressMode } from "../src/types";

function note(mode: ProgressMode, content: string, props: Partial<Profile> = {}, exclusions = {}) {
	const profile = { mode, target: 4, source: "Default target", sections: ["Claim", "Evidence", "Source"], ...props };
	return progressFor(measure(content, profile, { ...DEFAULT_SETTINGS, ...exclusions }), profile);
}

describe("text measures", () => {
	it("preserves legacy counts, including line endings and frontmatter, unless opted out", () => {
		const text = "---\r\nkey: value\r\n---\r\na\r\nb";
		expect(note("characters", text).metrics.count).toBe(text.length);
		expect(note("budget", text, {}, { excludeFrontmatter: true }).metrics.count).toBe(4);
		expect(note("budget", "---\n---\nA\n---\nB", {}, { excludeFrontmatter: true }).metrics.count).toBe(7);
		expect(note("characters", "a %%hide%%b <!--gone-->c", {}, { excludeComments: true }).metrics.count).toBe(5);
	});
	it("counts Unicode prose and visible link labels, excluding opted-out blocks", () => {
		const text = [
			"---", "title: hidden", "---", "Une idée [ici](https://site.test/path/to/note)",
			"%% ignored", "also ignored %%", "<!-- ignored -->", "```ts", "const x = '%%';", "```",
			"~~~~", "hidden", "~~~", "still hidden", "~~~~", "[[Folder/Page|Deux mots]]",
		].join("\n");
		const p = note("draft", text, {}, { excludeComments: true, excludeFrontmatter: true, excludeCode: true });
		expect(p.metrics.count).toBe(5);
		expect(details(p).reason).toBe("1 word past goal");
		expect(matchesNext(p, "over")).toBe(false);
	});
	it("reports precise length budgets without labelling them goals", () => {
		expect(details(note("budget", "abc")).reason).toBe("1 character available");
		expect(details(note("budget", "abcd")).reason).toBe("At limit");
		expect(details(note("budget", "abcdef")).title).toContain("+2 over");
		expect(details(note("budget", "abcdef")).reason).toBe("2 characters to cut");
		expect(matchesNext(note("budget", "abcde"), "over")).toBe(true);
		expect(matchesNext(note("budget", "abc"), "closest")).toBe(false);
		expect(percentLabel(note("budget", "a".repeat(1001), { target: 1000 }))).toBe(">100% used");
		expect(percentLabel(note("draft", "one two three"))).toBe("75%");
		expect(percentLabel(note("characters", "a".repeat(999), { target: 1000 }))).toBe("99%");
	});
	it("honors manual zero and decimals over every preset, including budgets and empty lists", () => {
		const p = note("budget", "abcdef", { manualPercent: 0 });
		expect(p.ratio).toBe(0);
		expect(matchesNext(p, "over")).toBe(false);
		expect(percentLabel(p)).toBe("0% manual");
		expect(details(p).source).toContain("Manual override");
		const q = note("checklist", "", { manualPercent: 25.75 });
		expect(noTasks(q)).toBe(false);
		expect(details(q).reason).toBe("74.25% to go");
		expect(matchesNext(q, "missing")).toBe(false);
	});
});

describe("structural measures", () => {
	it("counts nested, quoted and ordered tasks, ignoring examples, properties and comments", () => {
		const content = [
			"---", "- [x] YAML", "---", "# Things", "- [x] good", "  * [X] nested", "> 1. [ ] todo",
			"2) [/] ongoing", "~~~markdown", "- [ ] example", "~~~", "%%", "- [x] no", "%%",
			"<!--", "- [x] no", "-->", "plain [ ] not a task", "- [x]suffix",
		].join("\r\n");
		const p = note("checklist", content);
		expect(p.ratio).toBe(0.5);
		expect(p.metrics).toMatchObject({ count: 2, total: 4 });
		expect(details(p).reason).toBe("2 tasks left");
		expect(matchesNext(p, "missing")).toBe(true);
		expect(matchesNext(p, "closest")).toBe(true);
	});
	it("treats an empty checklist as unmeasured, not zero progress", () => {
		const p = note("checklist", "An ordinary note");
		expect(noTasks(p)).toBe(true);
		expect(percentLabel(p)).toBe("No tasks");
		expect(matchesNext(p, "missing")).toBe(false);
		expect(matchesNext(p, "closest")).toBe(false);
	});
	it("recognizes underlined headings, preserving internal underscores and ignoring empty siblings", () => {
		const p = note("readiness", "My_claim\n========\nA point.\n\nEvidence\n--------\n\nSource\n------\nReference",
			{ sections: ["My_claim", "Evidence", "Source"] });
		expect(p.metrics.missing).toEqual(["Evidence"]);
	});
	it("accepts content under subheadings but not empty headings, comments or code examples", () => {
		const content = [
			"# CLAIM ###", "## Details", "An argument.", "# Evidence", "%% pending %%", "```",
			"body", "# Source", "```", "## Empty subheading", "# Source", "  ", "# Appendix", "Body",
		].join("\n");
		const p = note("readiness", content);
		expect(p.metrics.missing).toEqual(["Evidence", "Source"]);
		expect(details(p).reason).toBe("Missing: Evidence, Source");
		expect(p.ratio).toBeCloseTo(1 / 3);
		expect(matchesNext(p, "missing")).toBe(true);
		const full = note("readiness", content + "\n## Evidence\n12\n## **Source**\n[[Book]]");
		expect(full.ratio).toBe(1);
		expect(matchesNext(full, "missing")).toBe(false);
	});
});

describe("visual and aggregate semantics", () => {
	it("detects only genuine threshold crossings, never initial loads or preset changes", () => {
		const near = note("draft", "a b c");
		const full = note("draft", "a b c d");
		expect(crossing(undefined, full)).toBeUndefined();
		expect(crossing(near, full)).toBe("goal");
		expect(crossing(full, note("draft", "a b c d e"))).toBeUndefined();
		expect(crossing(near, note("draft", "a b c", { target: 3 }))).toBeUndefined();
		expect(crossing(near, note("draft", "a b c", { manualPercent: 100 }))).toBeUndefined();
		expect(crossing(near, note("characters", "a b c d"))).toBeUndefined();
		expect(crossing(note("budget", "abc"), note("budget", "abcd"))).toBeUndefined();
		expect(crossing(note("budget", "abcd"), note("budget", "abcde"))).toBe("limit");
	});
	it("separates budget usage, unmeasured lists and goals, including manual overrides", () => {
		const summary = summarize([
			note("characters", "abcdef"), note("characters", "ab"), note("budget", "x", { manualPercent: 0 }),
			note("budget", "abcdef"), note("budget", "a"), note("checklist", "empty"),
		]);
		expect(summary).toMatchObject({ done: 1, started: 1, empty: 1, within: 1, over: 1, unmeasured: 1 });
		expect(summary.size).toBe(6);
		expect(summary.ratio).toBeCloseTo(0.5);
		expect(summary.details().reason).toContain("1 over budget");
		expect(summarize([note("budget", "a")]).label()).toBe("25% used");
	});
	it("propagates only the affected ancestor chain and prunes empty aggregates", () => {
		const index = new ProgressIndex();
		index.set("A/Sub/One.md", note("characters", "abcd"));
		index.set("B/Other.md", note("draft", "a b"));
		const other = index.folders.get("B");
		index.set("A/Two.md", note("characters", ""));
		expect(index.folders.get("A")?.ratio).toBe(0.5);
		index.set("A/Sub/One.md", note("characters", "ab"));
		expect(index.folders.get("A")?.ratio).toBe(0.25);
		expect(index.folders.get("A/Sub")?.started).toBe(1);
		index.set("A/Sub/One.md");
		expect(index.folders.has("A/Sub")).toBe(false);
		expect(index.folders.get("A")?.size).toBe(1);
		expect(index.folders.get("B")).toBe(other);
	});
});
