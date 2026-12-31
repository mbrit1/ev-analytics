import { useEffect, useRef } from 'react';
import { SIGN_OUT_STOPPED_NOTE } from './signOutStoppedText';

/** Says that a save stopped sign-out, and scrolls itself into view. */
export function SignOutStoppedNote(): React.ReactElement {
  const ref = useRef<HTMLParagraphElement>(null);

  // The driver is usually at the save button, far below the messages. Without
  // scrolling, the sign-out dialog would seem to close for no reason.
  useEffect(() => {
    ref.current?.scrollIntoView?.({ block: 'center' });
  }, []);

  return <p ref={ref} role="alert" className="text-sm font-medium text-primary">{SIGN_OUT_STOPPED_NOTE}</p>;
}
