// Opt-in hedged multi-RPC read fallback (SOLANA_BACKUP_RPC_URL + RPC_HEDGE_DELAY_MS).
// Disabled by default (delayMs = 0) with zero overhead when unset.

import { AsyncLocalStorage } from "node:async_hooks";

const rpcSignalStore = new AsyncLocalStorage<AbortSignal>();

export function parseHedgeConfig(
  env: Record<string, string | undefined> = process.env,
): { backupRpcUrl: string | null; delayMs: number } {
  const rawUrl = env.SOLANA_BACKUP_RPC_URL?.trim() || "";
  const rawDelay = env.RPC_HEDGE_DELAY_MS?.trim();
  const parsed = rawDelay ? Number(rawDelay) : 0;
  const delayMs = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
  if (!rawUrl || delayMs <= 0) return { backupRpcUrl: null, delayMs: 0 };
  return { backupRpcUrl: rawUrl, delayMs };
}

export function runWithRpcSignal<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  return rpcSignalStore.run(signal, fn);
}

export function createAbortableFetch(): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const signal = rpcSignalStore.getStore();
    if (!signal) return fetch(input, init);
    const combined = init?.signal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([init.signal, signal])
      : signal;
    return fetch(input, { ...init, signal: combined });
  }) as typeof fetch;
}

/**
 * Race `primary` against an opt-in `backup` fired after `delayMs` if primary is
 * still pending (or immediately if primary rejects or returns an invalid result).
 * Settles with the first valid response and aborts the slower request.
 */
export function hedgedRead<T>(
  primary: (signal: AbortSignal) => Promise<T>,
  backup: (signal: AbortSignal) => Promise<T>,
  delayMs: number,
  isValid?: (value: T) => boolean,
): Promise<T> {
  if (!(Number.isFinite(delayMs) && delayMs > 0)) {
    return primary(new AbortController().signal);
  }

  return new Promise<T>((resolve, reject) => {
    const primaryAbort = new AbortController();
    const backupAbort = new AbortController();
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let backupStarted = false;

    let primaryDone = false;
    let backupDone = false;
    let fallbackResult: { hasValue: boolean; value?: T } = { hasValue: false };
    let primaryError: unknown;
    let hasPrimaryError = false;
    let backupError: unknown;

    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const finishResolve = (value: T, winner: "primary" | "backup") => {
      if (settled) return;
      settled = true;
      clearTimer();
      if (winner === "primary") backupAbort.abort();
      else primaryAbort.abort();
      resolve(value);
    };

    const maybeFinishBothDone = () => {
      if (settled || !primaryDone || !backupDone) return;
      settled = true;
      clearTimer();
      if (fallbackResult.hasValue) {
        resolve(fallbackResult.value as T);
      } else {
        reject(hasPrimaryError ? primaryError : backupError);
      }
    };

    const startBackup = () => {
      if (settled || backupStarted) return;
      backupStarted = true;
      clearTimer();
      Promise.resolve()
        .then(() => backup(backupAbort.signal))
        .then(
          (value) => {
            backupDone = true;
            if (settled) return;
            if (!isValid || isValid(value)) {
              finishResolve(value, "backup");
              return;
            }
            if (!fallbackResult.hasValue) fallbackResult = { hasValue: true, value };
            maybeFinishBothDone();
          },
          (err) => {
            backupDone = true;
            backupError = err;
            maybeFinishBothDone();
          },
        );
    };

    timer = setTimeout(startBackup, delayMs);

    Promise.resolve()
      .then(() => primary(primaryAbort.signal))
      .then(
        (value) => {
          primaryDone = true;
          if (settled) return;
          if (!isValid || isValid(value)) {
            finishResolve(value, "primary");
            return;
          }
          fallbackResult = { hasValue: true, value };
          if (!backupStarted) startBackup();
          else maybeFinishBothDone();
        },
        (err) => {
          primaryDone = true;
          primaryError = err;
          hasPrimaryError = true;
          if (settled) return;
          if (!backupStarted) startBackup();
          else maybeFinishBothDone();
        },
      );
  });
}
