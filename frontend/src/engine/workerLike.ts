/** The narrow slice of `Worker` this module calls directly. A real `Worker` satisfies this structurally; tests inject a fake that can also drive the raw `message` channel. */
export interface WorkerLike {
  addEventListener(type: string, listener: (event: MessageEvent) => void): void;
  removeEventListener(type: string, listener: (event: MessageEvent) => void): void;
  terminate(): void;
}
