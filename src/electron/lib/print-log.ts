import fs from "fs";
import path from "path";

const KEEP_DAYS = 30;
const FILE_PATTERN = /^print-(\d{4}-\d{2}-\d{2})\.jsonl$/;

function localDay(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * One JSON line per print event, in one file per day, so a report of a
 * duplicate or missing ticket can be traced afterwards. A ticket with a single
 * "sent" line that came out twice was duplicated by Windows or the printer.
 *
 * Never throws: a full disk must not stop the kitchen from printing.
 */
export class PrintLog {
  private lastDay = "";
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  write(event: string, details: Record<string, unknown> = {}) {
    try {
      const now = new Date();
      const day = localDay(now);
      if (day !== this.lastDay) {
        fs.mkdirSync(this.dir, { recursive: true });
        this.removeOld(now);
        this.lastDay = day;
      }
      const line = JSON.stringify({
        time: `${day} ${now.toTimeString().slice(0, 8)}`,
        event,
        ...details,
      });
      fs.appendFileSync(path.join(this.dir, `print-${day}.jsonl`), line + "\n");
    } catch (err) {
      console.error("Failed to write print log:", err);
    }
  }

  private removeOld(now: Date) {
    const oldest = new Date(now);
    oldest.setDate(oldest.getDate() - KEEP_DAYS);
    for (const name of fs.readdirSync(this.dir)) {
      const day = name.match(FILE_PATTERN)?.[1];
      if (day && day < localDay(oldest)) fs.unlinkSync(path.join(this.dir, name));
    }
  }
}
