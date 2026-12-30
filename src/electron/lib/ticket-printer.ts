import type { PrintResult } from "../render";
import type { PrintLedger } from "./print-ledger";
import type { PrintLog } from "./print-log";

/** Identifies a print_queue ticket. A "group_by: TABLE" ticket has several ids. */
export interface TicketRef {
  /** Server the rows belong to; ids are only unique within one server. */
  scope: string;
  ids: number[];
}

export type TicketPrintResult =
  | Exclude<PrintResult, { status: "uncertain" }>
  /** Not sent: these rows were printed before (e.g. before a restart). */
  | { status: "already-printed"; ids: number[] }
  /**
   * `ids`: the rows staff must check. `sent`: false when nothing was sent now
   * because the doubt is from an earlier attempt.
   */
  | { status: "uncertain"; reason: string; ids: number[]; sent: boolean };

const keyOf = (scope: string, id: number) => `${scope}#${id}`;

/** Prints print_queue tickets at most once unless staff ask for another copy. */
export class TicketPrinter {
  private ledger: PrintLedger;
  private log: PrintLog;

  constructor(ledger: PrintLedger, log: PrintLog) {
    this.ledger = ledger;
    this.log = log;
  }

  async print(
    ticket: TicketRef,
    printerName: string,
    /** Set when staff pressed "Print again". */
    force: boolean,
    send: () => Promise<PrintResult>,
  ): Promise<TicketPrintResult> {
    const { scope, ids } = ticket;
    const keys = ids.map((id) => keyOf(scope, id));
    const info = { ids, printer: printerName };

    if (!force) {
      const inState = (...states: (string | undefined)[]) =>
        ids.filter((id) => states.includes(this.ledger.get(keyOf(scope, id))));

      const printed = inState("printed");
      if (printed.length > 0) {
        this.log.write("skipped-already-printed", { ...info, printed });
        return { status: "already-printed", ids: printed };
      }
      const unknown = inState("sending", "uncertain");
      if (unknown.length > 0) {
        this.log.write("held-for-check", { ...info, unknown });
        return {
          status: "uncertain",
          reason: "The app stopped before it knew whether this ticket printed",
          ids: unknown,
          sent: false,
        };
      }
    }

    // Saved before sending: if the PC goes down now, the next start knows.
    this.ledger.set(keys, "sending");
    this.log.write("sent", { ...info, again: force || undefined });
    const startedAt = Date.now();

    let result: PrintResult;
    try {
      result = await send();
    } catch (err) {
      result = {
        status: "uncertain",
        reason: err instanceof Error ? err.message : String(err),
      };
    }

    if (result.status === "printed") this.ledger.set(keys, "printed");
    else if (result.status === "uncertain") this.ledger.set(keys, "uncertain");
    else this.ledger.remove(keys);

    this.log.write(result.status, {
      ...info,
      ms: Date.now() - startedAt,
      reason: result.status === "printed" ? undefined : result.reason,
    });
    return result.status === "uncertain" ? { ...result, ids, sent: true } : result;
  }

  /** Staff checked the paper: this ticket did come out. */
  confirmPrinted({ scope, ids }: TicketRef) {
    this.ledger.set(
      ids.map((id) => keyOf(scope, id)),
      "printed",
    );
    this.log.write("staff-confirmed-printed", { ids });
  }

  /** The server no longer lists these rows. */
  forget({ scope, ids }: TicketRef) {
    this.ledger.remove(ids.map((id) => keyOf(scope, id)));
    this.log.write("removed-from-queue", { ids });
  }
}
