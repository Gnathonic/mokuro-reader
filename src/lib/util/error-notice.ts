/**
 * Notices about background work (uploads, downloads, imports). The snackbar has
 * one slot, so a failure holds it long enough to be read and the success notices
 * of the same run wait it out. The task list is no substitute: it is folded
 * unless the user opens it.
 */
import { showSnackbar } from './snackbar';

const ERROR_NOTICE_MS = 10_000;
let errorNoticeUntil = 0;

/** Something the user is waiting for failed: say why, and keep it up. */
export function showErrorNotice(message: string): void {
  errorNoticeUntil = Date.now() + ERROR_NOTICE_MS;
  showSnackbar(message, ERROR_NOTICE_MS);
}

/** A background success: yields to a failure that is still showing. */
export function showBackgroundNotice(message: string): void {
  if (Date.now() < errorNoticeUntil) return;
  showSnackbar(message);
}
