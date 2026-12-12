import { ItemView, Menu, TFile, TFolder, WorkspaceLeaf, setIcon } from "obsidian";
import type FilesProgressPlugin from "./main";
import { PathSelection } from "./selection";
import { parentPath } from "./types";
import type { ViewSort } from "./types";
import { details, matchesNext, percentLabel } from "./metrics";
import type { Progress, NextFilter } from "./metrics";
import { Summary } from "./progress-index";
import { paintBar, Preview, setDetails } from "./presentation";
import type { Milestone } from "./presentation";
import { DetailModal } from "./modals";

export const VIEW_TYPE_PROGRESS = "files-progress-view";

const SORT_OPTIONS: Record<ViewSort, string> = {
	"completion-desc": "Completion (high → low)",
	"completion-asc": "Completion (low → high)",
	name: "Name (A → Z)",
	path: "Folder path",
	"chars-desc": "Characters (high → low)",
	"mtime-desc": "Recently modified",
};

interface Row {
	file: TFile;
	progress: Progress;
}

interface Group {
	key: string;
	summary: Summary;
	rows: Row[];
}

interface RowNode {
	el: HTMLElement;
	track: HTMLElement;
	progress?: Progress;
	grouped?: boolean;
	summary?: Summary;
}

const NEXT_LABELS: Record<NextFilter, string> = {
	all: "All",
	closest: "Closest to goal",
	over: "Over budget",
	missing: "Missing a requirement",
};

interface PathFilter {
	test: (path: string) => boolean;
	error?: string;
}

interface FilterFlags {
	matchCase: boolean;
	wholeWord: boolean;
	useRegex: boolean;
}

