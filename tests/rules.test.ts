import { describe, expect, it, vi } from "vitest";
import { applyBulkProgressPatch, UNCHANGED_PATCH } from "../src/progress-actions";
import { Rules } from "../src/rules";
import { findPalette, normalizeSettings, renamePalette } from "../src/types";
import type { FilesProgressSettings } from "../src/types";

function rules(s: FilesProgressSettings, properties: Record<string, unknown> = {}) {
	return new Rules(s, (_path, key) => properties[key]);
}

describe("visibility and migration", () => {
	it("keeps the whole vault visible after Show, even after a settings round trip", async () => {
		const settings = normalizeSettings({});
		const context = { settings, saveSettings: vi.fn(async () => undefined), writeFrontmatter: vi.fn() };
		await applyBulkProgressPatch(context, [{ kind: "folder", path: "A" }], { ...UNCHANGED_PATCH, scope: "show" });
		expect(rules(normalizeSettings(settings)).includes("B/Note.md")).toBe(true);
		expect(context.writeFrontmatter).not.toHaveBeenCalled();
	});

	it("honors the most specific rule, with file > property > nearest folder > baseline", () => {
		const s = normalizeSettings({
			includedFolders: ["Books", "/Books/Private/Public/"],
			excludedFolders: ["Books/Private", "Books/Private/Public/Hidden"],
			includedFiles: ["Notes/Yes.md"],
			excludedFiles: ["Notes/No.md"],
		});
		expect(s.scopeBase).toBe("selected");
		const resolver = rules(s);
		expect(resolver.includes("Bookshelf/Test.md")).toBe(false);
		expect(resolver.includes("Books/Book.md")).toBe(true);
		expect(resolver.includes("Books/Private")).toBe(false);
		expect(resolver.includes("Books/Private/Public/Chapter.md")).toBe(true);
		expect(resolver.includes("Books/Private/Public/Hidden/Draft.md")).toBe(false);
		expect(rules(s, { progress: "no" }).includes("Books/Book.md")).toBe(false);
		expect(rules(s, { progress: true }).includes("Other.md")).toBe(true);
		expect(rules(s, { progress: false }).includes("Notes/Yes.md")).toBe(true);
		expect(rules(s, { progress: true }).includes("Notes/No.md")).toBe(false);
	});

	it("hiding the last included folder never exposes the rest of the vault", async () => {
		const settings = normalizeSettings({ includedFolders: ["Books"] });
		await applyBulkProgressPatch(
			{ settings, saveSettings: vi.fn(), writeFrontmatter: vi.fn() },
			[{ kind: "folder", path: "Books" }], { ...UNCHANGED_PATCH, scope: "hide" }
		);
		expect(rules(normalizeSettings(settings)).includes("Other.md")).toBe(false);
	});

	it("a new child override defeats a hidden parent, not an explicit file exclusion", async () => {
		const settings = normalizeSettings({ excludedFolders: ["A"], excludedFiles: ["A/Sub/Z.md"] });
		await applyBulkProgressPatch(
			{ settings, saveSettings: vi.fn(), writeFrontmatter: vi.fn() },
			[{ kind: "folder", path: "A/Sub" }], { ...UNCHANGED_PATCH, scope: "show" }
		);
		expect(rules(settings).includes("A/Sub/One.md")).toBe(true);
		expect(rules(settings).includes("A/Sub/Z.md")).toBe(false);
		expect(rules(settings).includes("B/Two.md")).toBe(true);
	});
});

