import fs from "fs";
import path from "path";

/**
 * - `sending`: handed to the printer, no outcome yet. Still there after a
 *   restart means the app stopped in the middle of printing.
 * - `uncertain`: the outcome was never learned; staff must check the paper.
 * - `printed`: paper came out, but the server may still list the row.
 */
export type LedgerState = "sending" | "uncertain" | "printed";

interface LedgerEntry {
  state: LedgerState;
  at: number;
}

/** Entries are normally removed as soon as the server has dropped the row. */
const MAX_AGE_MS = 30 * 24 * 60 * 60_000;

/**
 * What happened to each print_queue row, kept on disk so that restarting the
 * app or the PC doesn't print the same ticket again.
 */
export class PrintLedger {
  private entries = new Map<string, LedgerEntry>();
  private file: string;

  constructor(file: string) {
    this.file = file;
    this.load();
  }

  get(key: string): LedgerState | undefined {
    return this.entries.get(key)?.state;
  }

  set(keys: string[], state: LedgerState) {
    if (keys.length === 0) return;
    const at = Date.now();
    for (const key of keys) this.entries.set(key, { state, at });
    this.save();
  }

  remove(keys: string[]) {
    let changed = false;
    for (const key of keys) changed = this.entries.delete(key) || changed;
    if (changed) this.save();
  }

  private load() {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, "utf-8");
    } catch {
      return; // first run
    }
    try {
      const oldest = Date.now() - MAX_AGE_MS;
      const saved = JSON.parse(raw) as Record<string, LedgerEntry>;
      for (const [key, entry] of Object.entries(saved)) {
        if (entry.at > oldest) this.entries.set(key, entry);
      }
    } catch (err) {
      console.error("Print ledger is unreadable, starting a new one:", err);
      try {
        fs.renameSync(this.file, `${this.file}.bad`);
      } catch {
        /* keep going without it */
      }
    }
  }

  /**
   * Written to a second file and flushed before it replaces the first, so a
   * power cut can't leave half a file. On failure the entries still hold in
   * memory; a full disk must not stop the kitchen from printing.
   */
  private save() {
    const tmp = `${this.file}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const fd = fs.openSync(tmp, "w");
      try {
        fs.writeSync(fd, JSON.stringify(Object.fromEntries(this.entries)));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.error("Failed to save print ledger:", err);
    }
  }
}
