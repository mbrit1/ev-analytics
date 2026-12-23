import type { MouseEvent } from 'react';

/** Whether a click follows a link in place, not in a new tab, window or download. */
export function isOrdinaryLinkActivation(event: MouseEvent<HTMLAnchorElement>): boolean {
  const anchor = event.currentTarget;
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
    && !anchor.download && (!anchor.target || anchor.target === '_self');
}
