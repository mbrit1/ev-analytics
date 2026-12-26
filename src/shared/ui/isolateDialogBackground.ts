interface BackgroundSnapshot {
  overflow: string;
  paddingRight: string;
  siblings: Map<HTMLElement, { inert: boolean; attribute: string | null }>;
  portals: Map<HTMLElement, HTMLElement | null>;
  reservations: number;
}

let background: BackgroundSnapshot | undefined;

function restoreElement(element: HTMLElement, { inert, attribute }: { inert: boolean; attribute: string | null }) {
  element.inert = inert;
  if (attribute === null) element.removeAttribute('inert');
  else element.setAttribute('inert', attribute);
}

function isolateSiblings(snapshot: BackgroundSnapshot) {
  const active = Array.from(snapshot.portals.keys()).at(-1);
  for (const element of Array.from(document.body.children)) {
    if (!(element instanceof HTMLElement)) continue;
    const previous = snapshot.siblings.get(element);
    if (element === active) {
      if (previous) restoreElement(element, previous);
      snapshot.siblings.delete(element);
    } else if (!previous) {
      snapshot.siblings.set(element, { inert: element.inert, attribute: element.getAttribute('inert') });
      element.inert = true;
      element.setAttribute('inert', '');
    }
  }
}

function releaseBackground(snapshot: BackgroundSnapshot): boolean {
  if (snapshot.portals.size || snapshot.reservations) {
    isolateSiblings(snapshot);
    return false;
  }
  background = undefined;
  document.body.style.overflow = snapshot.overflow;
  if (document.body.style.paddingRight !== snapshot.paddingRight) {
    document.body.style.paddingRight = snapshot.paddingRight;
  }
  for (const [element, previous] of snapshot.siblings) restoreElement(element, previous);
  return true;
}

/** Shares the existing lock when one dialog replaces another in the same commit. */
export function isolateDialogBackground(portal: HTMLElement, opener: HTMLElement | null, reserveScrollbar: boolean) {
  if (!background) {
    const { overflow, paddingRight } = document.body.style;
    background = { overflow, paddingRight, siblings: new Map(), portals: new Map(), reservations: 0 };
    if (reserveScrollbar && document.documentElement.clientWidth > 0) {
      const scrollbarWidth = window.innerWidth - document.documentElement.clientWidth;
      if (scrollbarWidth > 0) {
        const padding = window.getComputedStyle(document.body).paddingRight;
        document.body.style.paddingRight = `calc(${padding} + ${scrollbarWidth}px)`;
      }
    }
    document.body.style.overflow = 'hidden';
  }
  const snapshot = background;
  const previousOpener = Array.from(snapshot.portals.values()).at(-1) ?? null;
  const originalOpener = opener && opener !== document.body ? opener : previousOpener;
  snapshot.portals.set(portal, originalOpener);
  isolateSiblings(snapshot);

  return {
    originalOpener,
    release: () => {
      snapshot.portals.delete(portal);
      // A sheet may reuse this detached portal the next time it opens.
      const previous = snapshot.siblings.get(portal);
      if (previous) restoreElement(portal, previous);
      snapshot.siblings.delete(portal);
      return releaseBackground(snapshot);
    },
  };
}

/** Keeps an existing dialog lock through the commit that settles a queued tariff action. */
export function retainDialogBackground(): (() => void) | undefined {
  const snapshot = background;
  if (!snapshot) return;
  snapshot.reservations += 1;
  return () => {
    snapshot.reservations -= 1;
    releaseBackground(snapshot);
  };
}
