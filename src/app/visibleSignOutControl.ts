/** Each layout has its own sign-out control, and the layout can change while a dialog is open. */
export function visibleSignOutControl(fallback: HTMLElement): HTMLElement {
  const controls = Array.from(document.querySelectorAll<HTMLElement>('[data-sign-out]'))
  return controls.find(control => control.getClientRects().length > 0) ?? fallback
}
