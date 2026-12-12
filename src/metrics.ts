import { formatManualPercent, resolveCompletion } from "./types";
import type { Completion, FilesProgressSettings, ProgressMode } from "./types";
import type { Profile } from "./rules";

export interface Metrics {
	/** Cache only numbers and names of missing requirements, never the note text. */
	key: string;
	chars: number;
	count: number;
	total?: number;
	missing?: string[];
}

export interface Progress extends Completion {
	mode: ProgressMode;
	metrics: Metrics;
	source: string;
}

export type NextFilter = "all" | "closest" | "over" | "missing";

export interface Details {
	title: string;
	reason: string;
	source: string;
}

type Exclusions = Pick<FilesProgressSettings, "excludeFrontmatter" | "excludeCode" | "excludeComments">;

export function metricKey(profile: Profile, s: Exclusions): string {
	const { mode, sections } = profile;
	if (mode === "readiness") return JSON.stringify([mode, sections]);
	if (mode === "checklist") return mode;
	return [mode === "draft" ? "words" : "characters",
		s.excludeFrontmatter, s.excludeCode, s.excludeComments].join(":");
}

function stripYaml(text: string): string {
	return text.replace(/^\uFEFF?---[ \t]*\r?\n(?:[^\n]*\n)*?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/, "");
}

/** Preserve line endings for character budgets. A fenced example cannot open a comment. */
function stripBlocks(text: string, code: boolean, comments: boolean): string {
	if (!code && !comments) return text;
	let fence = "";
	let comment = "";
	const output: string[] = [];
	for (const match of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
		const line = match[0];
		const marker = line.replace(/^(?:[ \t]*>[ \t]?)+/, "").trimStart().match(/^(`{3,}|~{3,})(.*)/);
		if (fence) {
			if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = "";
			if (!code) output.push(line);
			continue;
		}
		if (!comment && marker) {
			fence = marker[1];
			if (!code) output.push(line);
			continue;
		}
		if (!comments) {
			output.push(line);
			continue;
		}
		let pos = 0;
		while (pos < line.length) {
			if (comment) {
				const end = line.indexOf(comment, pos);
				if (end < 0) break;
				pos = end + comment.length;
				comment = "";
			} else {
				const obsidian = line.indexOf("%%", pos);
				const html = line.indexOf("<!--", pos);
				const start = html === -1 || (obsidian >= 0 && obsidian < html) ? obsidian : html;
				if (start < 0) {
					output.push(line.slice(pos));
					break;
				}
				output.push(line.slice(pos, start));
				comment = start === html ? "-->" : "%%";
				pos = start + (start === html ? 4 : 2);
			}
		}
	}
	return output.join("");
}

function readableText(text: string): string {
	return text
		.replace(/!?\[\[([^\]\n|]+)\|([^\]\n]+)\]\]/g, "$2")
		.replace(/\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
		.replace(/<\/?[a-zA-Z][^>\n]*>/g, " ");
}

let segmenter: Intl.Segmenter | undefined;
function countWords(text: string): number {
	const prose = readableText(text);
	if (typeof Intl.Segmenter === "function") {
		segmenter ??= new Intl.Segmenter(undefined, { granularity: "word" });
		let count = 0;
		for (const part of segmenter.segment(prose)) if (part.isWordLike) count++;
		return count;
	}
	return prose.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*(?:['’][\p{L}\p{N}\p{M}]+)*/gu)?.length ?? 0;
}

function missingSections(body: string, sections: string[]): string[] {
	const key = (s: string) => s.trim().replace(/^[*`_]+|[*`_]+$/g, "").trim().normalize().toLowerCase();
	const filled = new Set<string>();
	const stack: { depth: number; name: string }[] = [];
	const lines = body.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const heading = line.match(/^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/);
		// A single line of prose followed by === or --- is a Setext heading.
		const underline = !heading && /^ {0,3}(?![>+\s-])\S/.test(line)
			? lines[i + 1]?.match(/^ {0,3}(=+|-+)[ \t]*$/) : undefined;
		if (heading || underline) {
			const depth = heading ? heading[1].length : underline?.[1][0] === "=" ? 1 : 2;
			while (stack.length && stack[stack.length - 1].depth >= depth) stack.pop();
			const name = heading ? (heading[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "") : line;
			stack.push({ depth, name: key(name) });
			if (underline) i++;
		} else if (stack.length && line.replace(/^\s*[-*+]\s+\[.\]\s*/, "").replace(/[\s>*_~`#-]/g, "")) {
			for (const heading of stack) filled.add(heading.name);
		}
	}
	return sections.filter((s) => !filled.has(key(s)));
}

export function measure(content: string, profile: Profile, settings: Exclusions): Metrics {
	const key = metricKey(profile, settings);
	const structural = profile.mode === "checklist" || profile.mode === "readiness";
	const body = stripBlocks(
		structural || settings.excludeFrontmatter ? stripYaml(content) : content,
		structural || settings.excludeCode, structural || settings.excludeComments
	);
	const chars = body.length;
	switch (profile.mode) {
		case "checklist": {
			let total = 0;
			let count = 0;
			for (const match of body.matchAll(/^[ \t]*(?:>[ \t]*)*(?:[-+*]|\d+[.)])[ \t]+\[([^\]\r\n])\](?=[ \t\r\n]|$)/gm)) {
				total++;
				if (match[1].toLowerCase() === "x") count++;
			}
			return { key, chars, count, total };
		}
		case "readiness": {
			const total = profile.sections.length;
			const missing = missingSections(body, profile.sections);
			return { key, chars, count: total - missing.length, total, missing };
		}
		case "draft": return { key, chars, count: countWords(body) };
		default: return { key, chars, count: chars };
	}
}

