import { useEffect, useEffectEvent, useLayoutEffect, useRef } from 'react';
import { isolateDialogBackground } from './isolateDialogBackground';

interface DialogPortalOptions {
  portal: HTMLElement;
  open?: boolean;
  reserveScrollbar?: boolean;
  focusOnOpen: () => void;
  focusOnClose: (opener: HTMLElement | null, originalOpener: HTMLElement | null) => void;
}

/** Acquires isolation before the outgoing dialog's passive cleanup can release it. */
export function useDialogPortal({
  portal, open = true, reserveScrollbar = false, focusOnOpen, focusOnClose,
}: DialogPortalOptions) {
  const lifecycle = useRef<{ close: () => void; generation: number } | null>(null);
  const onOpen = useEffectEvent(focusOnOpen);
  const onClose = useEffectEvent(focusOnClose);

  useLayoutEffect(() => {
    if (!open) return;
    if (lifecycle.current) {
      lifecycle.current.generation += 1;
      return;
    }
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.body.appendChild(portal);
    const { originalOpener, release } = isolateDialogBackground(portal, opener, reserveScrollbar);
    lifecycle.current = {
      generation: 0,
      close: () => {
        portal.remove();
        lifecycle.current = null;
        if (release()) onClose(opener, originalOpener);
      },
    };
    onOpen();
  }, [open, portal, reserveScrollbar]);

  useEffect(() => {
    if (!open) return;
    return () => {
      const active = lifecycle.current;
      if (!active) return;

      // A real unmount removes the portal content before passive cleanup.
      // Strict Mode replays effects with the same content still mounted.
      if (!portal.hasChildNodes()) {
        active.close();
        return;
      }
      const generation = active.generation;
      queueMicrotask(() => {
        if (lifecycle.current === active && active.generation === generation) active.close();
      });
    };
  }, [open, portal]);
}
