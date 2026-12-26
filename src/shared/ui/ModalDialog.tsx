import { useEffect, useEffectEvent, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { isolateDialogBackground } from './isolateDialogBackground';

/** Props for {@link ModalDialog}. */
export interface ModalDialogProps {
  /** ID of the heading among the children. It names the dialog. */
  headingId: string;
  /** ID of the text among the children that states the consequence. It is announced on opening. */
  descriptionId: string;
  /** The safe action, which takes focus on opening. If it is missing or disabled, the panel does. */
  initialFocusRef: RefObject<HTMLElement | null>;
  /** Called on Escape. Pass it only while dismissing is allowed. */
  onDismiss?: () => void;
  /**
   * Names the element that gets focus after closing. It is read only then, once
   * the page is reachable again. Return `null` to place focus yourself. Without
   * this function, or if its element has left the page, focus returns to the
   * element that had it on opening. Pass it if that element can disappear.
   * It receives that element, which may have left the page by then.
   *
   * The function of the last render with the dialog open is used. Read a ref for
   * anything that changes in the update that closes the dialog.
   */
  returnFocus?: (opener: HTMLElement | null) => HTMLElement | null;
  /** `bottom-sheet` sits above the mobile dock and is centered on wide screens. */
  placement?: keyof typeof PLACEMENTS;
  /** Width and surface of the panel. */
  panelClassName: string;
  /** Heading, body, errors and actions. */
  children: ReactNode;
}

const PLACEMENTS = {
  center: {
    scrimClassName: 'fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4',
    sizeClassName: 'max-h-[calc(100dvh-2rem)]',
    focusOptions: {},
  },
  'bottom-sheet': {
    scrimClassName: 'fixed inset-0 z-[100] flex items-end justify-center bg-black/45 px-[12px] pt-[max(12px,env(safe-area-inset-top))] pb-[var(--mobile-content-clearance-dock-only)] md:items-center md:p-[24px]',
    sizeClassName: 'max-h-full',
    // Its actions are always visible, so opening and closing must not scroll the sheet or the page.
    focusOptions: { preventScroll: true },
  },
};

const TAB_STOPS = ':is(a[href], button, input, select, textarea, [tabindex="0"]):not(:disabled)';

/**
 * Owns how one modal dialog opens, holds focus, reacts to the keyboard and
 * closes. The caller renders all content and mounts it only while it is open.
 * Only one may be open at a time. This is not enforced.
 */
export function ModalDialog({
  headingId,
  descriptionId,
  initialFocusRef,
  onDismiss,
  returnFocus,
  placement = 'center',
  panelClassName,
  children,
}: ModalDialogProps) {
  const [portalElement] = useState(() => document.createElement('div'));
  const panelRef = useRef<HTMLDivElement>(null);
  const { scrimClassName, sizeClassName, focusOptions } = PLACEMENTS[placement];

  const focusFirst = useEffectEvent(() => {
    initialFocusRef.current?.focus(focusOptions);
    if (!panelRef.current?.contains(document.activeElement)) panelRef.current?.focus(focusOptions);
  });

  const focusAfterClosing = useEffectEvent((opener: HTMLElement | null) => {
    const target = returnFocus ? returnFocus(opener) : opener;
    if (!target) return;
    const destination = target.isConnected ? target : opener;
    destination?.focus(focusOptions);
  });

  // Not a layout effect: closing must wait until the page is up to date, because the
  // same update may enable the control that gets focus. When one dialog replaces
  // another, React still runs all cleanups before the new one opens.
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.body.appendChild(portalElement);
    const restoreBackground = isolateDialogBackground(portalElement);
    focusFirst();

    return () => {
      restoreBackground();
      portalElement.remove();
      focusAfterClosing(opener);
    };
  }, [portalElement]);

  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      // The listener captures, so this keeps the Escape handlers of the page quiet.
      event.stopPropagation();
      onDismiss?.();
      return;
    }
    const panelElement = panelRef.current;
    if (event.key !== 'Tab' || !panelElement) return;

    // Every step is explicit: the browser may skip buttons or leave the page after the last one.
    event.preventDefault();
    const stops = Array.from(panelElement.querySelectorAll<HTMLElement>(TAB_STOPS));
    const current = stops.findIndex((stop) => stop === document.activeElement);
    const next = event.shiftKey ? stops.at(current === -1 ? -1 : current - 1) : stops[current + 1] ?? stops[0];
    (next ?? panelElement).focus();
  });

  useEffect(() => {
    // On the document, because a click on the scrim moves focus out of the panel.
    const listener = (event: KeyboardEvent) => handleKeyDown(event);
    document.addEventListener('keydown', listener, true);
    return () => document.removeEventListener('keydown', listener, true);
  }, []);

  useEffect(() => {
    const panelElement = panelRef.current;
    if (!panelElement) return;
    // Observed rather than checked on render, because parts of the content can update on their own.
    const observer = new MutationObserver(() => {
      const focused = document.activeElement;
      if (!panelElement.contains(focused) || focused?.matches(':disabled')) panelElement.focus();
    });
    observer.observe(panelElement, { subtree: true, childList: true, attributeFilter: ['disabled'] });
    return () => observer.disconnect();
  }, []);

  return createPortal(
    <div className={scrimClassName} role="presentation">
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        aria-describedby={descriptionId}
        className={`w-full overflow-y-auto overscroll-contain ${sizeClassName} ${panelClassName}`}
      >
        {children}
      </div>
    </div>,
    portalElement,
  );
}
