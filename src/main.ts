import {
	Menu,
	Notice,
	Plugin,
	TFile,
	TFolder,
} from "obsidian";
import type { TAbstractFile } from "obsidian";
import {
	BUILT_IN_PALETTES,
	DEFAULT_SETTINGS,
	FilesProgressSettings,
	Palette,
	findPalette,
	normalizeSettings,
	parentPath,
} from "./types";
import { details, percentLabel } from "./metrics";
import type { NextFilter } from "./metrics";
import { clearAppearance, setAppearance } from "./presentation";
import type { Milestone } from "./presentation";
import { Explorer } from "./explorer";
import { Tracker } from "./tracker";
import { BulkProgressModal, ClearProgressOverridesModal, DetailModal } from "./modals";
import { FilesProgressSettingTab } from "./settings-tab";
import { ProgressView, VIEW_TYPE_PROGRESS } from "./view";
import {
	UNCHANGED_PATCH,
	applyBulkProgressPatch,
	progressMenuActions,
} from "./progress-actions";
import type {
	BulkProgressPatch,
	ProgressMenuAction,
	ProgressSelectionItem,
} from "./progress-actions";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export default class FilesProgressPlugin extends Plugin {
	settings: FilesProgressSettings = DEFAULT_SETTINGS;
	tracker!: Tracker;

	private explorers = new Map<HTMLElement, Explorer>();
	private statusBarEl: HTMLElement | null = null;
	private scanTimer?: number;
	private ready = false;
	private stopped = false;

	onload() {
		void this.initialize();
	}

	private async initialize() {
		await this.loadSettings();
		if (this.stopped) return;
		this.tracker = new Tracker(this.app.vault, this.settings,
			(path, key) => this.frontmatterValue(path, key),
			(path, milestone) => this.publish(path, milestone));
		this.addSettingTab(new FilesProgressSettingTab(this.app, this));
		this.applyBarThickness();

		this.registerView(VIEW_TYPE_PROGRESS, (leaf) => new ProgressView(leaf, this));
		this.addRibbonIcon("gauge", "Files progress", () => void this.activateView());

		this.statusBarEl = this.addStatusBarItem();
		this.statusBarEl.addClass("mod-clickable");
		this.statusBarEl.setAttr("aria-label", "Open files progress");
		this.statusBarEl.onClickEvent(() => void this.activateView());
		this.statusBarEl.hide();

		this.registerEvent(this.app.metadataCache.on("changed", (file, data) => {
			if (this.ready && file.extension === "md") this.tracker.edit(file.path, data);
		}));
		this.registerEvent(this.app.vault.on("create", (file) => {
			if (this.ready && file instanceof TFile && file.extension === "md") {
				void this.tracker.syncFile(file);
			}
		}));
		this.registerEvent(this.app.vault.on("delete", (file) => {
			if (file instanceof TFolder) this.queueScan();
			else this.tracker.remove(file.path);
		}));
		this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
			this.fixPathsOnRename(file.path, oldPath);
			if (!this.ready) return;
			if (file instanceof TFile) void this.tracker.syncFile(file, oldPath);
			else this.queueScan();
		}));

		// Catches newly created explorer leaves and deferred views finishing loading.
		this.registerEvent(
			this.app.workspace.on("layout-change", () => this.attachToExplorers())
		);

		// Re-resolve palettes when the theme flips between light and dark
		// (including "adapt to system" switches).
		this.registerEvent(
			this.app.workspace.on("css-change", () => {
				this.publish();
			})
		);

		this.registerEvent(
			this.app.workspace.on("active-leaf-change", () => this.updateStatusBar())
		);
		this.registerEvent(this.app.workspace.on("file-open", () => this.updateStatusBar()));

		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, file, source) => {
				this.addProgressMenuItems(menu, [file], source);
			})
		);
		this.registerEvent(
			this.app.workspace.on("files-menu", (menu, files, source) => {
				this.addProgressMenuItems(menu, files, source);
			})
		);

		this.addCommand({
			id: "recalculate",
			name: "Recalculate all progress bars",
			callback: () => void this.scanVault(true),
		});
		this.addCommand({
			id: "open-view",
			name: "Open progress view",
			callback: () => void this.activateView(),
		});
		this.addCommand({
			id: "next-notes",
			name: "Open next notes",
			callback: () => void this.activateView("closest"),
		});
		this.addCommand({
			id: "toggle-file",
			name: "Toggle progress bar for active note",
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!file || file.extension !== "md") return false;
				if (!checking) void this.toggleFileScope(file.path);
				return true;
			},
		});

		this.app.workspace.onLayoutReady(() => {
			if (this.stopped) return;
			this.ready = true;
			this.attachToExplorers();
			void this.scanVault();
		});
	}

	onunload() {
		this.stopped = true;
		this.tracker?.stop();
		if (this.scanTimer !== undefined) window.clearTimeout(this.scanTimer);
		for (const doc of this.pluginDocuments()) clearAppearance(doc);
		for (const explorer of this.explorers.values()) explorer.destroy();
		this.explorers.clear();
	}

	async loadSettings() {
		const data: unknown = await this.loadData();
		this.settings = normalizeSettings(data);
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	applyBarThickness() {
		for (const doc of this.pluginDocuments()) setAppearance(doc, this.settings);
	}

	private pluginDocuments(): Set<Document> {
		const documents = new Set([activeDocument, ...Array.from(this.explorers.keys(), (el) => el.doc)]);
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_PROGRESS)) {
			if (leaf.view instanceof ProgressView) documents.add(leaf.view.contentEl.doc);
		}
		return documents;
	}

	settingsChanged(reindex = true) {
		this.applyBarThickness();
		this.tracker.refreshRules();
		if (reindex) this.queueScan();
		else this.publish();
	}

	private queueScan() {
		if (this.scanTimer !== undefined) window.clearTimeout(this.scanTimer);
		this.scanTimer = window.setTimeout(() => void this.scanVault(), 120);
	}

	async scanVault(force = false) {
		if (this.scanTimer !== undefined) window.clearTimeout(this.scanTimer);
		this.scanTimer = undefined;
		await this.tracker.scan(force);
	}

	private publish(path?: string, milestone?: Milestone) {
		if (this.stopped) return;
		for (const explorer of this.explorers.values()) explorer.refresh(path, milestone);
		if (!path || path === this.app.workspace.getActiveFile()?.path) this.updateStatusBar();
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_PROGRESS)) {
			if (leaf.view instanceof ProgressView) leaf.view.requestRender(path, milestone);
		}
	}

	private menuSelection(files: TAbstractFile[]): ProgressSelectionItem[] {
		const seen = new Set<string>();
		const selection: ProgressSelectionItem[] = [];
		for (const file of files) {
			const kind =
				file instanceof TFile && file.extension === "md"
					? "file"
					: file instanceof TFolder && file.path !== "/"
					? "folder"
					: undefined;
			if (!kind || seen.has(file.path)) continue;
			seen.add(file.path);
			selection.push({ kind, path: file.path });
		}
		return selection;
	}

	private addProgressMenuItems(menu: Menu, files: TAbstractFile[], source: string) {
		const selection = this.menuSelection(files);
		if (!selection.length) return;
		if (source !== VIEW_TYPE_PROGRESS) menu.addSeparator();
		if (selection.length === 1) {
			const { path } = selection[0];
			const index = this.tracker.index;
			if (index.notes.has(path) || index.folders.has(path)) {
				menu.addItem((item) => item.setTitle("Progress details").setIcon("info")
					.onClick(() => new DetailModal(this, path).open()));
			}
		}
		const actions = progressMenuActions(
			selection,
			selection.every((item) => this.isIncluded(item.path))
		);
		for (const action of actions) {
			const details: Record<
				ProgressMenuAction,
				{ title: string; icon: string; run: () => void }
			> = {
				settings: {
					title: "Progress settings…",
					icon: "gauge",
					run: () => new BulkProgressModal(this, selection).open(),
				},
				show: {
					title: selection.length === 1 ? "Show progress bar" : "Show progress bars",
					icon: "eye",
					run: () => void this.applyProgressPatch(selection, { ...UNCHANGED_PATCH, scope: "show" }),
				},
				hide: {
					title: selection.length === 1 ? "Hide progress bar" : "Hide progress bars",
					icon: "eye-off",
					run: () => void this.applyProgressPatch(selection, { ...UNCHANGED_PATCH, scope: "hide" }),
				},
				manual: {
					title: "Set manual progress…",
					icon: "percent",
					run: () => new BulkProgressModal(this, selection, "manual").open(),
				},
				target: {
					title: "Set progress target…",
					icon: "target",
					run: () => new BulkProgressModal(this, selection, "target").open(),
				},
				palette: {
					title: "Set color palette…",
					icon: "palette",
					run: () => new BulkProgressModal(this, selection, "palette").open(),
				},
				clear: {
					title: "Clear progress overrides…",
					icon: "eraser",
					run: () => new ClearProgressOverridesModal(this, selection).open(),
				},
			};
			const detail = details[action];
			menu.addItem((item) =>
				item.setTitle(detail.title).setIcon(detail.icon).onClick(detail.run)
			);
		}
	}

	async applyProgressPatch(selection: ProgressSelectionItem[], patch: BulkProgressPatch) {
		const touchesFiles = selection.some((item) => item.kind === "file");
		const touchesFrontmatter =
			touchesFiles &&
			(patch.scope === "clear" ||
				patch.preset.mode !== "unchanged" ||
				patch.manual.mode !== "unchanged" ||
				patch.target.mode !== "unchanged" ||
				patch.palette.mode !== "unchanged");
		if (touchesFrontmatter) {
			const conflict = this.frontmatterPropertyConflict();
			if (conflict) {
				new Notice(`Files Progress: ${conflict} Give each frontmatter setting a unique property.`);
				return;
			}
			const missing = [
				patch.preset.mode === "set" && !this.settings.modeProperty.trim() ? "preset" : "",
				patch.manual.mode === "set" && !this.settings.manualProgressProperty.trim()
					? "manual progress"
					: "",
				patch.target.mode === "set" && !this.settings.targetProperty.trim()
					? "target"
					: "",
				patch.palette.mode === "set" && !this.settings.paletteProperty.trim()
					? "palette"
					: "",
			].filter(Boolean);
			if (missing.length) {
				new Notice(`Configure the ${missing.join(", ")} frontmatter property before applying this change.`);
				return;
			}
		}

		try {
			const result = await applyBulkProgressPatch(
				{
					settings: this.settings,
					writeFrontmatter: async (path, update) => {
						const file = this.app.vault.getAbstractFileByPath(path);
						if (!(file instanceof TFile) || file.extension !== "md") {
							throw new Error("Note no longer exists");
						}
						await this.app.fileManager.processFrontMatter(file, update);
					},
					saveSettings: () => this.saveSettings(),
				},
				selection,
				patch
			);
			if (patch.scope !== "unchanged" || selection.some((item) => item.kind === "folder")) {
				this.settingsChanged();
			}
			if (result.failedFiles.length) {
				new Notice(
					`Files Progress updated ${result.updatedFiles} note${
						result.updatedFiles === 1 ? "" : "s"
					}; ${result.failedFiles.length} failed.`
				);
			}
		} catch (error) {
			new Notice(error instanceof Error ? error.message : "Files Progress could not apply the changes.");
		}
	}

	// ---------- scope ----------

	frontmatterValue(path: string, property: string): unknown {
		const key = property.trim();
		if (!key) return undefined;
		const frontmatter: unknown = this.app.metadataCache.getCache(path)?.frontmatter;
		return isRecord(frontmatter) ? frontmatter[key] : undefined;
	}

	frontmatterPropertyConflict(): string | undefined {
		const entries = [
			["Scope", this.settings.scopeProperty],
			["Preset", this.settings.modeProperty],
			["Manual progress", this.settings.manualProgressProperty],
			["Target", this.settings.targetProperty],
			["Palette", this.settings.paletteProperty],
		] as const;
		const owners = new Map<string, string>();
		for (const [label, rawKey] of entries) {
			const key = rawKey.trim();
			if (!key) continue;
			const owner = owners.get(key);
			if (owner) return `${owner} and ${label.toLowerCase()} use the same property (${key}).`;
			owners.set(key, label);
		}
		return undefined;
	}

	isIncluded(path: string): boolean {
		return this.tracker.rules.includes(path);
	}

	async toggleFileScope(path: string) {
		await this.applyProgressPatch([{ kind: "file", path }], {
			...UNCHANGED_PATCH, scope: this.isIncluded(path) ? "hide" : "show",
		});
	}

	/** Keep scope lists and folder rules valid when files/folders are renamed. */
	private fixPathsOnRename(newPath: string, oldPath: string) {
		const s = this.settings;
		let changed = false;
		const fix = (p: string): string => {
			const trimmed = p.trim();
			if (trimmed === oldPath) {
				changed = true;
				return newPath;
			}
			if (trimmed.startsWith(oldPath + "/")) {
				changed = true;
				return newPath + trimmed.slice(oldPath.length);
			}
			return p;
		};
		s.includedFiles = s.includedFiles.map(fix);
		s.excludedFiles = s.excludedFiles.map(fix);
		s.includedFolders = s.includedFolders.map(fix);
		s.excludedFolders = s.excludedFolders.map(fix);
		for (const rule of s.folderRules) rule.path = fix(rule.path);
		if (changed) {
			this.tracker.refreshRules();
			void this.saveSettings();
		}
	}

	private findPalette(name: unknown): Palette | undefined {
		return findPalette(this.settings.palettes, name);
	}

	defaultPalette(): Palette {
		return (
			this.findPalette(this.settings.defaultPalette) ??
			this.settings.palettes[0] ??
			BUILT_IN_PALETTES[0]
		);
	}

	paletteFor(filePath: string): Palette {
		const key = this.settings.paletteProperty.trim();
		if (key) {
			const raw = this.frontmatterValue(filePath, key);
			const palette = this.findPalette(raw);
			if (palette) return palette;
		}
		return this.paletteForFolder(parentPath(filePath));
	}

	paletteForFolder(dir: string): Palette {
		while (dir) {
			const palette = this.findPalette(this.tracker.rules.folder(dir)?.palette);
			if (palette) return palette;
			dir = parentPath(dir);
		}
		return this.defaultPalette();
	}

	updateStatusBar() {
		const el = this.statusBarEl;
		if (!el) return;
		const file = this.app.workspace.getActiveFile();
		const p = file && this.tracker.index.notes.get(file.path);
		if (!this.settings.showStatusBar || !p) return el.hide();
		const info = details(p);
		el.setText(p.manualPercent !== undefined || !p.target ? info.title : info.title + " · " + percentLabel(p));
		el.setAttr("aria-label", info.reason + " · " + info.source);
		el.show();
	}

	async activateView(filter?: NextFilter) {
		const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_PROGRESS)[0] ??
			this.app.workspace.getRightLeaf(false);
		if (!leaf) return;
		if (leaf.getViewState().type !== VIEW_TYPE_PROGRESS) {
			await leaf.setViewState({ type: VIEW_TYPE_PROGRESS, active: true });
		}
		await Promise.resolve(this.app.workspace.revealLeaf(leaf));
		if (filter && leaf.view instanceof ProgressView) leaf.view.setFilter(filter);
	}

	private attachToExplorers() {
		const live = new Set<HTMLElement>();
		for (const leaf of this.app.workspace.getLeavesOfType("file-explorer")) {
			const el = leaf.view.containerEl;
			if (!el) continue;
			live.add(el);
			const current = this.explorers.get(el);
			if (current) current.refresh();
			else this.explorers.set(el, new Explorer(this, el, leaf.view));
		}
		for (const [el, explorer] of this.explorers) {
			if (!live.has(el)) {
				explorer.destroy();
				this.explorers.delete(el);
			}
		}
		this.applyBarThickness();
	}
}
