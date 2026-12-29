declare module 'invocation-tasks' {
  /**
   * Starts promise jobs, a microtask, a nextTick callback and a timer, awaits host effects in
   * five rounds, and returns its name.
   */
  export function background(name: string, delayMs: number): Promise<string>;
  /**
   * Awaits a promise that `send-signal` resolves.
   */
  export function waitForSignal(name: string): Promise<string>;
  /**
   * Returns with a background reaction waiting for `send-signal`.
   */
  export function park(name: string): Promise<string>;
  /**
   * Leaves an unreachable reaction cycle that must not retain the call's task.
   */
  export function discardReaction(name: string): Promise<string>;
  /**
   * Queues the parked framework callback without settling a promise.
   */
  export function resumeFramework(): void;
  /**
   * Resolves the promise `wait-for-signal` awaits after a host effect.
   */
  export function sendSignal(name: string, delayMs: number): Promise<string>;
  /**
   * Sets a timer that records after `delay-ms` and returns at once.
   */
  export function startTimer(name: string, delayMs: number): Promise<string>;
  /**
   * Records and returns at once.
   */
  export function quick(name: string): Promise<string>;
  /**
   * Starts a throwing microtask and a throwing timer, then work that must still run.
   */
  export function throwing(name: string, delayMs: number): Promise<string>;
  /**
   * Records, then sets a timer that records and resolves the promise `wait-for-signal` awaits, and
   * returns at once.
   */
  export function syncTimer(name: string, delayMs: number): void;
  /**
   * Records, then sets a timer that hands a stream of 1, 2, 3 over to the host, and returns at
   * once.
   */
  export function syncHandOver(name: string, delayMs: number): void;
  /**
   * Sets the test context store to `value`, awaits host effects, and records what it reads.
   */
  export function contextFlow(name: string, value: number, delayMs: number): Promise<string>;
  /**
   * An interface whose exports drain their work before they return (`--drain-before-return`).
   */
  export namespace drained {
    /**
     * Sets a timer that records after `delay-ms` and returns at once.
     */
    export function startTimer(name: string, delayMs: number): Promise<string>;
  }
}
