import type FilesProgressPlugin from "./main";
import { details } from "./metrics";
import { clearAppearance, paintBar, Preview, setAppearance, setDetails } from "./presentation";
import type { Milestone } from "./presentation";
import { parentPath } from "./types";

interface ExplorerView {
	fileItems?: Record<string, { selfEl?: HTMLElement; titleEl?: HTMLElement }>;
	containerEl?: HTMLElement;
}

const ROW = ".nav-file-title[data-path], .nav-folder-title[data-path]";

/** Bound to a single explorer leaf. Only paint visible rows; notice siblings mounted by virtualization. */
export class Explorer {
	private observer: MutationObserver;
	private preview: Preview;
	private frame?: number;
	private dirty = new Map<string, Milestone | undefined>();
	private all = false;
	private hosts = new Set<HTMLElement>();
	private doc: Document;

	constructor(private plugin: FilesProgressPlugin, readonly el: HTMLElement, private view: ExplorerView) {
		this.doc = el.doc;
		setAppearance(el.doc, plugin.settings);
		this.preview = new Preview(el, () => plugin.settings.showDetails);
		this.observer = new MutationObserver((mutations) => {
			for (const mutation of mutations) {
				if (mutation.type === "attributes") {
					if (mutation.target.instanceOf(HTMLElement) && mutation.target.matches(ROW)) {
						const row = mutation.target;
						if (mutation.attributeName === "class") {
							// Native keyboard navigation uses a focus class instead of DOM focus.
							const hasFocus = row.hasClass("has-focus");
							if (hasFocus !== (mutation.oldValue ?? "").split(" ").includes("has-focus")) {
								this.preview.keyboardFocus(row, hasFocus);
							}
						} else this.paint(row);
					}
					continue;
				}
				for (const node of Array.from(mutation.addedNodes)) {
					if (!node.instanceOf(HTMLElement) || node.closest(".ofp-bar")) continue;
					if (node.matches(ROW)) this.paint(node);
					for (const row of Array.from(node.querySelectorAll<HTMLElement>(ROW))) this.paint(row);
				}
				for (const node of Array.from(mutation.removedNodes)) {
					if (!node.instanceOf(HTMLElement) || node.isConnected) continue;
					if (this.hosts.has(node)) this.clear(node);
					for (const row of Array.from(node.querySelectorAll<HTMLElement>(".ofp-host"))) this.clear(row);
				}
			}
			this.preview.refresh();
		});
		this.observer.observe(el, { childList: true, subtree: true, attributes: true,
			attributeOldValue: true, attributeFilter: ["data-path", "class"] });
		this.refresh();
	}

	refresh(path?: string, milestone?: Milestone) {
		if (this.doc !== this.el.doc) {
			this.doc = this.el.doc;
			setAppearance(this.doc, this.plugin.settings);
			this.preview.hide();
		}
		if (!path) this.all = true;
		else {
			this.dirty.set(path, milestone ?? this.dirty.get(path));
			if (this.plugin.settings.showFolderBars) {
				for (let dir = parentPath(path); dir; dir = parentPath(dir)) this.dirty.set(dir, undefined);
			}
		}
		if (this.frame !== undefined) return;
		this.frame = this.el.win.requestAnimationFrame(() => {
			this.frame = undefined;
			if (this.all || !this.view.fileItems) {
				for (const row of Array.from(this.el.querySelectorAll<HTMLElement>(ROW))) this.paint(row);
			} else {
				for (const path of this.dirty.keys()) {
					const item = this.view.fileItems[path];
					const row = item?.selfEl ?? item?.titleEl;
					if (row?.isConnected && row.dataset.path === path) this.paint(row);
				}
			}
			this.all = false;
			this.dirty.clear();
			this.preview.refresh();
		});
	}

	private paint(row: HTMLElement) {
		const path = row.dataset.path;
		if (!path) return;
		const { settings, tracker } = this.plugin;
		const note = tracker.index.notes.get(path);
		const folder = !note && settings.showFolderBars && tracker.index.folders.has(path) &&
			this.plugin.isIncluded(path) ? tracker.index.folders.get(path) : undefined;
		if (!note && !folder) return this.clear(row);
		this.hosts.add(row);
		row.addClass("ofp-host");
		const track = row.querySelector<HTMLElement>(":scope > .ofp-bar") ??
			row.createDiv({ cls: "ofp-bar", attr: { "aria-hidden": "true" } });
		track.style.insetInlineStart = row.style.paddingInlineStart;
		const info = note ? details(note) : folder!.details();
		setDetails(row, info);
		track.setAttr("data-ofp-kind", note?.mode ?? "folder");
		if (note) paintBar(track, note, this.plugin.paletteFor(path), settings, this.dirty.get(path));
		else paintBar(track, folder!, this.plugin.paletteForFolder(path), settings);
	}

	private clear(row: HTMLElement) {
		if (!this.hosts.delete(row) && !row.hasClass("ofp-host")) return;
		row.querySelector(":scope > .ofp-bar")?.remove();
		row.removeClass("ofp-host", "ofp-inspecting");
		setDetails(row);
	}

	destroy() {
		this.observer.disconnect();
		if (this.frame !== undefined) this.el.win.cancelAnimationFrame(this.frame);
		this.preview.destroy();
		for (const row of this.hosts) this.clear(row);
		clearAppearance(this.doc);
	}
}
