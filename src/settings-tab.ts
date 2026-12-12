import {
	AbstractInputSuggest,
	App,
	Notice,
	PluginSettingTab,
	Setting,
	TFile,
	TFolder,
} from "obsidian";
import type FilesProgressPlugin from "./main";
import { DEFAULT_SETTINGS, MODE_LABELS, findPalette, parseMode, renamePalette, sectionList } from "./types";
import type { Palette, PaletteColors } from "./types";

interface SettingDefinitionRender {
	name: string;
	desc?: string;
	searchable?: boolean;
	render: (setting: Setting) => void;
}

interface SettingDefinitionGroup {
	type: "group";
	heading: string;
	items: SettingDefinitionRender[];
}

type SettingDefinitionItem = SettingDefinitionRender | SettingDefinitionGroup;

class FolderSuggest extends AbstractInputSuggest<TFolder> {
	private textInputEl: HTMLInputElement;

	constructor(app: App, textInputEl: HTMLInputElement) {
		super(app, textInputEl);
		this.textInputEl = textInputEl;
	}

	getSuggestions(query: string): TFolder[] {
		const q = query.toLowerCase();
		return this.app.vault
			.getAllLoadedFiles()
			.filter(
				(f): f is TFolder =>
					f instanceof TFolder && f.path !== "/" && f.path.toLowerCase().includes(q)
			)
			.slice(0, 50);
	}

	renderSuggestion(folder: TFolder, el: HTMLElement) {
		el.setText(folder.path);
	}

	selectSuggestion(folder: TFolder) {
		this.textInputEl.value = folder.path;
		this.textInputEl.trigger("input");
		this.close();
	}
}

class FileSuggest extends AbstractInputSuggest<TFile> {
	private textInputEl: HTMLInputElement;

	constructor(app: App, textInputEl: HTMLInputElement) {
		super(app, textInputEl);
		this.textInputEl = textInputEl;
	}

	getSuggestions(query: string): TFile[] {
		const q = query.toLowerCase();
		return this.app.vault
			.getMarkdownFiles()
			.filter((f) => f.path.toLowerCase().includes(q))
			.slice(0, 50);
	}

	renderSuggestion(file: TFile, el: HTMLElement) {
		el.setText(file.path);
	}

	selectSuggestion(file: TFile) {
		this.textInputEl.value = file.path;
		this.textInputEl.trigger("input");
		this.close();
	}
}

export class FilesProgressSettingTab extends PluginSettingTab {
	plugin: FilesProgressPlugin;

	constructor(app: App, plugin: FilesProgressPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display() {
		this.containerEl.empty();
		for (const definition of this.getSettingDefinitions()) {
			if ("type" in definition) {
				new Setting(this.containerEl).setName(definition.heading).setHeading();
				for (const item of definition.items) this.displayDefinition(item);
			} else {
				this.displayDefinition(definition);
			}
		}
	}

	private displayDefinition(definition: SettingDefinitionRender) {
		const setting = new Setting(this.containerEl).setName(definition.name);
		if (definition.desc) setting.setDesc(definition.desc);
		definition.render(setting);
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			this.renderSetting("Default preset", "Folder rules and note properties can override this.", (setting) => {
				setting.addDropdown((dropdown) => {
					for (const [key, label] of Object.entries(MODE_LABELS)) dropdown.addOption(key, label);
					dropdown.setValue(this.plugin.settings.mode).onChange(async (value) => {
						this.plugin.settings.mode = parseMode(value) ?? "characters";
						await this.plugin.saveSettings();
						this.plugin.settingsChanged();
					});
				});
			}),
			this.numberSetting("Character target", "Default character goal or budget limit.", "targetChars"),
			this.numberSetting("Word target", "Default length for a draft goal.", "targetWords"),
			this.renderSetting("Required sections", "Readiness checks these comma-separated headings for content.", (setting) => {
				setting.addText((text) => {
					text.setValue(this.plugin.settings.sections.join(", "));
					text.inputEl.onchange = () => {
						const names = sectionList(text.getValue().split(","));
						if (names.length) {
							this.plugin.settings.sections = names;
							void this.plugin.saveSettings();
							this.plugin.settingsChanged();
						} else new Notice("Enter at least one heading.");
						text.setValue(this.plugin.settings.sections.join(", "));
					};
				});
			}),
			this.toggle("Exclude frontmatter", "Skip properties when counting characters or words.", "excludeFrontmatter"),
			this.toggle("Exclude comments", "Skip double-percent and HTML comments in length counts.", "excludeComments"),
			this.toggle("Exclude fenced code", "Skip backtick and tilde code blocks in length counts.", "excludeCode"),
			this.appearanceDefinitions(),
			this.paletteDefinitions(),
			this.scopeDefinitions(),
			this.frontmatterDefinitions(),
			this.folderRuleDefinitions(),
		];
	}