function escapeRegex(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegexSource(glob: string): string {
	const parts = glob.split(/(\*\*|\*|\?)/).map((part) => {
		if (part === "**") return ".*";
		if (part === "*") return "[^/]*";
		if (part === "?") return "[^/]";
		return escapeRegex(part);
	});
	return `^${parts.join("")}$`;
}

/**
 * VS Code-style filter: comma-separated terms, `*`/`?`/`**` globs matched
 * against the full path or the file name, `!` prefix excludes, plain terms
 * are substring matches. Regex mode treats the whole query as one pattern.
 */
export function buildPathFilter(query: string, flags: FilterFlags): PathFilter {
	const q = query.trim();
	if (!q) return { test: () => true };
	const reFlags = flags.matchCase ? "" : "i";

	if (flags.useRegex) {
		try {
			const source = flags.wholeWord ? `\\b(?:${q})\\b` : q;
			const re = new RegExp(source, reFlags);
			return { test: (path) => re.test(path) };
		} catch {
			return { test: () => false, error: "Invalid regular expression" };
		}
	}

	const includes: RegExp[] = [];
	const excludes: RegExp[] = [];
	for (const rawTerm of q.split(",")) {
		const term = rawTerm.trim();
		if (!term) continue;
		const negated = term.startsWith("!");
		const body = negated ? term.slice(1).trim() : term;
		if (!body) continue;
		let source = /[*?]/.test(body) ? globToRegexSource(body) : escapeRegex(body);
		if (flags.wholeWord && !source.startsWith("^")) source = `\\b(?:${source})\\b`;
		(negated ? excludes : includes).push(new RegExp(source, reFlags));
	}

	return {
		test: (path) => {
			const base = path.slice(path.lastIndexOf("/") + 1);
			const hit = (re: RegExp) => re.test(path) || re.test(base);
			if (excludes.some(hit)) return false;
			if (includes.length && !includes.some(hit)) return false;
			return true;
		},
	};
}

export class ProgressView extends ItemView {
	private plugin: FilesProgressPlugin;
	private query = "";
	private matchCase = false;
	private wholeWord = false;
	private useRegex = false;
	private collapsedGroups = new Set<string>();
	private renderTimer: number | null = null;
	private selection = new PathSelection();
	private visiblePaths: string[] = [];
	private statsEl!: HTMLElement;
	private listEl!: HTMLElement;
	private sortEl!: HTMLSelectElement;
	private filter: NextFilter = "all";
	private filters = new Map<NextFilter, HTMLButtonElement>();
	private nodes = new Map<string, RowNode>();
	private navPaths: string[] = [];
	private cursor = "";
	private preview!: Preview;
	private milestones = new Map<string, Milestone>();
	private repaint = false;

	constructor(leaf: WorkspaceLeaf, plugin: FilesProgressPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType() {
		return VIEW_TYPE_PROGRESS;
	}

	getDisplayText() {
		return "Files progress";
	}

	getIcon() {
		return "gauge";
	}

	async onOpen() {
		const el = this.contentEl;
		this.register(el.onWindowMigrated(() => this.plugin.applyBarThickness()));
		el.empty();
		el.addClass("ofp-view");

		// Toolbar is built once so background re-renders never steal input focus.
		const toolbar = el.createDiv({ cls: "ofp-toolbar" });

		const select = this.sortEl = toolbar.createEl("select", { cls: "dropdown", attr: { "aria-label": "Sort notes" } });
		for (const [value, label] of Object.entries(SORT_OPTIONS)) {
			const option = select.createEl("option", { text: label });
			option.value = value;
		}
		select.value = this.plugin.settings.viewSort;
		select.onchange = async () => {
			this.plugin.settings.viewSort = select.value as ViewSort;
			await this.plugin.saveSettings();
			this.renderList();
		};

		const groupBtn = toolbar.createEl("button", {
			cls: "clickable-icon ofp-toolbar-btn",
			attr: { "aria-label": "Group by folder" },
		});
		setIcon(groupBtn, "folder-tree");
		groupBtn.toggleClass("is-active", this.plugin.settings.viewGroupByFolder);
		groupBtn.onclick = async () => {
			this.plugin.settings.viewGroupByFolder = !this.plugin.settings.viewGroupByFolder;
			groupBtn.toggleClass("is-active", this.plugin.settings.viewGroupByFolder);
			await this.plugin.saveSettings();
			this.renderList();
		};

		const refreshBtn = toolbar.createEl("button", {
			cls: "clickable-icon ofp-toolbar-btn",
			attr: { "aria-label": "Recalculate all" },
		});
		setIcon(refreshBtn, "rotate-cw");
		refreshBtn.onclick = () => void this.plugin.scanVault(true);

		const searchWrap = el.createDiv({ cls: "ofp-search-wrap" });
		const search = searchWrap.createEl("input", {
			cls: "ofp-search",
			attr: {
				type: "search",
				placeholder: "Filter (e.g. Daily*, !archive)",
				"aria-label":
					"Filter paths with comma-separated terms, globs (*, ?, or **), and !term exclusions.",
			},
		});
		search.value = this.query;
		search.oninput = () => {
			this.query = search.value;
			this.renderList();
		};

		const toggles = searchWrap.createDiv({ cls: "ofp-search-toggles" });
		const makeToggle = (
			icon: string,
			label: string,
			get: () => boolean,
			set: (value: boolean) => void
		) => {
			const btn = toggles.createEl("button", {
				cls: "clickable-icon ofp-toggle",
				attr: { "aria-label": label },
			});
			setIcon(btn, icon);
			btn.toggleClass("is-active", get());
			btn.onclick = () => {
				set(!get());
				btn.toggleClass("is-active", get());
				this.renderList();
			};
		};
		makeToggle("case-sensitive", "Match case", () => this.matchCase, (v) => (this.matchCase = v));
		makeToggle("whole-word", "Match whole word", () => this.wholeWord, (v) => (this.wholeWord = v));
		makeToggle("regex", "Use regular expression", () => this.useRegex, (v) => (this.useRegex = v));

		const next = el.createDiv({ cls: "ofp-next", attr: { role: "group", "aria-label": "Next notes" } });
		for (const key of Object.keys(NEXT_LABELS) as NextFilter[]) {
			const btn = next.createEl("button", { cls: "ofp-chip", text: NEXT_LABELS[key] });
			btn.onclick = () => this.setFilter(this.filter === key ? "all" : key);
			this.filters.set(key, btn);
		}
		this.statsEl = el.createDiv({ cls: "ofp-stats", attr: { role: "status" } });
		this.listEl = el.createDiv({ cls: "ofp-list", attr: {
			role: "tree", "aria-label": "Tracked notes", "aria-multiselectable": "true",
		} });
		this.preview = new Preview(this.listEl, () => this.plugin.settings.showDetails);
		this.listEl.onclick = (e) => this.onClick(e);
		this.listEl.oncontextmenu = (e) => this.onMenu(e);
		this.listEl.onkeydown = (e) => this.onKey(e);
		this.registerDomEvent(this.listEl, "focusin", (e) => {
			const path = this.eventPath(e);
			if (path) this.setCursor(path);
		});
		this.renderList();
	}

	async onClose() {
		if (this.renderTimer !== null) this.contentEl.win.clearTimeout(this.renderTimer);
		this.renderTimer = null;
		this.preview?.destroy();
		this.nodes.clear();
		this.filters.clear();
		this.milestones.clear();
	}

	setFilter(filter: NextFilter) {
		this.filter = filter;
		this.renderList();
	}

	requestRender(path?: string, milestone?: Milestone) {
		if (!this.listEl) return;
		if (!path) this.repaint = true;
		if (path && milestone) this.milestones.set(path, milestone);
		if (this.renderTimer !== null) return;
		this.renderTimer = this.contentEl.win.setTimeout(() => {
			this.renderTimer = null;
			this.renderList();
		}, 120);
	}

	private collectRows(filter: PathFilter) {
		const rows: Row[] = [];
		const summary = new Summary();
		for (const [path, progress] of this.plugin.tracker.index.notes) {
			if (!filter.test(path) || !matchesNext(progress, this.filter)) continue;
			const file = this.plugin.app.vault.getAbstractFileByPath(path);
			if (!(file instanceof TFile)) continue;
			rows.push({ file, progress });
			summary.add(progress);
		}
		return { rows, summary };
	}

	private sortRows(rows: Row[]) {
		const comparators: Record<ViewSort, (a: Row, b: Row) => number> = {
			"completion-desc": (a, b) => b.progress.ratio - a.progress.ratio,
			"completion-asc": (a, b) => a.progress.ratio - b.progress.ratio,
			name: (a, b) => a.file.basename.localeCompare(b.file.basename),
			path: (a, b) => a.file.path.localeCompare(b.file.path),
			"chars-desc": (a, b) => b.progress.metrics.chars - a.progress.metrics.chars,
			"mtime-desc": (a, b) => b.file.stat.mtime - a.file.stat.mtime,
		};
		const sort = this.filter === "closest" ? "completion-desc" : this.plugin.settings.viewSort;
		rows.sort(comparators[sort]);
	}

	private buildList(rows: Row[]): (Row | Group)[] {
		this.sortRows(rows);
		if (!this.plugin.settings.viewGroupByFolder) return rows;
		const groups = new Map<string, Group>();
		for (const row of rows) {
			const key = parentPath(row.file.path) || "/";
			const group = groups.get(key) ?? { key, rows: [], summary: new Summary() };
			group.rows.push(row);
			group.summary.add(row.progress);
			groups.set(key, group);
		}
		const items: (Row | Group)[] = [];
		const keys = Array.from(groups.keys());
		if (this.filter !== "closest") keys.sort((a, b) => a.localeCompare(b));
		for (const key of keys) {
			const group = groups.get(key)!;
			items.push(group);
			if (!this.collapsedGroups.has(key)) items.push(...group.rows);
		}
		return items;
	}

	private renderList() {
		if (!this.listEl) return;
		const filter = buildPathFilter(this.query, {
			matchCase: this.matchCase, wholeWord: this.wholeWord, useRegex: this.useRegex,
		});
		const { rows, summary } = this.collectRows(filter);
		for (const [key, btn] of this.filters) btn.setAttr("aria-pressed", String(this.filter === key));
		this.sortEl.disabled = this.filter === "closest";
		this.sortEl.value = this.sortEl.disabled ? "completion-desc" : this.plugin.settings.viewSort;
		const stats = summary.details();
		const count = summary.goals ? " · " + summary.done + " at goal" : "";
		const over = summary.budgets ? " · " + summary.over + " over budget" : "";
		const message = filter.error ?? (rows.length ? stats.title + count + over :
			this.plugin.tracker.scanning ? "Measuring notes…" :
			this.query.trim() || this.filter !== "all" ? "No notes match this filter." : "No notes in scope yet.");
		if (this.statsEl.textContent !== message) this.statsEl.setText(message);
		const items = this.buildList(rows);
		const focused = this.listEl.doc.activeElement;
		const active = this.listEl.contains(focused);
		// Background windows can change activeElement without dispatching focusin.
		const focusedPath = active ? focused?.closest<HTMLElement>("[data-ofp-path]")?.dataset.ofpPath : undefined;
		if (focusedPath && focusedPath !== this.cursor) this.setCursor(focusedPath);
		const oldPosition = this.navPaths.indexOf(this.cursor);
		this.navPaths = items.map((item) => "file" in item ? item.file.path : item.key);
		this.visiblePaths = this.navPaths.filter((path) => path !== "/");
		this.selection.prune(this.visiblePaths);
		const live = new Set(this.navPaths);
		for (const [path, node] of this.nodes) {
			if (!live.has(path)) {
				node.el.remove();
				this.nodes.delete(path);
			}
		}
		if (!live.has(this.cursor)) {
			this.setCursor(this.navPaths[Math.max(0, Math.min(oldPosition, items.length - 1))] ?? "");
		}
		// Reconcile by path. Preserve the actual focused element and previous fill width.
		let sibling = this.listEl.firstElementChild;
		for (const item of items) {
			const path = "file" in item ? item.file.path : item.key;
			const node = this.nodes.get(path) ?? this.createNode(path, "key" in item);
			if ("file" in item) this.paintNote(node, item);
			else this.paintGroup(node, item);
			if (node.el !== sibling && (sibling || node.el.nextElementSibling)) {
				// Atomic moves preserve focus and active CSS transitions in newer webviews.
				const list: HTMLElement & { moveBefore?: (node: Element, before: Element | null) => void } = this.listEl;
				if (list.moveBefore) list.moveBefore(node.el, sibling);
				else list.insertBefore(node.el, sibling);
			}
			sibling = node.el.nextElementSibling;
		}
		this.repaint = false;
		this.milestones.clear();
		if (active && !this.listEl.contains(this.listEl.doc.activeElement)) {
			(this.nodes.get(this.cursor)?.el ?? this.contentEl.querySelector<HTMLElement>(".ofp-search"))?.focus({ preventScroll: true });
		}
		this.preview.refresh();
	}

	private createNode(path: string, group: boolean): RowNode {
		const el = this.listEl.createDiv();
		el.addClass(group ? "ofp-group-header" : "ofp-row");
		el.setAttr("role", "treeitem");
		el.dataset.ofpPath = path;
		el.tabIndex = this.cursor === path ? 0 : -1;
		el.setAttr("aria-selected", String(this.selection.has(path)));
		el.toggleClass("is-selected", this.selection.has(path));
		const top = el.createDiv({ cls: "ofp-row-top" });
		if (group) setIcon(top.createSpan({ cls: "ofp-group-chevron" }), "chevron-down");
		top.createSpan({ cls: "ofp-row-name" });
		top.createSpan({ cls: "ofp-row-pct" });
		if (path !== "/") {
			const menu = top.createEl("button", { cls: "clickable-icon ofp-row-menu", attr: {
				"aria-label": "More options for " + path.split("/").pop(), tabindex: "-1",
			} });
			setIcon(menu, "more-horizontal");
		}
		if (!group) {
			el.createDiv({ cls: "ofp-row-reason" });
			el.createDiv({ cls: "ofp-row-path" });
		}
		const track = el.createDiv({ cls: "ofp-row-track", attr: { "aria-hidden": "true" } });
		const node = { el, track };
		this.nodes.set(path, node);
		return node;
	}

	private paintGroup(node: RowNode, { key, summary }: Group) {
		const { el, track } = node;
		node.summary = summary;
		const collapsed = this.collapsedGroups.has(key);
		el.toggleClass("is-collapsed", collapsed);
		el.setAttr("aria-expanded", String(!collapsed));
		el.setAttr("aria-level", "1");
		const name = key === "/" ? "Vault root" : key;
		const info = summary.details();
		el.querySelector(".ofp-row-name")!.setText(name);
		el.querySelector(".ofp-row-pct")!.setText(summary.size + " · " + summary.label());
		el.setAttr("aria-description", info.reason);
		setDetails(el, info);
		paintBar(track, summary, this.plugin.paletteForFolder(key), this.plugin.settings);
	}

	private paintNote(node: RowNode, { file, progress }: Row) {
		const grouped = this.plugin.settings.viewGroupByFolder;
		if (!this.repaint && node.progress === progress && node.grouped === grouped) return;
		const { el, track } = node;
		const info = details(progress);
		el.setAttr("aria-level", grouped ? "2" : "1");
		el.setAttr("aria-description", info.title + " · " + info.source);
		setDetails(el, info);
		el.querySelector(".ofp-row-name")!.setText(file.basename);
		el.querySelector(".ofp-row-pct")!.setText(percentLabel(progress));
		el.querySelector(".ofp-row-reason")!.setText(info.reason);
		el.querySelector(".ofp-row-path")!.setText(grouped ? "" : parentPath(file.path));
		paintBar(track, progress, this.plugin.paletteFor(file.path), this.plugin.settings, this.milestones.get(file.path));
		node.progress = progress;
		node.grouped = grouped;
	}

	private eventPath(event: Event) {
		return (event.target as Element | null)?.closest<HTMLElement>("[data-ofp-path]")?.dataset.ofpPath;
	}

	private setCursor(path: string, focus = false) {
		const old = this.nodes.get(this.cursor);
		if (old && this.cursor !== path) old.el.tabIndex = -1;
		this.cursor = path;
		const row = this.nodes.get(path)?.el;
		if (row) {
			row.tabIndex = 0;
			if (focus) {
				row.focus({ preventScroll: true });
				row.scrollIntoView({ block: "nearest" });
			}
		}
	}

	private toggleGroup(key: string) {
		if (this.collapsedGroups.has(key)) this.collapsedGroups.delete(key);
		else this.collapsedGroups.add(key);
		this.renderList();
	}

	private activate(path: string, newTab = false) {
		const file = this.plugin.app.vault.getAbstractFileByPath(path);
		if (file instanceof TFile) {
			this.selection.replace(path);
			this.updateSelectionStyles();
			void this.plugin.app.workspace.getLeaf(newTab ? "tab" : false).openFile(file);
		} else this.toggleGroup(path);
	}

	private onClick(event: MouseEvent) {
		const path = this.eventPath(event);
		if (!path) return;
		this.setCursor(path);
		const target = event.target as Element;
		if (target.closest(".ofp-row-menu")) {
			this.onMenu(event);
		} else if (path !== "/" && (event.shiftKey || event.ctrlKey || event.metaKey)) {
			if (event.shiftKey) this.selection.selectRange(path, this.visiblePaths);
			else this.selection.toggle(path);
			this.updateSelectionStyles();
		} else if (target.closest(".ofp-row-pct")) {
			this.preview.hide();
			const row = this.nodes.get(path);
			if (row) new DetailModal(this.plugin, path, row.summary).open();
		} else this.activate(path);
	}

	private onMenu(event: MouseEvent | KeyboardEvent) {
		const path = this.eventPath(event);
		if (!path || path === "/") return;
		const file = this.plugin.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile || file instanceof TFolder)) return;
		event.preventDefault();
		event.stopPropagation();
		this.preview.hide();
		this.selection.selectForContextMenu(path);
		this.updateSelectionStyles();
		if ("clientX" in event && event.type === "contextmenu" && event.clientX) {
			this.showFileMenu(file, event);
		} else {
			const row = this.nodes.get(path)!.el;
			const rect = row.getBoundingClientRect();
			this.showFileMenuAt(file, rect.right - 12, rect.bottom, row.doc);
		}
	}

	private onKey(event: KeyboardEvent) {
		const path = this.eventPath(event);
		if (!path || event.altKey) return;
		const index = this.navPaths.indexOf(path);
		const group = this.nodes.get(path)?.el.hasClass("ofp-group-header");
		let next = index;
		switch (event.key) {
			case "ArrowDown": next++; break;
			case "ArrowUp": next--; break;
			case "Home": next = 0; break;
			case "End": next = this.navPaths.length - 1; break;
			case "ArrowRight":
				if (group && this.collapsedGroups.has(path)) this.toggleGroup(path);
				else if (group) next++;
				break;
			case "ArrowLeft":
				if (group && !this.collapsedGroups.has(path)) this.toggleGroup(path);
				else if (!group && this.plugin.settings.viewGroupByFolder) {
					next = this.navPaths.indexOf(parentPath(path) || "/");
				}
				break;
			case "Enter": this.activate(path, event.ctrlKey || event.metaKey); break;
			case " ":
				if (path !== "/") {
					this.selection.toggle(path);
					this.updateSelectionStyles();
				}
				break;
			case "i":
				if (event.ctrlKey || event.metaKey) return;
				this.preview.hide();
				new DetailModal(this.plugin, path, this.nodes.get(path)?.summary).open();
				break;
			case "F10":
				if (!event.shiftKey) return;
				this.onMenu(event);
				break;
			case "ContextMenu": this.onMenu(event); break;
			default: return;
		}
		event.preventDefault();
		event.stopPropagation();
		const dest = this.navPaths[next];
		if (dest && dest !== path) {
			if (event.shiftKey && dest !== "/") {
				if (!this.selection.values().length && path !== "/") this.selection.replace(path);
				this.selection.selectRange(dest, this.visiblePaths);
				this.updateSelectionStyles();
			}
			this.setCursor(dest, true);
		}
	}

	private updateSelectionStyles() {
		for (const [path, node] of this.nodes) {
			const selected = this.selection.has(path);
			node.el.toggleClass("is-selected", selected);
			node.el.setAttr("aria-selected", String(selected));
		}
	}

	private selectedFiles(anchor: TFile | TFolder): (TFile | TFolder)[] {
		if (!this.selection.has(anchor.path)) this.selection.replace(anchor.path);
		const ordered = this.visiblePaths.filter((path) => this.selection.has(path));
		const files = ordered
			.map((path) => this.plugin.app.vault.getAbstractFileByPath(path))
			.filter((file): file is TFile | TFolder => file instanceof TFile || file instanceof TFolder);
		return files.length ? files : [anchor];
	}

	private createFileMenu(files: (TFile | TFolder)[]): Menu {
		const menu = new Menu();
		const file = files.length === 1 ? files[0] : undefined;
		if (file instanceof TFile) {
			menu.addItem((item) =>
				item
					.setTitle("Open")
					.setIcon("file")
					.onClick(() => void this.plugin.app.workspace.getLeaf(false).openFile(file))
			);
			menu.addItem((item) =>
				item
					.setTitle("Open in new tab")
					.setIcon("files")
					.onClick(() => void this.plugin.app.workspace.getLeaf("tab").openFile(file))
			);
			menu.addSeparator();
		}
		if (files.length === 1) {
			this.plugin.app.workspace.trigger("file-menu", menu, files[0], VIEW_TYPE_PROGRESS, this.leaf);
		} else {
			this.plugin.app.workspace.trigger("files-menu", menu, files, VIEW_TYPE_PROGRESS, this.leaf);
		}
		return menu;
	}

	private showFileMenu(file: TFile | TFolder, event: MouseEvent) {
		this.createFileMenu(this.selectedFiles(file)).showAtMouseEvent(event);
	}

	private showFileMenuAt(file: TFile | TFolder, x: number, y: number, doc: Document) {
		this.createFileMenu(this.selectedFiles(file)).showAtPosition({ x, y }, doc);
	}
}
