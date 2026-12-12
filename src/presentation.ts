import { isDarkTheme, paletteColor, resolveColors } from "./types";
import type { FilesProgressSettings, Palette } from "./types";
import { budget, noTasks } from "./metrics";
import type { Details, Progress } from "./metrics";
import type { Summary } from "./progress-index";

export type Milestone = "goal" | "limit";

export function setAppearance(doc: Document, s: FilesProgressSettings) {
	doc.body.style.setProperty("--ofp-thickness", s.barThickness + "px");
	doc.body.style.setProperty("--ofp-lift", String(Math.max(3, s.barThickness + 1) / s.barThickness));
	doc.body.toggleClass("ofp-no-motion", !s.animations);
}

export function clearAppearance(doc: Document) {
	doc.body.style.removeProperty("--ofp-thickness");
	doc.body.style.removeProperty("--ofp-lift");
	doc.body.removeClass("ofp-no-motion");
}

/** A shared track for the file explorer, progress pane, and detail dialogs. */
export function paintBar(
	track: HTMLElement, value: Progress | Summary, palette: Palette,
	settings: FilesProgressSettings, milestone?: Milestone
) {
	const note = "metrics" in value ? value : undefined;
	const folder = "metrics" in value ? undefined : value;
	const colors = resolveColors(palette, isDarkTheme(track.doc));
	const ratio = Math.max(0, value.ratio);
	const over = note ? budget(note) && ratio > 1 : !!folder?.over;
	const empty = note ? noTasks(note) : !!folder && !folder.goals && !folder.budgets;
	const width = ratio ? Math.max(2, Math.min(100, ratio * 100)) : 0;
	const color = over && settings.highlightOverflow ? colors.overflow :
		paletteColor(colors, ratio, settings.highlightOverflow && !!note);
	const fill = track.querySelector<HTMLElement>(".ofp-fill") ?? track.createDiv({ cls: "ofp-fill" });
	track.toggleClass("ofp-folder-bar", !!folder);
	track.toggleClass("ofp-limit", over);
	track.toggleClass("ofp-no-tasks", empty);
	track.toggleClass("ofp-is-manual", note?.manualPercent !== undefined);
	track.style.backgroundColor = colors.track;
	fill.style.width = width.toFixed(2) + "%";
	fill.style.backgroundColor = color;
	let distribution = track.querySelector<HTMLElement>(".ofp-distribution");
	if (folder) {
		distribution ??= track.createDiv({ cls: "ofp-distribution" });
		const parts: [number, string][] = [
			[folder.done, colors.end], [folder.started, colors.mid], [folder.empty, colors.start],
			[folder.within, colors.end], [folder.over, colors.overflow], [folder.unmeasured, "var(--text-faint)"],
		];
		for (const [i, [count, shade]] of parts.entries()) {
			const segment = distribution.children.item(i) as HTMLElement | null ?? distribution.createSpan();
			segment.style.flex = count + " 1 0px";
			segment.style.backgroundColor = shade;
		}
	} else {
		distribution?.remove();
	}
	if (!milestone || !settings.animations || !track.isConnected ||
		track.win.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
	const spark = track.createSpan({ cls: "ofp-spark" });
	const animation = spark.animate([
		{ opacity: 0, transform: "scaleX(0.12)" },
		{ opacity: 1, transform: "scaleX(1)", offset: 0.36 },
		{ opacity: 0, transform: "scaleX(0.35)" },
	], { duration: milestone === "limit" ? 350 : 540, easing: "ease-out" });
	animation.onfinish = animation.oncancel = () => spark.remove();
}

export function writeDetails(el: HTMLElement, info: Details) {
	el.empty();
	el.createDiv({ cls: "ofp-detail-title", text: info.title });
	el.createDiv({ cls: "ofp-detail-reason", text: info.reason });
	el.createDiv({ cls: "ofp-detail-source", text: info.source });
}

const detailsByElement = new WeakMap<HTMLElement, Details>();

export function setDetails(el: HTMLElement, info?: Details) {
	el.toggleClass("ofp-inspect", !!info);
	if (info) detailsByElement.set(el, info);
	else detailsByElement.delete(el);
}

/** One non-intercepting overlay per view. Never add a focus stop to a native explorer row. */
export class Preview {
	private anchor?: HTMLElement;
	private card?: HTMLElement;
	private timer?: number;
	private controller = new AbortController();

	constructor(private root: HTMLElement, private enabled: () => boolean) {
		const options = { signal: this.controller.signal };
		const rowFor = (node: EventTarget | null) =>
			(node as Element | null)?.closest?.<HTMLElement>(".ofp-inspect") ?? null;
		root.addEventListener("pointerover", (event) => {
			if (event.pointerType === "touch") return;
			const el = rowFor(event.target);
			if (el && el !== rowFor(event.relatedTarget)) this.show(el, 260);
		}, options);
		root.addEventListener("pointerout", (event) => {
			if (event.pointerType === "touch") return;
			if (rowFor(event.target) !== rowFor(event.relatedTarget)) this.hide();
		}, options);
		root.addEventListener("focusin", (event) => {
			const el = rowFor(event.target);
			if (el && el.matches(":focus-visible")) this.show(el);
		}, options);
		root.addEventListener("focusout", () => this.hide(), options);
		root.addEventListener("contextmenu", () => this.hide(), options);
		root.addEventListener("scroll", () => {
			if (this.anchor === this.root.doc.activeElement || this.anchor?.hasClass("has-focus")) this.refresh();
			else this.hide();
		}, { ...options, capture: true });
		root.addEventListener("keydown", (event) => {
			if (event.key === "Escape") this.hide();
		}, options);
	}

	keyboardFocus(el: HTMLElement, focused: boolean) {
		if (focused) this.show(el);
		else if (this.anchor === el) this.hide();
	}

	show(el: HTMLElement, delay = 0) {
		this.hide();
		if (!this.enabled() || !detailsByElement.has(el)) return;
		this.anchor = el;
		const reveal = () => {
			this.timer = undefined;
			if (!el.isConnected || !this.enabled()) return this.hide();
			el.addClass("ofp-inspecting");
			this.card = el.doc.body.createDiv({ cls: "ofp-preview", attr: { "aria-hidden": "true" } });
			this.refresh();
		};
		if (delay) this.timer = el.win.setTimeout(reveal, delay);
		else reveal();
	}

	refresh() {
		const el = this.anchor;
		const card = this.card;
		if (!el || !card) return;
		const details = detailsByElement.get(el);
		if (!el.isConnected || !this.enabled() || !details || el.doc !== card.doc) return this.hide();
		const rect = el.getBoundingClientRect();
		const bounds = this.root.getBoundingClientRect();
		if (rect.bottom < bounds.top || rect.top > bounds.bottom) return this.hide();
		writeDetails(card, details);
		const left = Math.max(8, Math.min(rect.left, el.win.innerWidth - card.offsetWidth - 8));
		const y = rect.bottom + 7 + card.offsetHeight > el.win.innerHeight - 8 ?
			rect.top - card.offsetHeight - 7 : rect.bottom + 7;
		card.setCssProps({ left: left + "px", top: Math.max(8, y) + "px" });
	}

	hide() {
		if (this.timer !== undefined) this.anchor?.win.clearTimeout(this.timer);
		this.timer = undefined;
		this.anchor?.removeClass("ofp-inspecting");
		this.anchor = undefined;
		this.card?.remove();
		this.card = undefined;
	}

	destroy() {
		this.hide();
		this.controller.abort();
	}
}
