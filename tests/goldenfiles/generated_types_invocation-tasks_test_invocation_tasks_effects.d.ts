/**
 * Host effects. The host records which exported call's component-model task makes each call.
 */
declare module 'test:invocation-tasks/effects' {
  export function note(label: string): void;
  export function effect(label: string, delayMs: number): Promise<void>;
  /**
   * Keeps the stream and reads it only after the next exported call returns.
   */
  export function handOver(label: string, s: AsyncIterable<number>): Promise<void>;
}
