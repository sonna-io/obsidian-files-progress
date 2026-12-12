import { describe, expect, it, vi } from "vitest";
import { TFile } from "obsidian";
import { Tracker } from "../src/tracker";
import { normalizeSettings } from "../src/types";

vi.mock("obsidian", () => ({ TFile: class {} }));

function fixture() {
	const settings = normalizeSettings({ includedFolders: ["A"], targetChars: 5 });
	const properties = new Map<string, Record<string, unknown>>();
	const files = ["A/One.md", "A/Sub/Two.md", "B/Three.md"].map((path) => Object.assign(new TFile(), { path, extension: "md" }));
	const vault = {
		getMarkdownFiles: vi.fn(() => files),
		getAbstractFileByPath: (path: string) => files.find((f) => f.path === path) ?? null,
		cachedRead: vi.fn(async (_file: TFile) => "one"),
	};
	const publish = vi.fn();
	const tracker = new Tracker(vault, settings, (path, key) => properties.get(path)?.[key], publish);
	return { settings, properties, files, vault, tracker, publish };
}

describe("tracker", () => {
	it("skips untracked files on startup and force scans; edits never enumerate files or reread text", async () => {
		const { vault, tracker, publish } = fixture();
		await tracker.scan();
		expect(vault.cachedRead).toHaveBeenCalledTimes(2);
		expect(tracker.index.notes.size).toBe(2);
		await tracker.scan(true);
		expect(vault.cachedRead).toHaveBeenCalledTimes(4);
		vault.getMarkdownFiles.mockClear();
		publish.mockClear();
		tracker.edit("A/One.md", "hello");
		tracker.edit("B/Three.md", "hidden");
		expect(vault.getMarkdownFiles).not.toHaveBeenCalled();
		expect(vault.cachedRead).toHaveBeenCalledTimes(4);
		expect(publish).toHaveBeenCalledOnce();
		expect(publish).toHaveBeenCalledWith("A/One.md", "goal");
		expect(tracker.index.folders.get("A")?.ratio).toBeCloseTo(0.8);
	});
	it("reuses metrics across target changes and remeasures only affected folders when the unit changes", async () => {
		const { settings, tracker, vault } = fixture();
		await tracker.scan();
		settings.targetChars = 10;
		tracker.refreshRules();
		await tracker.scan();
		expect(vault.cachedRead).toHaveBeenCalledTimes(2);
		expect(tracker.index.notes.get("A/One.md")?.ratio).toBeCloseTo(0.3);
		settings.folderRules.push({ path: "A/Sub", mode: "draft", target: 5 });
		tracker.refreshRules();
		await tracker.scan();
		expect(vault.cachedRead).toHaveBeenCalledTimes(3);
		expect(tracker.index.notes.get("A/Sub/Two.md")?.ratio).toBeCloseTo(0.2);
	});
	it("tracks scope transitions from metadata and rename, without stale aggregates", async () => {
		const { properties, files, tracker } = fixture();
		await tracker.scan();
		properties.set("A/One.md", { progress: false });
		tracker.edit("A/One.md", "abc");
		expect(tracker.index.notes.has("A/One.md")).toBe(false);
		properties.set("B/Three.md", { progress: true, "progress-percent": 0 });
		tracker.edit("B/Three.md", "abc");
		expect(tracker.index.notes.get("B/Three.md")?.manualPercent).toBe(0);
		files[1].path = "B/Two.md";
		await tracker.syncFile(files[1], "A/Sub/Two.md");
		expect(tracker.index.folders.has("A")).toBe(false);
		expect(tracker.index.notes.has("B/Two.md")).toBe(false);
	});
	it.each(["edit", "delete", "unload"])("does not revive stale reads after %s", async (operation) => {
		const { tracker, vault } = fixture();
		let release!: (value: string) => void;
		vault.cachedRead.mockImplementationOnce(() => new Promise<string>((resolve) => { release = resolve; }));
		const scan = tracker.scan();
		const path = "A/Sub/Two.md";
		if (operation === "edit") tracker.edit(path, "updated");
		if (operation === "delete") tracker.remove(path);
		if (operation === "unload") tracker.stop();
		release("old");
		await scan;
		expect(tracker.index.notes.get(path)?.metrics.count).toBe(operation === "edit" ? 7 : undefined);
	});
});
