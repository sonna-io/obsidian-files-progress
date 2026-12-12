import { Modal, Notice, Setting } from "obsidian";
import type FilesProgressPlugin from "./main";
import type { BulkProgressPatch, ProgressSelectionItem } from "./progress-actions";
import { MODE_LABELS, parseManualProgress, sectionList } from "./types";
import type { ProgressMode } from "./types";
import { budget, details } from "./metrics";
import type { Summary } from "./progress-index";
import { paintBar, writeDetails } from "./presentation";

export class DetailModal extends Modal {
	constructor(private plugin: FilesProgressPlugin, private path: string, private group?: Summary) {
		super(plugin.app);
	}

	onOpen() {
		const index = this.plugin.tracker.index;
		const note = index.notes.get(this.path);
		const folder = this.group ?? index.folders.get(this.path);
		this.setTitle(this.path === "/" ? "Vault root" : this.path.split("/").pop() ?? this.path);
		if (!note && !folder) {
			this.contentEl.createDiv({ text: "No progress data available." });
			return;
		}
		const track = this.contentEl.createDiv({ cls: "ofp-row-track ofp-modal-track" });
		if (note) paintBar(track, note, this.plugin.paletteFor(this.path), this.plugin.settings);
		else paintBar(track, folder!, this.plugin.paletteForFolder(this.path), this.plugin.settings);
		writeDetails(this.contentEl.createDiv({ cls: "ofp-detail" }), note ? details(note) : folder!.details());
		if (note) this.contentEl.createDiv({ cls: "ofp-detail-source", text: MODE_LABELS[note.mode] +
			(budget(note) && note.ratio > 1 ? " · over budget" : "") });
	}

	onClose() {
		this.contentEl.empty();
	}
}

type BulkModalFocus = "manual" | "target" | "palette";
type BulkValueMode = "unchanged" | "set" | "clear";

export class BulkProgressModal extends Modal {
	private scopeMode: BulkProgressPatch["scope"] = "unchanged";
	private preset: BulkProgressPatch["preset"] = { mode: "unchanged" };
	private sectionsMode: BulkValueMode = "unchanged";
	private sectionsText = "";
	private manualMode: BulkValueMode;
	private targetMode: BulkValueMode;
	private paletteMode: BulkValueMode;
	private manualText = "";
	private targetText = "";
	private paletteValue: string;

	constructor(
		private plugin: FilesProgressPlugin,
		private items: ProgressSelectionItem[],
		private focus?: BulkModalFocus
	) {
		super(plugin.app);
		this.manualMode = focus === "manual" ? "set" : "unchanged";
		this.targetMode = focus === "target" ? "set" : "unchanged";
		this.paletteMode = focus === "palette" ? "set" : "unchanged";
		this.paletteValue = plugin.defaultPalette().id;
	}

	onOpen() {
		const files = this.items.filter((item) => item.kind === "file").length;
		const folders = this.items.length - files;
		const summary = [
			files ? `${files} note${files === 1 ? "" : "s"}` : "",
			folders ? `${folders} folder${folders === 1 ? "" : "s"}` : "",
		]
			.filter(Boolean)
			.join(" and ");
		this.setTitle(this.focus ? this.focusTitle() : `Progress settings — ${summary}`);

		if (this.items.length === 1) {
			const item = this.items[0];
			const current = this.plugin.tracker.rules.profile(item.path, item.kind === "folder");
			const values: string[] = [MODE_LABELS[current.mode]];
			if (current.target) values.push(current.target.toLocaleString() + (current.mode === "draft" ? " words" : " characters"));
			if (current.mode === "readiness") values.push(current.sections.join(", "));
			if (current.manualPercent !== undefined) values.push(current.manualPercent + "% manual");
			this.contentEl.createDiv({ cls: "ofp-current", text: "Current: " + values.join(" · ") });
		}

		if (!this.focus) {
			this.renderScope();
			this.renderPreset();
			if (folders) this.renderSections();
		}
		if (files && (!this.focus || this.focus === "manual")) this.renderManual(files);
		if (!this.focus || this.focus === "target") this.renderTarget();
		if (!this.focus || this.focus === "palette") this.renderPalette();

		new Setting(this.contentEl).addButton((button) =>
			button
				.setButtonText("Apply")
				.setCta()
				.onClick(() => void this.apply())
		);
	}