	private renderSetting(
		name: string,
		desc: string,
		render: SettingDefinitionRender["render"]
	): SettingDefinitionRender {
		return { name, desc, render };
	}

	private numberSetting(name: string, desc: string, key: "targetChars" | "targetWords") {
		return this.renderSetting(name, desc, (setting) => {
			setting.addText((text) => {
				text.inputEl.type = "number";
				text.inputEl.min = "1";
				text.setValue(String(this.plugin.settings[key])).onChange(async (value) => {
					const parsed = Math.round(Number(value));
					if (!Number.isFinite(parsed) || parsed <= 0) return;
					this.plugin.settings[key] = parsed;
					await this.plugin.saveSettings();
					this.plugin.settingsChanged();
				});
			});
		});
	}

	private toggle(name: string, desc: string,
		key: "excludeFrontmatter" | "excludeComments" | "excludeCode" | "showDetails" | "animations") {
		return this.renderSetting(name, desc, (setting) => {
			setting.addToggle((toggle) => toggle.setValue(this.plugin.settings[key]).onChange(async (value) => {
				this.plugin.settings[key] = value;
				await this.plugin.saveSettings();
				this.plugin.settingsChanged(key.startsWith("exclude"));
			}));
		});
	}

	private appearanceDefinitions(): SettingDefinitionGroup {
		return {
			type: "group",
			heading: "Appearance",
			items: [
				this.toggle("Reveal details", "Inspect the count, remaining work and rule on hover or keyboard focus.", "showDetails"),
				this.toggle("Animate progress", "Smooth updates and one-time milestones. System reduced motion takes priority.", "animations"),
				this.renderSetting("Bar thickness", "Height of the progress bar, in pixels.", (setting) => {
					setting.addSlider((slider) =>
						slider
							.setLimits(1, 4, 1)
							.setValue(this.plugin.settings.barThickness)
							.onChange(async (value) => {
								this.plugin.settings.barThickness = value;
								await this.plugin.saveSettings();
								this.plugin.applyBarThickness();
							})
					);
				}),
				this.renderSetting(
					"Highlight overflowing notes",
					"Use the palette's overflow color when a note exceeds the target.",
					(setting) => {
						setting.addToggle((toggle) =>
							toggle
								.setValue(this.plugin.settings.highlightOverflow)
								.onChange(async (value) => {
									this.plugin.settings.highlightOverflow = value;
									await this.plugin.saveSettings();
									this.plugin.settingsChanged(false);
								})
						);
					}
				),
				this.renderSetting(
					"Folder progress bars",
					"Show the average of tracked goals. Inspect the bar for a breakdown including budgets and empty checklists.",
					(setting) => {
						setting.addToggle((toggle) =>
							toggle
								.setValue(this.plugin.settings.showFolderBars)
								.onChange(async (value) => {
									this.plugin.settings.showFolderBars = value;
									await this.plugin.saveSettings();
									this.plugin.settingsChanged(false);
								})
						);
					}
				),
				this.renderSetting(
					"Status bar",
					"Show the active note’s current measure in the status bar.",
					(setting) => {
						setting.addToggle((toggle) =>
							toggle
								.setValue(this.plugin.settings.showStatusBar)
								.onChange(async (value) => {
									this.plugin.settings.showStatusBar = value;
									await this.plugin.saveSettings();
									this.plugin.settingsChanged(false);
								})
						);
					}
				),
			],
		};
	}

