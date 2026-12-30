import { app, Notification, shell } from "electron";
import path from "path";
import { PrintLedger } from "./print-ledger";
import { PrintLog } from "./print-log";
import { TicketPrinter } from "./ticket-printer";

let log: PrintLog | null = null;
let printer: TicketPrinter | null = null;

// Created on first use: main.ts sets the userData folder after its imports ran.
export function getPrintLog(): PrintLog {
  return (log ??= new PrintLog(
    path.join(app.getPath("userData"), "print-logs"),
  ));
}

export function getTicketPrinter(): TicketPrinter {
  return (printer ??= new TicketPrinter(
    new PrintLedger(path.join(app.getPath("userData"), "print-ledger.json")),
    getPrintLog(),
  ));
}

export async function openPrintLogFolder(): Promise<void> {
  getPrintLog().write("log-opened");
  await shell.openPath(getPrintLog().dir);
}

/** The app usually sits hidden in the tray, where nobody sees a held ticket. */
export function notifyStaff(title: string, body: string, onClick: () => void) {
  if (!Notification.isSupported()) return;
  const notification = new Notification({ title, body });
  notification.on("click", onClick);
  notification.show();
}
