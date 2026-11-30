/** Isolates content outside a dialog portal and returns a cleanup restoring prior state. */
export function isolateDialogBackground(portalElement: HTMLElement): () => void {
  const bodyOverflow = document.body.style.overflow;
  const priorSiblings = Array.from(document.body.children)
    .filter((child): child is HTMLElement => child !== portalElement)
    .map((element) => ({
      element,
      inert: element.inert,
      hadInertAttribute: element.hasAttribute('inert'),
      inertAttribute: element.getAttribute('inert'),
    }));
  priorSiblings.forEach(({ element }) => {
    element.inert = true;
    element.setAttribute('inert', '');
  });
  document.body.style.overflow = 'hidden';

  return () => {
    document.body.style.overflow = bodyOverflow;
    priorSiblings.forEach(({ element, inert, hadInertAttribute, inertAttribute }) => {
      element.inert = inert;
      if (hadInertAttribute) {
        element.setAttribute('inert', inertAttribute ?? '');
      } else {
        element.removeAttribute('inert');
      }
    });
  };
}
