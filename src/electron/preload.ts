/* eslint-disable @typescript-eslint/no-explicit-any */
import { contextBridge, ipcRenderer } from "electron";
import type { TicketPrintResult, TicketRef } from "./lib/ticket-printer";
import type { PrintResult } from "./render";

export const backend = {
  nodeVersion: async (msg: string): Promise<string> =>
    await ipcRenderer.invoke("node-version", msg),
  onMain: (channel: string, callback: (data: any) => void) => {
    ipcRenderer.on(channel, (_, data) => callback(data));
  },
  login: async (username: string, password: string): Promise<string> => {
    return await ipcRenderer.invoke("login", username, password);
  },
  // Returns an unsubscribe function - callers that mount/unmount repeatedly
  // (e.g. PrintQueue, shown only while its sidebar tab is active) MUST call
  // it on cleanup, otherwise each remount stacks another listener on top of
  // the ones from previous mounts and every cron tick fires N times.
  onCronEvent: (callback: (data: unknown) => void) => {
    const listener = (_: unknown, data: unknown) => callback(data);
    ipcRenderer.on("cron-event", listener);
    return () => ipcRenderer.removeListener("cron-event", listener);
  },
  // Fires while a WS-pushed kitchen ticket is printing on `printerName`, so
  // the renderer can pause its own print_queue poller for that printer and
  // avoid sending it a competing job at the same time. Returns an
  // unsubscribe function - see onCronEvent above for why callers must use it.
  onKitchenWsPrintStatus: (
    callback: (data: { printerName: string; active: boolean }) => void,
  ) => {
    const listener = (_: unknown, data: { printerName: string; active: boolean }) =>
      callback(data);
    ipcRenderer.on("kitchen-ws-print-status", listener);
    return () => ipcRenderer.removeListener("kitchen-ws-print-status", listener);
  },
  // One-off print (test page). Queue tickets go through printTicket.
  printJob: async (printData: any[], options: any): Promise<PrintResult> => {
    return await ipcRenderer.invoke("create-print-job", printData, options);
  },
  // Prints a print_queue ticket unless it was printed before; see TicketPrinter.
  printTicket: async (
    ticket: TicketRef,
    printData: any[],
    options: any,
    force: boolean,
  ): Promise<TicketPrintResult> =>
    await ipcRenderer.invoke("print-ticket", ticket, printData, options, force),
  confirmTicketPrinted: async (ticket: TicketRef): Promise<void> =>
    await ipcRenderer.invoke("confirm-ticket-printed", ticket),
  forgetTicket: async (ticket: TicketRef): Promise<void> =>
    await ipcRenderer.invoke("forget-ticket", ticket),
  openPrintLogs: async (): Promise<void> =>
    await ipcRenderer.invoke("open-print-logs"),
  getPrinters: async (): Promise<
    Array<{
      name: string;
      isDefault: boolean;
      isConnected: boolean;
      portName: string;
      isLocal: boolean;
      isNetwork: boolean;
      reasons: string[];
    }>
  > => await ipcRenderer.invoke("get-printers"),
  // Store methods
  store: {
    get: async (key: string) => await ipcRenderer.invoke("store-get", key),
    set: async (key: string, value: any) =>
      await ipcRenderer.invoke("store-set", key, value),
    delete: async (key: string) =>
      await ipcRenderer.invoke("store-delete", key),
    clear: async () => await ipcRenderer.invoke("store-clear"),
  },
  // Token management
  tokenChanged: async (
    token: string | null,
    serverEndpoint?: string | null,
  ): Promise<void> => {
    return await ipcRenderer.invoke("token-changed", token, serverEndpoint);
  },
  onStatus: (callback: (msg: string) => void) =>
    ipcRenderer.on("status", (_, msg) => callback(msg)),
  onLog: (callback: (msg: string) => void) =>
    ipcRenderer.on("log", (_, msg) => callback(msg)),
  // WebSocket print server (device → PC)
  getSocketInfo: async (): Promise<{
    running: boolean;
    host: string;
    port: number;
    addresses: string[];
    authEnabled: boolean;
    clientCount: number;
    clientIps: string[];
  }> => await ipcRenderer.invoke("get-socket-info"),
  setSocketConfig: async (config: {
    authEnabled?: boolean;
    token?: string;
  }): Promise<void> => await ipcRenderer.invoke("socket-config-changed", config),
  onSocketClients: (
    callback: (data: {
      count: number;
      clients: Array<{ id: string; ip: string; connectedAt: number }>;
    }) => void,
  ) => ipcRenderer.on("ws-clients", (_, data) => callback(data)),
  getFirewallStatus: async (): Promise<"allowed" | "missing" | "unknown"> =>
    await ipcRenderer.invoke("get-firewall-status"),
  addFirewallRule: async (): Promise<{ ok: boolean; message: string }> =>
    await ipcRenderer.invoke("add-firewall-rule"),
  // App auto-update (owner-triggered manual check, in addition to the
  // hourly background check started in main.ts)
  checkForUpdates: async (): Promise<{ ok: boolean; message?: string }> =>
    await ipcRenderer.invoke("check-for-updates"),
  installUpdate: async (): Promise<void> =>
    await ipcRenderer.invoke("install-update"),
  onUpdateStatus: (
    callback: (status: {
      state:
        | "checking"
        | "available"
        | "not-available"
        | "downloaded"
        | "error"
        | "unsupported";
      message?: string;
    }) => void,
  ) => {
    const listener = (_: unknown, data: unknown) =>
      callback(data as Parameters<typeof callback>[0]);
    ipcRenderer.on("update-status", listener);
    return () => {
      ipcRenderer.removeListener("update-status", listener);
    };
  },
};

contextBridge.exposeInMainWorld("backend", backend);
