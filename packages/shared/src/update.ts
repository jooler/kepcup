import { z } from 'zod';

/**
 * Distribution channels whose updates the platform owns (docs/dev/06-release.md
 * 「各渠道的更新方式」): Microsoft Store (MSIX), Mac App Store, Flatpak and
 * Snap. There electron-updater must never run — it cannot replace a
 * store-signed, read-only or sandboxed install — and the renderer hides every
 * in-app update entry. Shared so the main process and the preload/renderer
 * agree on the wire value of `platform.info().updateChannel`.
 */
export const externalUpdateChannelSchema = z.enum([
  'microsoft-store',
  'mac-app-store',
  'flatpak',
  'snap',
]);
export type ExternalUpdateChannel = z.infer<typeof externalUpdateChannelSchema>;

/**
 * Auto-update status contract between the MAIN process and the RENDERER
 * (P13 任务 2). This is an ipcRenderer channel (`update:status`), not a core
 * RPC event: electron-updater lives in the main process, the core only feeds
 * the in-flight-run gate. Consumed by the P13-B update UI; the payload schema
 * lives here so both sides share one type.
 */
export const updateStatusPhaseSchema = z.enum([
  /** No update flow in progress (or checks are disabled). */
  'idle',
  /** Checking the feed for a newer version. */
  'checking',
  /** A newer version was found and is downloading in the background. */
  'downloading',
  /**
   * A newer version was found, but the user skipped it earlier (「取消更新」).
   * The scheduled/auto flow stays silent for this version; the manual check in
   * settings surfaces it so the user can still start a download by hand.
   */
  'available-skipped',
  /** Download finished; in-flight executions exist — waiting for them to drain. */
  'waiting-runs',
  /**
   * Download finished but executions did not drain within the wait budget.
   * The UI must now ask the user: keep waiting, or confirm an interrupt
   * (update.cancelActive) and install. Nothing installs automatically here.
   */
  'awaiting-user',
  /** Download finished and nothing is executing — restart installs the update. */
  'ready-to-install',
  /** quitAndInstall was invoked; the app is going down. */
  'installing',
  /** Feed unreachable or the updater errored (logged; silent for the user). */
  'error',
]);
export type UpdateStatusPhase = z.infer<typeof updateStatusPhaseSchema>;

export const updateStatusPayloadSchema = z.object({
  phase: updateStatusPhaseSchema,
  /** New version string once known (downloaded or in progress). */
  version: z.string().optional(),
  /** Download completion 0–100 while `downloading` (drives the progress copy). */
  percent: z.number().min(0).max(100).optional(),
  /** Number of in-flight executions while waiting (drives the UI copy). */
  activeRuns: z.number().int().nonnegative().optional(),
  /** Human-readable detail for 'error'; already localized for display. */
  message: z.string().optional(),
});
export type UpdateStatusPayload = z.infer<typeof updateStatusPayloadSchema>;
