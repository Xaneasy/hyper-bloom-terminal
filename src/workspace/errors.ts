/**
 * `new Error(message, { cause })`, which the tsconfig's ES2020 lib doesn't type yet. Keeps the
 * original error reachable for debugging while the message stays fit for the UI.
 */
export function errorWithCause(message: string, cause: unknown): Error {
  const error = new Error(message);
  Object.defineProperty(error, "cause", { value: cause, writable: true, configurable: true });
  return error;
}
