import { requestDatabase } from "@/server/request-api";
import type { PosPrintData, PosPrintOptions } from "electron-pos-printer";
import type { table_print_queue } from "@/components/gui/print-queue";

export type QueueStatus = "idle" | "processing" | "paused" | "error";

export interface PrinterQueueState {
  printerName: string;
  jobs: table_print_queue[];
  status: QueueStatus;
  isEnabled: boolean;
  /** Stopped after MAX_ATTEMPTS on one job; needs an operator Resume. */
  isHalted: boolean;
  currentJobId: number | null;
  lastError: string | null;
  /** Tickets that may or may not have printed; staff choose what to do. */
  held: HeldTicket[];
}

export interface HeldTicket {
  jobId: number;
  /** The rows in doubt; a grouped ticket may contain newer rows as well. */
  ids: number[];
  reason: string;
}

type ChangeListener = (queues: PrinterQueueState[]) => void;

/**
 * A job that fails this many times in a row halts its printer's queue
 * instead of retrying forever. An offline printer would otherwise collect
 * one spooled attempt every 5s and print all of them the moment it comes
 * back - the retry loop itself becomes the duplicate.
 */
const MAX_ATTEMPTS = 3;

/**
 * One doubtful ticket is held while the rest keep printing. This many in a row
 * means the printer itself has a problem, so its queue stops.
 */
const MAX_UNCERTAIN_IN_A_ROW = 2;

/**
 * How long a row stays blocked from re-entering a queue after its paper
 * already came out. Covers the window where the server still lists the row
 * because the delete failed, or because an in-flight GET was issued before
 * the delete landed.
 */
const PRINTED_SUPPRESSION_MS = 5 * 60_000;

/** Rows belong to one server; ids from another server are other tickets. */
function ticketRef(ids: number[]) {
  return { scope: localStorage.getItem("server-endpoint") ?? "", ids };
}

/** Background retry delays for the post-print delete before giving up. */
const DELETE_RETRY_DELAYS_MS = [3_000, 10_000];

/** A row id arrives as a number, or - for a "group_by: TABLE" ticket that
 *  merges several rows into one printed ticket - as a comma-joined list. */
function jobIds(job: table_print_queue): number[] {
  if (job.id == null) return [];
  if (typeof job.id === "number") return [job.id];
  return String(job.id)
    .split(",")
    .map((s) => Number(s))
    .filter((n) => Number.isFinite(n));
}

/**
 * Manages independent print queues per printer.
 * Each printer queue processes jobs sequentially and independently —
 * if one printer fails, others continue unaffected.
 */
export class QueueManager {
  private queues = new Map<string, PrinterQueueState>();
  private processing = new Map<string, boolean>();
  private listener: ChangeListener | null = null;

  /** Printers whose queue stopped after MAX_ATTEMPTS; cleared by resume(). */
  private halted = new Set<string>();
  /** Consecutive failures per job, keyed by String(job.id). */
  private attempts = new Map<string, number>();
  /** Row id -> timestamp until which it must not be re-queued. */
  private recentlyPrinted = new Map<number, number>();
  /** Uncertain results in a row, per printer. */
  private uncertainStreak = new Map<string, number>();
  /** Jobs staff asked to print again, keyed by String(job.id). */
  private printAgainJobs = new Set<string>();
  /** Printers in use by a directly pushed ticket. */
  private busy = new Set<string>();
  /** Set by destroy(); every loop checks it so nothing prints after teardown. */
  private stopped = false;

  onQueuesChange(cb: ChangeListener) {
    this.listener = cb;
    // Hand over the current state immediately: this manager outlives the UI
    // that renders it, so a freshly mounted queue tab must see the queues
    // that are already in flight instead of an empty list.
    cb(this.snapshot());
  }

  /** Detach the UI callback without touching any in-flight work. */
  detach(cb?: ChangeListener) {
    if (!cb || this.listener === cb) this.listener = null;
  }

  private emit() {
    this.listener?.(Array.from(this.queues.values()));
  }

  private ensure(printerName: string): PrinterQueueState {
    if (!this.queues.has(printerName)) {
      this.queues.set(printerName, {
        printerName,
        jobs: [],
        status: "idle",
        isEnabled: true,
        isHalted: false,
        currentJobId: null,
        lastError: null,
        held: [],
      });
    }
    return this.queues.get(printerName)!;
  }

