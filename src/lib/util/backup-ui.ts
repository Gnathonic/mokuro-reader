import { progressTrackerStore } from './progress-tracker';
import { showBackgroundNotice, showErrorNotice } from './error-notice';

export interface BackupUiBridge {
  addProgress(processId: string, description: string, status: string, progress: number): void;
  updateProgress(processId: string, status: string, progress: number): void;
  removeProgress(processId: string): void;
  notify(message: string): void;
  /** A failure notice: shown longer, and not overwritten by the success notices of a run. */
  notifyError?(message: string): void;
}

let uiBridge: BackupUiBridge = {
  addProgress: (processId, description, status, progress) => {
    progressTrackerStore.addProcess({ id: processId, description, status, progress });
  },
  updateProgress: (processId, status, progress) => {
    progressTrackerStore.updateProcess(processId, { status, progress });
  },
  removeProgress: (processId) => {
    progressTrackerStore.removeProcess(processId);
  },
  // With several uploads in flight, the next "Backed up X" would wipe a failure
  // out after a moment. Successes yield.
  notify: showBackgroundNotice,
  notifyError: showErrorNotice
};

export function getBackupUiBridge(): BackupUiBridge {
  return uiBridge;
}

export function setBackupUiBridge(nextBridge: BackupUiBridge): void {
  uiBridge = nextBridge;
}