	// ---------- palettes ----------

	private paletteDefinitions(): SettingDefinitionGroup {
		const items: SettingDefinitionRender[] = [
			this.renderSetting(
				"Default palette",
				"Used everywhere no folder or frontmatter palette override applies.",
				(setting) => {
					setting.addDropdown((dropdown) => {
						for (const palette of this.plugin.settings.palettes) {
							dropdown.addOption(palette.id, palette.name);
						}
						dropdown
							.setValue(this.plugin.defaultPalette().id)
							.onChange(async (value) => {
								this.plugin.settings.defaultPalette = value;
								await this.plugin.saveSettings();
								this.plugin.settingsChanged(false);
							});
					});
				}
			),
			this.renderSetting(
				"Palettes",
				"Colors, in order: empty (0%) · halfway (50%) · full (100%) · over target · gauge background. Fullness blends smoothly between the first three. The gauge background defaults to Obsidian's theme-aware track color (reset button restores it). The moon button adds a dark-mode variant, used automatically when Obsidian's appearance (including “adapt to system”) resolves to dark.",
				(setting) => {
					setting.addButton((button) =>
						button.setButtonText("Add palette").onClick(async () => {
							let name = "New palette";
							for (
								let i = 2;
								findPalette(this.plugin.settings.palettes, name);
								i++
							) {
								name = `New palette ${i}`;
							}
							this.plugin.settings.palettes.push({
								id: "palette-" + crypto.randomUUID(),
								aliases: [],
								name,
								light: {
									start: "#c32222",
									mid: "#c3c322",
									end: "#22c322",
									overflow: "#a882ff",
									track: "",
								},
							});
							await this.plugin.saveSettings();
							this.display();
						})
					);
				}
			),
		];

		this.plugin.settings.palettes.forEach((palette, index) => {
			items.push(this.paletteRowDefinition(palette, index, false));
			if (palette.dark) items.push(this.paletteRowDefinition(palette, index, true));
		});

		return { type: "group", heading: "Color palettes", items };
	}

	private paletteRowDefinition(
		palette: Palette,
		index: number,
		isDark: boolean
	): SettingDefinitionRender {
		return {
			name: isDark ? `${palette.name} dark palette` : `${palette.name} palette`,
			searchable: false,
			render: (setting) => {
				setting.setName("");
				this.renderPaletteRow(setting, palette, index, isDark);
			},
		};
	}

