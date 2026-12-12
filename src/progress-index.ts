import { budget, noTasks } from "./metrics";
import type { Details, Progress } from "./metrics";
import { parentPath } from "./types";

/** A budget measures consumption, not achievement. Do not mix it into a completion mean. */
export class Summary {
	done = 0;
	started = 0;
	empty = 0;
	unmeasured = 0;
	within = 0;
	over = 0;
	private sum = 0;
	private used = 0;

	get goals() { return this.done + this.started + this.empty; }
	get budgets() { return this.within + this.over; }
	get size() { return this.goals + this.budgets + this.unmeasured; }
	get ratio() {
		if (this.goals) return this.sum / this.goals;
		return this.budgets ? this.used / this.budgets : 0;
	}

	add(p: Progress, delta: 1 | -1 = 1) {
		if (noTasks(p)) {
			this.unmeasured += delta;
		} else if (budget(p)) {
			this.used += Math.min(1, p.ratio) * delta;
			if (p.ratio > 1) this.over += delta;
			else this.within += delta;
		} else {
			this.sum += Math.min(1, p.ratio) * delta;
			if (p.ratio >= 1) this.done += delta;
			else if (p.ratio > 0) this.started += delta;
			else this.empty += delta;
		}
	}

	label(): string {
		const pct = Math.round(this.ratio * 100);
		if (this.goals) return (this.done === this.goals ? 100 : Math.min(99, pct)) + "% avg";
		if (this.budgets) return pct + "% used";
		return "No tasks";
	}

	details(): Details {
		const parts = this.goals
			? [this.done + " at goal", this.started + " in progress", this.empty + " not started"]
			: [];
		if (this.budgets) parts.push(this.within + " within budget", this.over + " over budget");
		if (this.unmeasured) parts.push(this.unmeasured + " without tasks");
		return {
			title: this.size + (this.size === 1 ? " note" : " notes") + " · " + this.label(),
			reason: parts.join(" · "),
			source: this.goals ? "Average of goals only · capped at 100%" :
				this.budgets ? "Average budget used · capped at 100%" : "No measurable checklists",
		};
	}
}

export function summarize(values: Iterable<Progress>): Summary {
	const summary = new Summary();
	for (const p of values) summary.add(p);
	return summary;
}

/** One entry per in-scope note. Replacing a note touches only its ancestor chain. */
export class ProgressIndex {
	readonly notes = new Map<string, Progress>();
	readonly folders = new Map<string, Summary>();

	set(path: string, next?: Progress) {
		const previous = this.notes.get(path);
		if (previous === next) return;
		if (next) this.notes.set(path, next);
		else this.notes.delete(path);
		for (let dir = parentPath(path); dir; dir = parentPath(dir)) {
			const agg = this.folders.get(dir) ?? new Summary();
			if (previous) agg.add(previous, -1);
			if (next) agg.add(next);
			if (agg.size) this.folders.set(dir, agg);
			else this.folders.delete(dir);
		}
	}
}