	private focusTitle(): string {
		if (this.focus === "manual") return "Set manual progress";
		if (this.focus === "target") return "Set progress target";
		return "Set color palette";
	}

	private addModeOptions(dropdown: { addOption(value: string, display: string): unknown }) {
		dropdown.addOption("unchanged", "No change");
		dropdown.addOption("set", "Set");
		dropdown.addOption("clear", "Clear / inherit");
	}

	private renderScope() {
		new Setting(this.contentEl)
			.setName("Progress visibility")
			.setDesc("Show or hide the selected items explicitly, or clear their exact scope override.")
			.addDropdown((dropdown) =>
				dropdown
					.addOption("unchanged", "No change")
					.addOption("show", "Show")
					.addOption("hide", "Hide")
					.addOption("clear", "Clear override")
					.setValue(this.scopeMode)
					.onChange((value) => (this.scopeMode = value as BulkProgressPatch["scope"]))
			);
	}

	private renderPreset() {
		new Setting(this.contentEl)
			.setName("Progress preset")
			.setDesc("Choose how to measure progress. Manual percentages still take priority.")
			.addDropdown((dropdown) => {
				dropdown.addOption("unchanged", "No change").addOption("clear", "Clear / inherit");
				for (const [key, label] of Object.entries(MODE_LABELS)) dropdown.addOption(key, label);
				dropdown.setValue("unchanged").onChange((value) => {
					this.preset = value === "unchanged" || value === "clear" ?
						{ mode: value } : { mode: "set", value: value as ProgressMode };
				});
			});
	}

	private renderSections() {
		let input: HTMLInputElement;
		new Setting(this.contentEl)
			.setName("Required sections")
			.setDesc("Readiness only. Enter comma-separated heading names for selected folders.")
			.addDropdown((dropdown) => {
				this.addModeOptions(dropdown);
				dropdown.setValue(this.sectionsMode).onChange((value) => {
					this.sectionsMode = value as BulkValueMode;
					input.disabled = value !== "set";
				});
			})
			.addText((text) => {
				input = text.inputEl;
				input.disabled = this.sectionsMode !== "set";
				text.setPlaceholder(this.plugin.settings.sections.join(", ")).onChange((value) => this.sectionsText = value);
			});
	}

	private renderManual(fileCount: number) {
		let inputEl: HTMLInputElement;
		const setting = new Setting(this.contentEl)
			.setName("Manual progress")
			.setDesc(
				`Applies only to the ${fileCount} explicitly selected note${
					fileCount === 1 ? "" : "s"
				}; folders are never expanded.`
			)
			.addDropdown((dropdown) => {
				this.addModeOptions(dropdown);
				dropdown.setValue(this.manualMode).onChange((value) => {
					this.manualMode = value as BulkValueMode;
					inputEl.disabled = this.manualMode !== "set";
				});
			})
			.addText((text) => {
				inputEl = text.inputEl;
				text.inputEl.type = "number";
				text.inputEl.min = "0";
				text.inputEl.max = "100";
				text.inputEl.step = "any";
				text.setPlaceholder("0–100").onChange((value) => (this.manualText = value));
				text.inputEl.disabled = this.manualMode !== "set";
			});
		return setting;
	}