	private renderPaletteRow(
		row: Setting,
		palette: Palette,
		index: number,
		isDark: boolean
	) {
		const colors = isDark ? palette.dark : palette.light;
		if (!colors) return;
		row.setClass("ofp-list-item");

		if (isDark) {
			row.setClass("ofp-palette-dark");
			row.controlEl.createSpan({ cls: "ofp-palette-label", text: "Dark" });
		} else {
			row.addText((text) => {
				text.setPlaceholder("Palette name").setValue(palette.name);
				text.inputEl.onchange = () => {
					if (!renamePalette(this.plugin.settings.palettes, palette, text.getValue())) {
						new Notice("Choose a unique name that is not an existing palette name or alias.");
						text.setValue(palette.name);
						return;
					}
					text.setValue(palette.name);
					void this.plugin.saveSettings();
					this.plugin.settingsChanged(false);
					for (const option of Array.from(this.containerEl.querySelectorAll("option"))) {
						if (option.value === palette.id) option.text = palette.name;
					}
				};
			});
		}

		const colorKeys: (keyof Omit<PaletteColors, "track">)[] = [
			"start",
			"mid",
			"end",
			"overflow",
		];
		for (const key of colorKeys) {
			row.addColorPicker((picker) =>
				picker.setValue(colors[key]).onChange(async (value) => {
					colors[key] = value;
					await this.plugin.saveSettings();
					this.plugin.settingsChanged(false);
				})
			);
		}

		row.addColorPicker((picker) =>
			picker.setValue(colors.track || "#808080").onChange(async (value) => {
				colors.track = value;
				await this.plugin.saveSettings();
				this.plugin.settingsChanged(false);
			})
		);
		row.addExtraButton((button) =>
			button
				.setIcon("rotate-ccw")
				.setTooltip(
					colors.track
						? "Reset gauge background to theme default"
						: "Gauge background: theme default"
				)
				.onClick(async () => {
					if (!colors.track) return;
					colors.track = "";
					await this.plugin.saveSettings();
					this.plugin.settingsChanged(false);
					this.display();
				})
		);

		if (!isDark) {
			if (!palette.dark) {
				row.addExtraButton((button) =>
					button
						.setIcon("moon")
						.setTooltip("Add dark mode variant")
						.onClick(async () => {
							palette.dark = { ...palette.light };
							await this.plugin.saveSettings();
							this.plugin.settingsChanged(false);
							this.display();
						})
				);
			}
			row.addExtraButton((button) =>
				button
					.setIcon("trash")
					.setTooltip("Delete palette")
					.onClick(async () => {
						if (this.plugin.settings.palettes.length <= 1) {
							new Notice("At least one palette is required.");
							return;
						}
						if (palette.id === this.plugin.settings.defaultPalette) {
							new Notice("Pick a different default palette first.");
							return;
						}
						this.plugin.settings.palettes.splice(index, 1);
						await this.plugin.saveSettings();
						this.plugin.settingsChanged(false);
						this.display();
					})
			);
		} else {
			row.addExtraButton((button) =>
				button
					.setIcon("x")
					.setTooltip("Remove dark variant")
					.onClick(async () => {
						delete palette.dark;
						await this.plugin.saveSettings();
						this.plugin.settingsChanged(false);
						this.display();
					})
			);
		}
	}

	// ---------- scope ----------

	private scopeDefinitions(): SettingDefinitionGroup {
		return {
			type: "group",
			heading: "Scope",
			items: [
				this.renderSetting("Default visibility", "Showing one folder never changes this baseline. The nearest folder rule wins.", (setting) => {
					setting.addDropdown((dropdown) =>
						dropdown.addOption("all", "Whole vault").addOption("selected", "Only included items")
							.setValue(this.plugin.settings.scopeBase)
							.onChange(async (value) => {
								this.plugin.settings.scopeBase = value === "selected" ? "selected" : "all";
								await this.plugin.saveSettings();
								this.plugin.settingsChanged();
							})
					);
				}),
				...this.pathListDefinitions(
					"Included folders",
					"Show these folders even inside an excluded parent. Choose only included items above to use this list as a baseline.",
					this.plugin.settings.includedFolders,
					"folder"
				),
				...this.pathListDefinitions(
					"Excluded folders",
					"Hide these folders unless a more specific rule, note property, or explicit file override includes them.",
					this.plugin.settings.excludedFolders,
					"folder"
				),
				...this.pathListDefinitions(
					"Included files",
					"These notes always get a progress bar, regardless of folder scope or frontmatter. Strongest include.",
					this.plugin.settings.includedFiles,
					"file"
				),
				...this.pathListDefinitions(
					"Excluded files",
					"These notes never get a progress bar. Strongest exclude — wins over everything.",
					this.plugin.settings.excludedFiles,
					"file"
				),
			],
		};
	}

