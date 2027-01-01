/**
 * Keyboard-aware viewport variables for bottom sheets.
 *
 * iOS (Capacitor and Safari) overlays the keyboard on fixed-position
 * sheets without shrinking dvh, so a sheet anchored to the bottom ends
 * up hidden behind the keyboard. We publish two CSS variables:
 *   --pf-keyboard-inset  px of layout viewport covered by the keyboard
 *   --pf-vvh             visible (visual) viewport height in px
 * Sheet overlays pad their bottom by the inset and sheets cap their
 * height to the visible viewport, keeping focused inputs and submit
 * buttons reachable. Native keyboard events (native.ts) can raise the
 * inset further via setKeyboardInset when visualViewport under-reports.
 */
let nativeInset = 0;

export function keyboardInsetFromViewport(
  innerHeight: number,
  visualHeight: number,
  visualOffsetTop: number,
): number {
  return Math.max(0, Math.round(innerHeight - visualHeight - visualOffsetTop));
}

function apply(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const vv = window.visualViewport;
  const vvInset = vv
    ? keyboardInsetFromViewport(window.innerHeight, vv.height, vv.offsetTop)
    : 0;
  const inset = Math.max(vvInset, nativeInset);
  const visible = vv ? vv.height : window.innerHeight - inset;
  const root = document.documentElement.style;
  root.setProperty('--pf-keyboard-inset', `${inset}px`);
  root.setProperty('--pf-vvh', `${Math.max(0, Math.round(visible))}px`);
}

/** Called from Capacitor Keyboard events with the native keyboard height. */
export function setKeyboardInset(px: number): void {
  nativeInset = Math.max(0, Math.round(px));
  apply();
}

let initialized = false;
export function initKeyboardViewport(): void {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;
  apply();
  window.visualViewport?.addEventListener('resize', apply);
  window.visualViewport?.addEventListener('scroll', apply);
  window.addEventListener('resize', apply);
  window.addEventListener('orientationchange', apply);
  // Keep the focused field visible inside scrollable sheets once the
  // keyboard has animated in.
  document.addEventListener('focusin', (event) => {
    const target = event.target as HTMLElement | null;
    if (!target || !/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
    window.setTimeout(() => {
      target.scrollIntoView({block: 'center', behavior: 'smooth'});
    }, 320);
  });
}