describe("inherited presets", () => {
	const s = normalizeSettings({
		targetWords: 900,
		folderRules: [
			{ path: "Books", target: 10000 },
			{ path: "Books/Drafts", mode: "draft" },
			{ path: "Books/Drafts/Sub", target: 400 },
			{ path: "Books/Research", mode: "readiness", sections: [" Source ", "source", "Notes"] },
		],
	});
	it("matches inherited units and shows provenance", () => {
		expect(rules(s).profile("Books/Drafts/C.md")).toMatchObject({ mode: "draft", target: 900, source: "Default target" });
		expect(rules(s).profile("Books/Drafts/Sub/C.md")).toMatchObject({
			mode: "draft", target: 400, source: "Target inherited from Books/Drafts/Sub",
		});
		expect(rules(s, { "progress-mode": "budget" }).profile("Books/Drafts/Sub/C.md")).toMatchObject({
			mode: "budget", target: 10000, source: "Target inherited from Books",
		});
		expect(rules(s).profile("Books/Research/Test.md")).toMatchObject({ mode: "readiness", sections: ["Source", "Notes"] });
	});
	it("shows the folder's own settings without reading note metadata for its preview", () => {
		const lookup = vi.fn();
		const resolver = new Rules(s, lookup);
		expect(resolver.profile("Books/Drafts/Sub", true)).toMatchObject({ mode: "draft", target: 400 });
		expect(lookup).not.toHaveBeenCalled();
	});
	it("accepts explicit zero, ignores invalid target types and allows disabled property names", () => {
		const props = { "progress-percent": "0", "progress-mode": "DRAFT", "progress-target": "55" };
		expect(rules(s, props).profile("X.md")).toMatchObject({ manualPercent: 0, target: 55, source: "Note target", mode: "draft" });
		expect(rules({ ...s, modeProperty: "" }, props).profile("X.md").mode).toBe("characters");
		expect(rules(s, { "progress-target": true, "progress-mode": "__proto__" }).profile("X.md").target).toBe(3600);
	});
	it("writes only the selected file and stores headings on folders without rewriting their children", async () => {
		const settings = normalizeSettings({});
		const fm: Record<string, unknown> = {};
		const write = vi.fn(async (_path: string, update: (value: Record<string, unknown>) => void) => update(fm));
		const context = { settings, saveSettings: vi.fn(), writeFrontmatter: write };
		const selection = [{ kind: "folder" as const, path: "Essays" }, { kind: "file" as const, path: "Note.md" }];
		await applyBulkProgressPatch(context, selection, {
			...UNCHANGED_PATCH,
			preset: { mode: "set", value: "readiness" }, manual: { mode: "set", value: 0 },
			sections: { mode: "set", value: ["Body", " Body", "Citations"] },
		});
		expect(write).toHaveBeenCalledOnce();
		expect(fm).toEqual({ "progress-mode": "readiness", "progress-percent": 0 });
		expect(settings.folderRules).toEqual([{ path: "Essays", mode: "readiness", sections: ["Body", "Citations"] }]);
		await applyBulkProgressPatch(context, selection, { ...UNCHANGED_PATCH, target: { mode: "clear" } });
		expect(settings.folderRules[0].mode).toBe("readiness");
		await applyBulkProgressPatch(context, selection, {
			...UNCHANGED_PATCH, preset: { mode: "clear" }, sections: { mode: "clear" }, manual: { mode: "clear" },
		});
		expect(fm).toEqual({});
		expect(settings.folderRules).toEqual([]);
	});
});

describe("stable palette references", () => {
	it("keeps note names, previously renamed aliases, folder references and the default stable", () => {
		const s = normalizeSettings({ defaultPalette: "Ocean", folderRules: [{ path: "Books", palette: "ocean" }] });
		const ocean = s.palettes[1];
		expect(renamePalette(s.palettes, ocean, "Blue")).toBe(true);
		expect(renamePalette(s.palettes, ocean, "Sea")).toBe(true);
		expect(renamePalette(s.palettes, s.palettes[0], "BLUE")).toBe(false);
		expect(renamePalette(s.palettes, s.palettes[2], "Ocean")).toBe(false);
		const persisted = normalizeSettings(s);
		for (const ref of ["ocean", "blue", "Sea", persisted.folderRules[0].palette, persisted.defaultPalette]) {
			expect(findPalette(persisted.palettes, ref)?.name).toBe("Sea");
		}
	});
});
