/** Fullscreen is optional, including when the Mobile profile requests it on reader mount. */
export async function toggleFullScreen() {
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen?.();
    } else {
      // iPhone can lack the method entirely, so a promise rejection handler alone won't help.
      await document.documentElement.requestFullscreen?.();
    }
  } catch (error) {
    // Browsers can deny fullscreen, e.g. when opening a book without a user gesture.
    console.debug('Could not toggle fullscreen:', error);
  }
}
