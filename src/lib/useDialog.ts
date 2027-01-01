import { useEffect, useRef } from 'react';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Accessibility behavior for modal dialogs/sheets: moves focus into the
 * dialog on open, keeps Tab inside it, closes on Escape, and restores
 * focus to the opener on close. Attach the returned ref to the dialog
 * element (role="dialog"). Pass `enabled=false` while a destructive
 * action is in flight so Escape cannot dismiss mid-operation.
 */
export function useDialog<T extends HTMLElement = HTMLDivElement>(
  onClose: () => void,
  enabled = true,
  active = true
) {
  const ref = useRef<T | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  useEffect(() => {
    if (!active) return;
    const node = ref.current;
    if (!node) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const focusables = () =>
      Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => el.offsetParent !== null || el === document.activeElement
      );
    // Prefer the first form field; otherwise the first control.
    // Auto-focus only for fine pointers (mouse/keyboard): on touch it would
    // pop the keyboard open before the user has seen the sheet.
    if (window.matchMedia?.('(pointer: fine)').matches) {
      const initial =
        node.querySelector<HTMLElement>('input:not([disabled]), textarea:not([disabled]), select:not([disabled])') ??
        focusables()[0];
      initial?.focus({ preventScroll: true });
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (enabledRef.current) {
          event.preventDefault();
          event.stopPropagation();
          closeRef.current();
        }
        return;
      }
      if (event.key !== 'Tab') return;
      const items = focusables();
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      previouslyFocused?.focus?.({ preventScroll: true });
    };
    // Re-run when the dialog opens; onClose/enabled are read through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  return ref;
}