  /**
   * Sync the full server job list into per-printer queues.
   * - New jobs are enqueued for the correct printer.
   * - Jobs removed from the server are dropped (unless in-flight).
   * - Rows this manager already printed are ignored, however the server
   *   still reports them.
   * - Idle queues with pending jobs start processing automatically.
   */
  sync(serverJobs: table_print_queue[]) {
    if (this.stopped) return;
    this.prunePrinted();

    // Group by printer name
    const grouped = new Map<string, table_print_queue[]>();
    for (const job of serverJobs) {
      // Paper already came out for this row - the server just hasn't
      // dropped it yet. Re-queuing it here is a duplicate receipt.
      if (this.isSuppressed(job)) continue;

      const key =
        job.printer_info?.printer_name || job.printer_info?.name || "unknown";
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key)!.push(job);
    }

    // Ensure a queue entry exists for every printer in the response
    for (const key of grouped.keys()) this.ensure(key);

    // Merge server state into local queues
    for (const [printer, queue] of this.queues) {
      const incoming = grouped.get(printer) ?? [];

      // Rebuild job list:
      //   1. Keep the in-flight job (even if server already removed it mid-print)
      //   2. Add every server job that is not already present
      const updated: table_print_queue[] = [];

      if (queue.currentJobId != null) {
        const inFlight = queue.jobs.find((j) => j.id === queue.currentJobId);
        if (inFlight) updated.push(inFlight);
      }

      for (const job of incoming) {
        if (!updated.some((j) => j.id === job.id)) updated.push(job);
      }

      queue.jobs = updated;
      queue.held = queue.held.filter((h) =>
        updated.some((j) => j.id === h.jobId),
      );

      // Kick off processing after sync has fully emitted — defer so that
      // run() never races with sync's own pruneEmpty/emit calls. A halted
      // queue is left alone until the operator presses Resume.
      if (!this.processing.get(printer) && this.nextJob(queue)) {
        queueMicrotask(() => this.run(printer));
      }
    }