	private renderTarget() {
		let inputEl: HTMLInputElement;
		new Setting(this.contentEl)
			.setName("Length target")
			.setDesc("Drafts use words. Character goals and budgets use characters. If switching units, review the existing target. Other presets use their own totals.")
			.addDropdown((dropdown) => {
				this.addModeOptions(dropdown);
				dropdown.setValue(this.targetMode).onChange((value) => {
					this.targetMode = value as BulkValueMode;
					inputEl.disabled = this.targetMode !== "set";
				});
			})
			.addText((text) => {
				inputEl = text.inputEl;
				text.inputEl.type = "number";
				text.inputEl.min = "1";
				text.inputEl.step = "1";
				text.setPlaceholder("Target").onChange((value) => (this.targetText = value));
				text.inputEl.disabled = this.targetMode !== "set";
			});
	}

	private renderPalette() {
		let paletteEl: HTMLSelectElement;
		new Setting(this.contentEl)
			.setName("Color palette")
			.setDesc("Notes receive frontmatter; folders receive an exact folder rule.")
			.addDropdown((dropdown) => {
				this.addModeOptions(dropdown);
				dropdown.setValue(this.paletteMode).onChange((value) => {
					this.paletteMode = value as BulkValueMode;
					paletteEl.disabled = this.paletteMode !== "set";
				});
			})
			.addDropdown((dropdown) => {
				paletteEl = dropdown.selectEl;
				for (const palette of this.plugin.settings.palettes) {
					dropdown.addOption(palette.id, palette.name);
				}
				dropdown
					.setValue(this.paletteValue)
					.onChange((value) => (this.paletteValue = value));
				dropdown.selectEl.disabled = this.paletteMode !== "set";
			});
	}

	private async apply() {
		const manual =
			this.manualMode === "set" ? parseManualProgress(this.manualText) : undefined;
		if (this.manualMode === "set" && manual === undefined) {
			new Notice("Manual progress must be a number from 0 through 100.");
			return;
		}
		const targetNumber = Number(this.targetText);
		const target = Math.round(targetNumber);
		if (
			this.targetMode === "set" &&
			(!this.targetText.trim() || !Number.isFinite(targetNumber) || target <= 0)
		) {
			new Notice("Target must be a positive number.");
			return;
		}
		const sections = sectionList(this.sectionsText.split(","));
		if (this.sectionsMode === "set" && !sections.length) {
			new Notice("Enter at least one required section.");
			return;
		}
		const patch: BulkProgressPatch = {
			scope: this.scopeMode,
			preset: this.preset,
			sections: this.sectionsMode === "set" ? { mode: "set", value: sections } : { mode: this.sectionsMode },
			manual:
				this.manualMode === "set"
					? { mode: "set", value: manual! }
					: { mode: this.manualMode },
			target:
				this.targetMode === "set"
					? { mode: "set", value: target }
					: { mode: this.targetMode },
			palette:
				this.paletteMode === "set"
					? { mode: "set", value: this.paletteValue }
					: { mode: this.paletteMode },
		};
		await this.plugin.applyProgressPatch(this.items, patch);
		this.close();
	}

	onClose() {
		this.contentEl.empty();
	}
}

export class ClearProgressOverridesModal extends Modal {
	constructor(
		private plugin: FilesProgressPlugin,
		private items: ProgressSelectionItem[]
	) {
		super(plugin.app);
	}

	onOpen() {
		this.setTitle("Clear progress overrides?");
		this.contentEl.createEl("p", {
			text: `Clear Files Progress scope, presets, required sections, manual progress, target, and palette overrides for ${this.items.length} selected item${
				this.items.length === 1 ? "" : "s"
			}? Folder descendants will not be rewritten.`,
		});
		new Setting(this.contentEl)
			.addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((button) =>
				button
					.setButtonText("Clear overrides")
					.setWarning()
					.onClick(async () => {
						await this.plugin.applyProgressPatch(this.items, {
							scope: "clear",
							preset: { mode: "clear" },
							sections: { mode: "clear" },
							manual: { mode: "clear" },
							target: { mode: "clear" },
							palette: { mode: "clear" },
						});
						this.close();
					})
			);
	}

	onClose() {
		this.contentEl.empty();
	}
}
