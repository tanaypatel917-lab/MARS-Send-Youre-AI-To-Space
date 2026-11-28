/** Ask the renderer to close before tearing down connections it may still need. */
export function createQuitGuard(options: {
  window(): { isDestroyed(): boolean; close(): void } | undefined;
  shutdown(): Promise<void>;
  quit(): void;
  onShutdown(): void;
}) {
  let stopping = false;
  return (event: { preventDefault(): void }) => {
    event.preventDefault();
    if (stopping) return;
    const window = options.window();
    if (window && !window.isDestroyed()) {
      // beforeunload can cancel this. In that case retain the live desktop.
      window.close();
      return;
    }
    stopping = true;
    options.onShutdown();
    void options
      .shutdown()
      .catch(() => {})
      .finally(options.quit);
  };
}
