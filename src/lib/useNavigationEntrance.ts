import { useLayoutEffect, useRef } from 'react';

const reducedMotion = '(prefers-reduced-motion: reduce)';

/** Animate the existing panel only after navigation, without keying its subtree. */
export function useNavigationEntrance<T extends HTMLElement>(destination: string) {
  const panel = useRef<T>(null);
  const previous = useRef(destination);

  useLayoutEffect(() => {
    if (destination === previous.current) return;
    previous.current = destination;
    const element = panel.current;
    const preference = window.matchMedia(reducedMotion);
    if (!element?.animate || preference.matches) return;

    // Leave fixed dialogs, scroll position and keyboard focus in their original
    // coordinate system. Move the small navigation indicators instead.
    const animation = element.animate([{ opacity: 0.82 }, { opacity: 1 }], {
      duration: 180,
      easing: 'cubic-bezier(.22,.7,.25,1)',
    });
    animation.id = 'pf-navigation-entrance';
    const stopForReducedMotion = () => { if (preference.matches) animation.cancel(); };
    preference.addEventListener('change', stopForReducedMotion);
    return () => {
      preference.removeEventListener('change', stopForReducedMotion);
      animation.cancel();
    };
  }, [destination]);

  return panel;
}

export function scrollToWorkspaceControl(target: HTMLElement | null) {
  target?.scrollIntoView({
    block: 'start',
    behavior: window.matchMedia(reducedMotion).matches ? 'instant' : 'smooth',
  });
}
