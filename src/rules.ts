import { parentPath, parseMode, parseManualProgress } from "./types";
import type { FilesProgressSettings, FolderRule, ProgressMode } from "./types";

export interface Profile {
	mode: ProgressMode;
	/** Length goal only. Structural modes derive their own denominator. */
	target: number;
	source: string;
	sections: string[];
	manualPercent?: number;
}

type PropertyReader = (path: string, property: string) => unknown;

export function folderPath(path: string): string {
	return path.trim().replace(/^\/+|\/+$/g, "");
}

function folderSet(paths: string[]) {
	return new Set(paths.map(folderPath).filter(Boolean));
}

function unit(mode: ProgressMode) {
	if (mode === "draft") return "words";
	if (mode === "characters" || mode === "budget") return "characters";
	return mode;
}

/** Rebuild on settings changes, not on each keystroke in a note. */
export class Rules {
	private included: Set<string>;
	private excluded: Set<string>;
	private shown: Set<string>;
	private hidden: Set<string>;
	private folders = new Map<string, FolderRule>();

	constructor(private settings: FilesProgressSettings, private read: PropertyReader) {
		this.included = folderSet(settings.includedFolders);
		this.excluded = folderSet(settings.excludedFolders);
		this.shown = new Set(settings.includedFiles.map((s) => s.trim()));
		this.hidden = new Set(settings.excludedFiles.map((s) => s.trim()));
		for (const rule of settings.folderRules) {
			const dir = folderPath(rule.path);
			if (dir && !this.folders.has(dir)) this.folders.set(dir, rule);
		}
	}

	includes(path: string): boolean {
		if (this.hidden.has(path)) return false;
		if (this.shown.has(path)) return true;
		const key = this.settings.scopeProperty.trim();
		const value = key ? this.read(path, key) : undefined;
		if (value !== undefined && value !== null) {
			return !(value === false || value === "false" || value === "no" || value === 0);
		}
		for (let dir = path; dir; dir = parentPath(dir)) {
			if (this.excluded.has(dir)) return false;
			if (this.included.has(dir)) return true;
		}
		return this.settings.scopeBase === "all";
	}

	folder(dir: string): FolderRule | undefined {
		return this.folders.get(dir);
	}

	profile(path: string, isFolder = false): Profile {
		const s = this.settings;
		const value = (key: string) => !isFolder && key.trim() ? this.read(path, key.trim()) : undefined;
		const override = parseMode(value(s.modeProperty));
		const chain: FolderRule[] = [];
		for (let dir = isFolder ? path : parentPath(path); dir; dir = parentPath(dir)) {
			const rule = this.folder(dir);
			if (rule) chain.push(rule);
		}
		const modeRule = chain.find((r) => r.mode);
		const mode = override ?? modeRule?.mode ?? s.mode;
		const manualPercent = parseManualProgress(value(s.manualProgressProperty));
		const sectionRule = chain.find((r) => r.sections?.length);
		const sections = sectionRule?.sections ?? s.sections;
		let source = override ? "Note preset" : modeRule ? "Preset from " + folderPath(modeRule.path) : "Default preset";
		if (mode === "checklist" || mode === "readiness") {
			if (mode === "readiness") {
				source = sectionRule ? "Requirements from " + folderPath(sectionRule.path) : "Default requirements";
			}
			return { mode, sections, manualPercent, target: 0, source };
		}

		// Never transfer an ancestor's character count to a draft measured in words.
		const raw = value(s.targetProperty);
		const target = typeof raw === "string" || typeof raw === "number" ? Math.round(Number(raw)) : 0;
		if (Number.isFinite(target) && target > 0) {
			return { mode, sections, manualPercent, target, source: "Note target" };
		}
		let inherited: ProgressMode = s.mode;
		let amount = mode === "draft" ? s.targetWords : s.targetChars;
		source = "Default target";
		for (const rule of chain.reverse()) {
			inherited = rule.mode ?? inherited;
			if (rule.target && unit(inherited) === unit(mode)) {
				amount = rule.target;
				source = "Target inherited from " + folderPath(rule.path);
			}
		}
		return { mode, sections, manualPercent, target: amount, source };
	}
}
