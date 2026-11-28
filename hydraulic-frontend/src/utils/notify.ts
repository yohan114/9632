export type NotifyKind = 'ok' | 'err' | 'warn' | 'info';

type ToastFn = (message: string, kind?: NotifyKind) => void;

let hostToastFn: ToastFn | null = null;

export function registerHostToast(fn: ToastFn | null): void {
  hostToastFn = fn;
}

/**
 * Unified notification helper for Hydraulic Hose Shop inside WorkshopOne.
 * Always delegates to WorkshopOne's native toast() banner — never uses blocking alert().
 */
export function notify(message: string, kind?: NotifyKind): void {
  const text = String(message || '').trim();
  if (!text) return;

  const inferred: NotifyKind = kind || (
    /^(error|failed|could not|unable|please |invalid|missing|not authorized|forbidden)/i.test(text)
      ? 'err'
      : 'ok'
  );

  if (hostToastFn) {
    hostToastFn(text, inferred);
    return;
  }
  const win = typeof window !== 'undefined' ? (window as any) : null;
  if (win && typeof win.toast === 'function') {
    win.toast(text, inferred);
    return;
  }
  if (inferred === 'err') {
    console.error('[Hydraulic]', text);
  } else {
    console.info('[Hydraulic]', text);
  }
}