	private pathListDefinitions(
		name: string,
		desc: string,
		list: string[],
		kind: "folder" | "file"
	): SettingDefinitionRender[] {
		const definitions: SettingDefinitionRender[] = [
			this.renderSetting(name, desc, (setting) => {
				setting.addButton((button) =>
					button
						.setButtonText(kind === "folder" ? "Add folder" : "Add file")
						.onClick(async () => {
							list.push("");
							await this.plugin.saveSettings();
							this.display();
						})
				);
			}),
		];

		list.forEach((path, index) => {
			definitions.push({
				name: path || `${kind} path`,
				searchable: false,
				render: (row) => {
					row.setName("");
					row.setClass("ofp-list-item");
					let suggest: FolderSuggest | FileSuggest | null = null;
					row.addSearch((search) => {
						suggest =
							kind === "folder"
								? new FolderSuggest(this.app, search.inputEl)
								: new FileSuggest(this.app, search.inputEl);
						search
							.setPlaceholder(kind === "folder" ? "Folder path" : "Note path")
							.setValue(path)
							.onChange(async (value) => {
								list[index] = value;
								await this.plugin.saveSettings();
								this.plugin.settingsChanged();
							});
					});
					row.addExtraButton((button) =>
						button
							.setIcon("trash")
							.setTooltip("Remove")
							.onClick(async () => {
								list.splice(index, 1);
								await this.plugin.saveSettings();
								this.plugin.settingsChanged();
								this.display();
							})
					);
					return () => suggest?.close();
				},
			});
		});

		return definitions;
	}

	// ---------- frontmatter properties ----------

	private frontmatterDefinitions(): SettingDefinitionGroup {
		return {
			type: "group",
			heading: "Frontmatter properties",
			items: [
				this.renderSetting(
					"Scope property",
					"Notes with this frontmatter property are included (any value) or excluded (false / no / 0), overriding folder scope. Empty disables.",
					(setting) => {
						setting.addText((text) =>
							text
								.setPlaceholder(DEFAULT_SETTINGS.scopeProperty)
								.setValue(this.plugin.settings.scopeProperty)
								.onChange(async (value) => {
									this.plugin.settings.scopeProperty = value.trim();
									await this.plugin.saveSettings();
									this.plugin.settingsChanged();
								})
						);
					}
				),
				this.renderSetting("Preset property", "Per-note preset: characters, draft, budget, checklist, or readiness. Empty disables.", (setting) => {
					setting.addText((text) => text.setPlaceholder(DEFAULT_SETTINGS.modeProperty)
						.setValue(this.plugin.settings.modeProperty).onChange(async (value) => {
							this.plugin.settings.modeProperty = value.trim();
							await this.plugin.saveSettings();
							this.plugin.settingsChanged();
						}));
				}),
				this.renderSetting(
					"Manual progress property",
					"Use this frontmatter property for a manual completion percentage from 0 to 100. Decimal values are supported and override the automatic preset. Empty disables.",
					(setting) => {
						setting.addText((text) =>
							text
								.setPlaceholder(DEFAULT_SETTINGS.manualProgressProperty)
								.setValue(this.plugin.settings.manualProgressProperty)
								.onChange(async (value) => {
									this.plugin.settings.manualProgressProperty = value.trim();
									await this.plugin.saveSettings();
									this.plugin.settingsChanged();
								})
						);
					}
				),
				this.renderSetting(
					"Target property",
					"Per-note length target in the preset’s units, e.g. progress-target: 5000. Wins over folder targets. Empty disables.",
					(setting) => {
						setting.addText((text) =>
							text
								.setPlaceholder(DEFAULT_SETTINGS.targetProperty)
								.setValue(this.plugin.settings.targetProperty)
								.onChange(async (value) => {
									this.plugin.settings.targetProperty = value.trim();
									await this.plugin.saveSettings();
									this.plugin.settingsChanged();
								})
						);
					}
				),
				this.renderSetting(
					"Palette property",
					"Per-note palette by name, alias or ID, e.g. progress-palette: Ocean. Wins over folder palettes. Empty disables.",
					(setting) => {
						setting.addText((text) =>
							text
								.setPlaceholder(DEFAULT_SETTINGS.paletteProperty)
								.setValue(this.plugin.settings.paletteProperty)
								.onChange(async (value) => {
									this.plugin.settings.paletteProperty = value.trim();
									await this.plugin.saveSettings();
									this.plugin.settingsChanged();
								})
						);
					}
				),
			],
		};
	}

