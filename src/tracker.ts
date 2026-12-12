import type { TFile, Vault } from "obsidian";
import { crossing, measure, metricKey, progressFor } from "./metrics";
import type { Milestone } from "./presentation";
import { ProgressIndex } from "./progress-index";
import { Rules } from "./rules";
import type { FilesProgressSettings } from "./types";

/** Reads are bounded and cancellable. A metadata edit always wins over an older cachedRead. */
export class Tracker {
	readonly index = new ProgressIndex();
	rules: Rules;
	scanning = false;
	private generation = 0;
	private reads = new Map<string, symbol>();
	private stopped = false;

	constructor(
		private vault: Pick<Vault, "getMarkdownFiles" | "cachedRead" | "getAbstractFileByPath">,
		private settings: FilesProgressSettings,
		private readProperty: (path: string, key: string) => unknown,
		private publish: (path?: string, milestone?: Milestone) => void
	) {
		this.rules = new Rules(this.settings, this.readProperty);
	}

	refreshRules() {
		this.rules = new Rules(this.settings, this.readProperty);
	}

	stop() {
		this.stopped = true;
		this.generation++;
		this.reads.clear();
	}

	remove(path: string) {
		this.reads.delete(path);
		if (!this.index.notes.has(path)) return;
		this.index.set(path);
		this.publish(path);
	}

	edit(path: string, content: string) {
		if (this.stopped) return;
		this.reads.delete(path);
		if (!this.rules.includes(path)) return this.remove(path);
		const profile = this.rules.profile(path);
		const previous = this.index.notes.get(path);
		const next = progressFor(measure(content, profile, this.settings), profile);
		this.index.set(path, next);
		this.publish(path, crossing(previous, next));
	}

	async syncFile(file: TFile, oldPath?: string) {
		if (this.stopped) return;
		const path = file.path;
		const previous = this.index.notes.get(oldPath ?? path);
		if (oldPath) this.remove(oldPath);
		if (file.extension !== "md" || !this.rules.includes(path)) return this.remove(path);
		const profile = this.rules.profile(path);
		if (previous && previous.metrics.key === metricKey(profile, this.settings)) {
			this.index.set(path, progressFor(previous.metrics, profile));
			this.publish(path);
		} else if (await this.read(file)) this.publish(path);
	}

	private async read(file: TFile): Promise<boolean> {
		const path = file.path;
		const token = Symbol();
		this.reads.set(path, token);
		try {
			const content = await this.vault.cachedRead(file);
			if (this.reads.get(path) !== token || file.path !== path ||
				this.vault.getAbstractFileByPath(path) !== file || !this.rules.includes(path)) return false;
			const profile = this.rules.profile(path);
			this.index.set(path, progressFor(measure(content, profile, this.settings), profile));
			return true;
		} catch {
			// A file may disappear mid-scan. Never publish a made-up zero count.
			if (this.reads.get(path) === token) this.index.set(path);
			return false;
		} finally {
			if (this.reads.get(path) === token) this.reads.delete(path);
		}
	}

	async scan(force = false) {
		if (this.stopped) return;
		const generation = ++this.generation;
		this.reads.clear();
		this.scanning = true;
		const queue: TFile[] = [];
		const keep = new Set<string>();
		for (const file of this.vault.getMarkdownFiles()) {
			const path = file.path;
			if (!this.rules.includes(path)) continue;
			keep.add(path);
			const current = this.index.notes.get(path);
			if (!force && current) {
				const profile = this.rules.profile(path);
				if (current.metrics.key === metricKey(profile, this.settings)) {
					this.index.set(path, progressFor(current.metrics, profile));
					continue;
				}
			}
			queue.push(file);
		}
		for (const path of this.index.notes.keys()) if (!keep.has(path)) this.index.set(path);
		const worker = async () => {
			while (generation === this.generation && queue.length) {
				const file = queue.pop()!;
				if (this.vault.getAbstractFileByPath(file.path) === file && this.rules.includes(file.path)) {
					await this.read(file);
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(8, queue.length) }, worker));
		if (generation !== this.generation) return;
		this.scanning = false;
		this.publish();
	}
}
