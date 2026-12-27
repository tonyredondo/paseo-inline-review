type Timer = ReturnType<typeof setTimeout>;

/** Compare the entire previous snapshot, including edits in the middle.
 * Slice equality lets the engine use its bulk string comparison for long replies. */
export function hasTextPrefix(text: string, previous: string): boolean {
  return text.slice(0, previous.length) === previous;
}

/**
 * Keep a small, long-lived part of an incoming snapshot. A slice can pin
 * the entire original string in V8. Adding a disposable delimiter before
 * slicing again lets the engine back this range with its own short string.
 */
export function detachSnapshotRange(value: string): string {
  return (value + "\n").slice(0, -1);
}

export function createStreamingTextCoalescer({
  publish,
  delayMs = 50,
  schedule = (callback, delay) => setTimeout(callback, delay),
  cancel = (timer) => clearTimeout(timer),
}: {
  publish(text: string): void;
  delayMs?: number;
  schedule?: (callback: () => void, delay: number) => Timer;
  cancel?: (timer: Timer) => void;
}) {
  let latest = "";
  let timer: Timer | null = null;
  let disposed = false;

  return {
    update(text: string, complete: boolean): void {
      if (disposed) return;
      latest = text;
      if (complete) {
        if (timer) cancel(timer);
        timer = null;
        publish(text);
        return;
      }
      if (timer) return;
      timer = schedule(() => {
        timer = null;
        if (!disposed) publish(latest);
      }, delayMs);
    },
    dispose(): void {
      disposed = true;
      if (timer) cancel(timer);
      timer = null;
    },
  };
}