	// ---------- folder rules ----------

	private folderRuleDefinitions(): SettingDefinitionGroup {
		const items: SettingDefinitionRender[] = [
			this.renderSetting(
				"Per-folder presets",
				"Choose a folder, preset, length target, palette, and optional readiness headings. Empty fields inherit. Drafts use words; goals and budgets use characters.",
				(setting) => {
					setting.addButton((button) =>
						button.setButtonText("Add override").onClick(async () => {
							this.plugin.settings.folderRules.push({ path: "" });
							await this.plugin.saveSettings();
							this.display();
						})
					);
				}
			),
		];

		this.plugin.settings.folderRules.forEach((rule, index) => {
			items.push({
				name: rule.path || "Folder override",
				searchable: false,
				render: (row) => {
					row.setName("");
					row.setClass("ofp-list-item");
					row.setClass("ofp-folder-rule");
					let suggest: FolderSuggest | null = null;
					row.addSearch((search) => {
						suggest = new FolderSuggest(this.app, search.inputEl);
						search
							.setPlaceholder("Folder path")
							.setValue(rule.path)
							.onChange(async (value) => {
								rule.path = value;
								await this.plugin.saveSettings();
								this.plugin.settingsChanged();
							});
					});
					row.addDropdown((dropdown) => {
						dropdown.addOption("", "Inherit preset");
						for (const [key, label] of Object.entries(MODE_LABELS)) dropdown.addOption(key, label);
						dropdown.setValue(rule.mode ?? "").onChange(async (value) => {
							rule.mode = parseMode(value);
							await this.plugin.saveSettings();
							this.plugin.settingsChanged();
						});
					});
					row.addText((text) => {
						text.inputEl.type = "number";
						text.inputEl.min = "1";
						text.inputEl.ariaLabel = "Length target";
						text
							.setPlaceholder("Target")
							.setValue(rule.target ? String(rule.target) : "")
							.onChange(async (value) => {
								const parsed = Math.round(Number(value));
								if (value.trim() === "") delete rule.target;
								else if (Number.isFinite(parsed) && parsed > 0) rule.target = parsed;
								else return;
								await this.plugin.saveSettings();
								this.plugin.settingsChanged();
							});
					});
					row.addDropdown((dropdown) => {
						dropdown.addOption("", "Inherit palette");
						for (const palette of this.plugin.settings.palettes) {
							dropdown.addOption(palette.id, palette.name);
						}
						dropdown.setValue(rule.palette ?? "").onChange(async (value) => {
							if (value) rule.palette = value;
							else delete rule.palette;
							await this.plugin.saveSettings();
							this.plugin.settingsChanged();
						});
					});
					row.addText((text) => {
						text.inputEl.ariaLabel = "Required sections";
						text.setPlaceholder("Headings (readiness)").setValue(rule.sections?.join(", ") ?? "");
						text.inputEl.onchange = () => {
							const names = sectionList(text.getValue().split(","));
							if (names.length) rule.sections = names;
							else delete rule.sections;
							text.setValue(names.join(", "));
							void this.plugin.saveSettings();
							this.plugin.settingsChanged();
						};
					});
					row.addExtraButton((button) =>
						button
							.setIcon("trash")
							.setTooltip("Remove override")
							.onClick(async () => {
								this.plugin.settings.folderRules.splice(index, 1);
								await this.plugin.saveSettings();
								this.plugin.settingsChanged();
								this.display();
							})
					);
					return () => suggest?.close();
				},
			});
		});

		return { type: "group", heading: "Folder overrides", items };
	}
}