export function progressFor(metrics: Metrics, profile: Profile): Progress {
	const completion = resolveCompletion(metrics.count, metrics.total ?? profile.target, profile.manualPercent);
	return { ...completion, mode: profile.mode, metrics, source: profile.source };
}

export function noTasks(p: Progress): boolean {
	return p.manualPercent === undefined && p.mode === "checklist" && !p.target;
}

export function budget(p: Progress): boolean {
	return p.manualPercent === undefined && p.mode === "budget";
}

export function matchesNext(p: Progress, filter: NextFilter): boolean {
	switch (filter) {
		case "all": return true;
		case "closest": return !budget(p) && !noTasks(p) && p.ratio < 1;
		case "over": return budget(p) && p.ratio > 1;
		case "missing": return p.manualPercent === undefined && !noTasks(p) && p.ratio < 1 &&
			(p.mode === "readiness" || p.mode === "checklist");
	}
}

export function percentLabel(p: Progress): string {
	if (noTasks(p)) return "No tasks";
	if (p.manualPercent !== undefined) return formatManualPercent(p.manualPercent) + "% manual";
	// Don't round a nearly complete goal to 100% or hide a small overrun.
	const percent = p.ratio * 100;
	const label = percent > 100 && percent < 101 ? ">100" :
		percent > 0 && percent < 1 ? "<1" : String(percent < 100 ? Math.min(99, Math.round(percent)) : Math.round(percent));
	return label + (budget(p) ? "% used" : "%");
}

function quantity(n: number, unit: string): string {
	return n.toLocaleString() + " " + unit + (n === 1 ? "" : "s");
}

export function details(p: Progress): Details {
	const { mode, metrics: { count, missing }, target, manualPercent } = p;
	const unit = mode === "draft" ? "word" : mode === "checklist" ? "task" :
		mode === "readiness" ? "section" : "character";
	const delta = target - count;
	const over = budget(p) && delta < 0 ? " · +" + (-delta).toLocaleString() + " over" : "";
	const title = count.toLocaleString() + " / " + quantity(target, unit) + over;
	if (manualPercent !== undefined) {
		return {
			title: percentLabel(p),
			reason: manualPercent === 100 ? "Goal met" : formatManualPercent(100 - manualPercent) + "% to go",
			source: "Manual override · " + (target ? title : "No tasks"),
		};
	}
	if (noTasks(p)) return { title: "No tasks", reason: "Add a checklist to track progress", source: p.source };
	let reason: string;
	if (budget(p)) {
		reason = delta < 0 ? quantity(-delta, unit) + " to cut" : delta === 0 ? "At limit" : quantity(delta, unit) + " available";
	} else if (missing?.length) {
		reason = "Missing: " + missing.join(", ");
	} else if (delta > 0) {
		reason = quantity(delta, unit) + (mode === "checklist" ? " left" : " to go");
	} else if (delta === 0) {
		reason = mode === "checklist" ? "All tasks done" : mode === "readiness" ? "All sections filled" : "Goal met";
	} else {
		reason = quantity(-delta, unit) + " past goal";
	}
	return { title, reason, source: p.source };
}

/** Repainting, rescanning, changing the target or switching modes is not a writing milestone. */
export function crossing(before: Progress | undefined, after: Progress): "goal" | "limit" | undefined {
	if (!before || before.mode !== after.mode || before.metrics.key !== after.metrics.key ||
		before.manualPercent !== undefined || after.manualPercent !== undefined ||
		before.target !== after.target || !after.target) return;
	if (budget(after)) return before.ratio <= 1 && after.ratio > 1 ? "limit" : undefined;
	if (before.ratio < 1 && after.ratio >= 1) return "goal";
}