    // Remove idle queues that have no jobs so they don't linger as empty cards
    this.pruneEmpty();
    this.emit();
  }

  /** The next ticket to print, or undefined when there is nothing to do now. */
  private nextJob(queue: PrinterQueueState): table_print_queue | undefined {
    const { printerName } = queue;
    if (
      this.stopped ||
      !queue.isEnabled ||
      this.halted.has(printerName) ||
      this.busy.has(printerName)
    ) {
      return undefined;
    }
    return queue.jobs.find(
      (j) => j.id != null && !queue.held.some((h) => h.jobId === j.id),
    );
  }

  /** Remove a specific job from a printer's local queue (e.g. after manual delete). */
  removeJob(printerName: string, jobId: number) {
    const queue = this.queues.get(printerName);
    if (!queue || queue.currentJobId === jobId) return; // don't remove in-flight
    const removed = queue.jobs.find((j) => j.id === jobId);
    queue.jobs = queue.jobs.filter((j) => j.id !== jobId);
    queue.held = queue.held.filter((h) => h.jobId !== jobId);
    this.attempts.delete(String(jobId));
    if (removed) this.forget(jobIds(removed));
    // The queue's contents changed, so whatever halted it may be gone.
    this.halted.delete(printerName);
    queue.isHalted = false;
    this.pruneEmpty();
    this.emit();
  }

  /** Drop idle queues that have no remaining jobs. Paused/processing/error queues are kept. */
  private pruneEmpty() {
    for (const [name, q] of this.queues) {
      if (
        q.jobs.length === 0 &&
        q.status === "idle" &&
        !this.processing.get(name)
      ) {
        this.queues.delete(name);
        this.processing.delete(name);
        this.halted.delete(name);
      }
    }
  }

  // ── Printed-row suppression ───────────────────────────────────────────────

  private isSuppressed(job: table_print_queue): boolean {
    const now = Date.now();
    return jobIds(job).some((id) => (this.recentlyPrinted.get(id) ?? 0) > now);
  }

  private prunePrinted() {
    const now = Date.now();
    for (const [id, expiry] of this.recentlyPrinted) {
      if (expiry <= now) this.recentlyPrinted.delete(id);
    }
  }

  /**
   * Best-effort removal of print_queue row(s) whose paper already came out.
   * Deliberately NOT part of the print's own try/catch: a delete that fails
   * is a bookkeeping problem, never a reason to print the same receipt
   * again. Retried in the background while recentlyPrinted holds the row
   * out of the queue.
   */
  private async deleteRows(ids: number[], printerName: string) {
    if (ids.length === 0) return;

    for (let attempt = 0; !this.stopped; attempt++) {
      try {
        await requestDatabase("/api/print-queue/delete", "DELETE", { ids });
        this.forget(ids);
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Unknown error";
        if (attempt >= DELETE_RETRY_DELAYS_MS.length) {
          console.error(
            `[${printerName}] row(s) ${ids.join(",")} printed but could not be cleared on the server: ${msg}`,
          );
          const q = this.queues.get(printerName);
          if (q) {
            q.lastError = `Printed #${ids.join(",")} but the server still lists it`;
            this.emit();
          }
          return;
        }
        await sleep(DELETE_RETRY_DELAYS_MS[attempt]);
      }
    }
  }

  /** The server dropped these rows, so they no longer need remembering. */
  private forget(ids: number[]) {
    backend.forgetTicket(ticketRef(ids)).catch((err) => {
      console.error(`Could not forget row(s) ${ids.join(",")}:`, err);
    });
  }

  /** Paper came out for these rows: never queue them again, clear them. */
  private finishPrinted(
    queue: PrinterQueueState,
    jobId: number,
    ids: number[],
  ) {
    // Block the rows and drop the job locally BEFORE the delete is attempted,
    // so a failed delete can't send this ticket to the printer again.
    const until = Date.now() + PRINTED_SUPPRESSION_MS;
    for (const id of ids) this.recentlyPrinted.set(id, until);
    queue.jobs = queue.jobs.filter((j) => j.id !== jobId);
    queue.held = queue.held.filter((h) => h.jobId !== jobId);
    this.attempts.delete(String(jobId));
    void this.deleteRows(ids, queue.printerName);
  }

  /**
   * Stop this printer's queue and leave the job in place for an operator.
   * Used when retrying would do more harm than good - a job that already
   * failed MAX_ATTEMPTS times, or one whose outcome we never learned.
   */
  private haltQueue(
    queue: PrinterQueueState,
    printerName: string,
    reason: string,
  ) {
    this.halted.add(printerName);
    queue.isHalted = true;
    queue.status = "error";
    queue.currentJobId = null;
    queue.lastError = reason;
    console.error(`[${printerName}] ✗ queue halted — ${reason}`);
    this.emit();
  }

  // ── Core processing loop ──────────────────────────────────────────────────

  private async run(printerName: string) {
    if (this.stopped || this.processing.get(printerName)) return;

    const queue = this.queues.get(printerName);
    if (!queue) return;

    this.processing.set(printerName, true);
    let halted = false;

    try {
      for (;;) {
        const job = this.nextJob(queue);
        if (job?.id == null) break;

        const key = String(job.id);
        const failures = this.attempts.get(key) ?? 0;

        // Stop rather than reprint forever - see MAX_ATTEMPTS.
        if (failures >= MAX_ATTEMPTS) {
          halted = true;
          this.haltQueue(
            queue,
            printerName,
            `Job #${job.id} failed ${MAX_ATTEMPTS} times — queue stopped. Fix the printer, then press Resume.`,
          );
          break;
        }

        queue.status = "processing";
        queue.currentJobId = job.id;
        this.emit();

        let result: Awaited<ReturnType<typeof backend.printTicket>>;
        try {
          const option: PosPrintOptions = {
            preview: false,
            margin: "0 0 0 0",
            copies: 1,
            printerName,
            timeOutPerLine: 400,
            silent: true,
            pageSize: "80mm",
            boolean: true,
          };

          result = await backend.printTicket(
            ticketRef(jobIds(job)),
            job.content as PosPrintData[],
            option,
            this.printAgainJobs.has(key),
          );
        } catch (err) {
          // The call itself broke, so it may or may not have printed.
          result = {
            status: "uncertain",
            reason: err instanceof Error ? err.message : "Unknown error",
            ids: jobIds(job),
            sent: true,
          };
        }
        this.printAgainJobs.delete(key);

        const printed = result.status === "printed";
        if (printed) this.uncertainStreak.delete(printerName);

        if (result.status === "uncertain") {
          // Sending it again could print it twice, so staff decide.
          queue.held = [
            ...queue.held,
            { jobId: job.id, ids: result.ids, reason: result.reason },
          ];
          this.attempts.delete(key);
          const streak =
            (this.uncertainStreak.get(printerName) ?? 0) +
            (result.sent ? 1 : 0);
          this.uncertainStreak.set(printerName, streak);
          if (streak >= MAX_UNCERTAIN_IN_A_ROW) {
            halted = true;
            this.haltQueue(
              queue,
              printerName,
              `${streak} tickets in a row may not have printed. Check the printer, then press Resume.`,
            );
            break;
          }
        } else if (result.status !== "failed") {
          queue.lastError = null;
          this.finishPrinted(
            queue,
            job.id,
            result.status === "already-printed" ? result.ids : jobIds(job),
          );
          console.log(`[${printerName}] ✓ Job #${job.id} ${result.status}`);
        } else {
          const next = failures + 1;
          this.attempts.set(key, next);
          queue.status = "error";
          queue.lastError = result.reason;
          console.warn(
            `[${printerName}] ✗ Job #${job.id} – ${result.reason} (attempt ${next}/${MAX_ATTEMPTS})`,
          );
          this.emit();
          if (!this.stopped) await sleep(5_000);
        }

        queue.currentJobId = null;

        // Brief pause between jobs; skip on error to re-evaluate immediately
        if (printed && this.nextJob(queue)) {
          await sleep(500);
        }

        // Recover from error status for the next iteration
        if (queue.status === "error") {
          queue.status = "processing";
        }
      }
    } finally {
      const q = this.queues.get(printerName);
      if (q) {
        q.currentJobId = null;
        // A halted queue keeps its error status so the card shows why it
        // stopped and the operator gets a Resume button.
        if (!halted) {
          q.status = !q.isEnabled
            ? "paused"
            : q.held.length > 0
              ? "error"
              : "idle";
        }
      }
      this.processing.set(printerName, false);
      this.pruneEmpty();
      this.emit();
    }
  }

  // ── Controls ──────────────────────────────────────────────────────────────

  pause(printerName: string) {
    const q = this.ensure(printerName);
    q.isEnabled = false;
    if (!this.processing.get(printerName)) q.status = "paused";
    this.emit();
  }

  resume(printerName: string) {
    const q = this.ensure(printerName);
    q.isEnabled = true;
    // Resume is the operator saying "the printer is fixed" - give every
    // job in this queue a clean slate.
    this.halted.delete(printerName);
    q.isHalted = false;
    this.uncertainStreak.delete(printerName);
    for (const job of q.jobs) this.attempts.delete(String(job.id));
    q.lastError = null;
    if (!this.processing.get(printerName)) {
      q.status = q.held.length > 0 ? "error" : "idle";
      if (this.nextJob(q)) void this.run(printerName);
    }
    this.emit();
  }

  /**
   * A directly pushed ticket is using this printer. Separate from pause and
   * resume, so finishing it can't restart a queue that staff paused or that
   * stopped because of a printer problem.
   */
  setBusy(printerName: string, busy: boolean) {
    if (busy) {
      this.busy.add(printerName);
      return;
    }
    this.busy.delete(printerName);
    const q = this.queues.get(printerName);
    if (q && this.nextJob(q)) void this.run(printerName);
  }

  /** The screen that reports busy printers closed; don't leave any blocked. */
  clearBusy() {
    for (const name of [...this.busy]) this.setBusy(name, false);
  }

  /** Staff found the paper of a held ticket. */
  async confirmPrinted(printerName: string, jobId: number) {
    const q = this.queues.get(printerName);
    const held = q?.held.find((h) => h.jobId === jobId);
    if (!q || !held) return;
    await backend.confirmTicketPrinted(ticketRef(held.ids));
    this.finishPrinted(q, jobId, held.ids);
    this.afterDecision(q);
  }

  /** Staff found no paper for a held ticket. */
  printAgain(printerName: string, jobId: number) {
    const q = this.queues.get(printerName);
    if (!q?.held.some((h) => h.jobId === jobId)) return;
    q.held = q.held.filter((h) => h.jobId !== jobId);
    this.printAgainJobs.add(String(jobId));
    this.afterDecision(q);
  }

  private afterDecision(q: PrinterQueueState) {
    if (!this.processing.get(q.printerName) && !q.isHalted && q.isEnabled) {
      q.status = q.held.length > 0 ? "error" : "idle";
      if (this.nextJob(q)) void this.run(q.printerName);
    }
    this.pruneEmpty();
    this.emit();
  }

  pauseAll() {
    for (const k of this.queues.keys()) this.pause(k);
  }

  resumeAll() {
    for (const k of this.queues.keys()) this.resume(k);
  }

  snapshot(): PrinterQueueState[] {
    return Array.from(this.queues.values());
  }

  /**
   * Full teardown — app shutdown only, NOT component unmount. Every loop
   * checks `stopped`, so nothing prints after this returns.
   */
  destroy() {
    this.stopped = true;
    this.listener = null;
    this.queues.clear();
    this.processing.clear();
    this.halted.clear();
    this.attempts.clear();
    this.recentlyPrinted.clear();
    this.uncertainStreak.clear();
    this.printAgainJobs.clear();
    this.busy.clear();
  }
}

/**
 * App-wide singleton.
 *
 * PrintQueue is mounted only while its sidebar tab is active, so it
 * unmounts and remounts on every tab switch. When each mount built its own
 * QueueManager, the previous one kept running its loop over the same
 * print_queue rows - two managers, one set of rows, two receipts - and a
 * manager stuck retrying an offline printer never exited at all. Owning the
 * manager here keeps exactly one loop alive for the life of the app.
 */
export const queueManager = new QueueManager();

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
