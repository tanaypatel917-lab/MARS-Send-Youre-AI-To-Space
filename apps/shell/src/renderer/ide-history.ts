type Change = {
  start: number;
  removed: string;
  inserted: string;
  at: number;
  typing: boolean;
};

/** Logical, bounded history survives Chromium losing native undo on DOM reparent. */
export class IdeHistory {
  private past: Change[] = [];
  private future: Change[] = [];
  constructor(public text: string) {}

  boundary() {
    const last = this.past.at(-1);
    if (last) last.at = 0;
  }

  record(next: string, at = Date.now(), typing = true) {
    if (next === this.text) return;
    let start = 0,
      end = this.text.length,
      nextEnd = next.length;
    while (start < end && start < nextEnd && this.text[start] === next[start])
      start++;
    while (
      end > start &&
      nextEnd > start &&
      this.text[end - 1] === next[nextEnd - 1]
    ) {
      end--;
      nextEnd--;
    }
    const removed = this.text.slice(start, end),
      inserted = next.slice(start, nextEnd),
      last = this.past.at(-1);
    if (
      !this.future.length &&
      typing &&
      last?.typing &&
      !removed &&
      inserted.length === 1 &&
      at - last.at < 750 &&
      last.at > 0 &&
      start === last.start + last.inserted.length
    ) {
      last.inserted += inserted;
      last.at = at;
    } else
      this.past.push({
        start,
        removed,
        inserted,
        at,
        typing: typing && !removed && inserted.length === 1,
      });
    this.future = [];
    this.text = next;
    let bytes = this.past.reduce(
      (size, change) =>
        size + 2 * (change.removed.length + change.inserted.length),
      0,
    );
    while (
      this.past.length > 1 &&
      (bytes > 4 * 1024 * 1024 || this.past.length > 200)
    ) {
      const old = this.past.shift();
      if (old) bytes -= 2 * (old.removed.length + old.inserted.length);
    }
  }

  apply(redo = false): { text: string; caret: number } | undefined {
    const from = redo ? this.future : this.past,
      to = redo ? this.past : this.future,
      change = from.pop();
    if (!change) return;
    const removed = redo ? change.removed : change.inserted,
      inserted = redo ? change.inserted : change.removed;
    if (
      this.text.slice(change.start, change.start + removed.length) !== removed
    ) {
      this.past = [];
      this.future = [];
      return;
    }
    this.text =
      this.text.slice(0, change.start) +
      inserted +
      this.text.slice(change.start + removed.length);
    change.at = 0;
    to.push(change);
    return { text: this.text, caret: change.start + inserted.length };
  }
}
