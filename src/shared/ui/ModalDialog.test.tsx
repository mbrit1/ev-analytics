import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModalDialog, type ModalDialogProps } from './ModalDialog';

type ConfirmationProps = Partial<Pick<ModalDialogProps, 'onDismiss' | 'returnFocus' | 'placement'>> & {
  isPending?: boolean;
  children?: ReactNode;
};

/** A typical caller: it owns the text and both actions, and the safe action comes first. */
function Confirmation({ isPending = false, children, ...dialogProps }: ConfirmationProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <ModalDialog
      headingId="confirmation-heading"
      descriptionId="confirmation-description"
      initialFocusRef={cancelRef}
      panelClassName="max-w-md"
      {...dialogProps}
    >
      <h2 id="confirmation-heading">Delete tariff</h2>
      <p id="confirmation-description">This removes all scheduled changes.</p>
      {children}
      <button ref={cancelRef} type="button" disabled={isPending}>Cancel</button>
      <button type="button" disabled={isPending}>Delete</button>
    </ModalDialog>
  );
}

/**
 * Test suite for the shared lifecycle of one modal dialog.
 *
 * Verifies what every confirmation relies on: page isolation, focus on opening,
 * while open and after closing, and keyboard handling.
 */
describe('ModalDialog', () => {
  let page: HTMLElement;
  let opener: HTMLButtonElement;

  beforeEach(() => {
    page = document.createElement('main');
    opener = document.createElement('button');
    page.append(opener);
    document.body.append(page);
    opener.focus();
  });

  afterEach(() => {
    page.remove();
    document.body.removeAttribute('style');
  });

  it('is a modal dialog named and described by the content of the caller', () => {
    // Arrange and Act: Open the dialog.
    render(<Confirmation />);

    // Assert: Assistive technology gets the heading and the consequence.
    const dialog = screen.getByRole('dialog', { name: 'Delete tariff' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAccessibleDescription('This removes all scheduled changes.');
  });

  it('makes the page unavailable while open and restores its exact state after closing', () => {
    // Arrange: One part of the page is already inert, and the body has its own overflow.
    const inertPart = document.createElement('aside');
    inertPart.setAttribute('inert', '');
    document.body.append(inertPart);
    document.body.style.overflow = 'scroll';

    // Act: Open the dialog.
    const { unmount } = render(<Confirmation />);

    // Assert: Everything beside the dialog is inert and the page cannot scroll.
    const dialog = screen.getByRole('dialog');
    expect(page).toHaveAttribute('inert');
    expect(page).not.toContainElement(dialog);
    expect(dialog.closest('[inert]')).toBeNull();
    expect(document.body.style.overflow).toBe('hidden');

    // Act: Close it.
    unmount();

    // Assert: The dialog is gone and the page is as it was before.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(page).not.toHaveAttribute('inert');
    expect(inertPart).toHaveAttribute('inert');
    expect(document.body.style.overflow).toBe('scroll');
    inertPart.remove();
  });

  it('opens with focus on the safe action', () => {
    // Arrange and Act: Open the dialog from the page.
    render(<Confirmation />);

    // Assert: Enter would not delete anything.
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  });

  it('opens with focus on the panel while the safe action is disabled', () => {
    // Arrange and Act: Open the dialog while an action already runs.
    render(<Confirmation isPending />);

    // Assert: Focus has left the page.
    expect(screen.getByRole('dialog')).toHaveFocus();
  });

  it('opens with focus on the panel when there is no safe action', () => {
    // Arrange and Act: Open a dialog that only shows progress.
    render(
      <ModalDialog
        headingId="progress-heading"
        descriptionId="progress-description"
        initialFocusRef={{ current: null }}
        panelClassName="max-w-md"
      >
        <h2 id="progress-heading">Signing out</h2>
        <p id="progress-description">Please wait.</p>
      </ModalDialog>,
    );

    // Assert: Focus has left the page.
    expect(screen.getByRole('dialog')).toHaveFocus();
  });

  it('returns focus to the element that opened it', () => {
    // Arrange: Open the dialog from the page.
    const { unmount } = render(<Confirmation />);

    // Act: Close it.
    unmount();

    // Assert: The driver continues where they left off.
    expect(opener).toHaveFocus();
  });

  it('returns focus to the element the caller names at closing time, once the page is reachable', () => {
    // Arrange: The caller changes its answer while the dialog is open.
    const target = document.createElement('button');
    page.append(target);
    const pageWasInert: boolean[] = [];
    const { rerender, unmount } = render(<Confirmation returnFocus={() => opener} />);
    rerender(
      <Confirmation
        returnFocus={() => {
          pageWasInert.push(page.hasAttribute('inert'));
          return target;
        }}
      />,
    );

    // Act: Close the dialog.
    unmount();

    // Assert: The latest answer counts, and it was asked for once.
    expect(target).toHaveFocus();
    expect(pageWasInert).toEqual([false]);
  });

  it('tells the caller which element opened it, also after that element has left the page', () => {
    // Arrange: The caller names another element once the opener is gone.
    const fallback = document.createElement('button');
    page.append(fallback);
    const returnFocus = vi.fn((element: HTMLElement | null) => (element?.isConnected ? element : fallback));
    const { unmount } = render(<Confirmation returnFocus={returnFocus} />);
    opener.remove();

    // Act: Close the dialog.
    unmount();

    // Assert: The caller could decide.
    expect(returnFocus).toHaveBeenCalledExactlyOnceWith(opener, opener);
    expect(fallback).toHaveFocus();
  });

  it('leaves focus to the caller when the caller returns null', () => {
    // Arrange: Watch whether focus passes through the opener on its way.
    const onOpenerFocus = vi.fn();
    const { unmount } = render(<Confirmation returnFocus={() => null} />);
    opener.addEventListener('focus', onOpenerFocus);

    // Act: Close the dialog.
    unmount();

    // Assert: Nothing on the page was focused.
    expect(onOpenerFocus).not.toHaveBeenCalled();
    expect(document.body).toHaveFocus();
  });

  it('returns focus to the opener when the named element has left the page', () => {
    // Arrange: A data refresh removed the element the caller names.
    const removed = document.createElement('button');
    const { unmount } = render(<Confirmation returnFocus={() => removed} />);

    // Act: Close the dialog.
    unmount();

    // Assert: Focus is not lost.
    expect(opener).toHaveFocus();
  });

  it('keeps focus on the chosen action when data refreshes while open', async () => {
    // Arrange: The driver has moved to the second action.
    const user = userEvent.setup();
    const returnFocus = vi.fn(() => opener);
    const { rerender } = render(<Confirmation onDismiss={() => {}} returnFocus={() => returnFocus()} />);
    await user.tab();
    expect(screen.getByRole('button', { name: 'Delete' })).toHaveFocus();

    // Act: The caller renders again with new data and new callbacks.
    rerender(
      <Confirmation onDismiss={() => {}} returnFocus={() => returnFocus()}>
        <p>Updated prices</p>
      </Confirmation>,
    );

    // Assert: Neither the opening nor the closing steps ran again.
    expect(await screen.findByText('Updated prices')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete' })).toHaveFocus();
    expect(returnFocus).not.toHaveBeenCalled();
  });

  it.each([
    { keys: 'Tab', shift: false, stops: ['region', 'Cancel', 'Delete', 'region'] },
    { keys: 'Shift+Tab', shift: true, stops: ['Delete', 'Cancel', 'region', 'Delete'] },
  ])('moves $keys from the panel through every control and scrollable text, then around', async ({ shift, stops }) => {
    // Arrange: Focus is on the panel, as after a failed action.
    const user = userEvent.setup();
    render(
      <Confirmation>
        <div role="region" aria-label="Details" tabIndex={0}>Long text</div>
        <div tabIndex={-1}>Text that fits</div>
        <button type="button" disabled>Unavailable</button>
      </Confirmation>,
    );
    screen.getByRole('dialog').focus();

    for (const stop of stops) {
      // Act: Press the key once.
      await user.tab({ shift });

      // Assert: Focus is on the next usable stop.
      expect(stop === 'region' ? screen.getByRole('region') : screen.getByRole('button', { name: stop })).toHaveFocus();
    }
  });

  it.each([
    { keys: 'Tab', shift: false, stop: 'Cancel' },
    { keys: 'Shift+Tab', shift: true, stop: 'Delete' },
  ])('brings focus back with $keys after a click beside the dialog, which does not close it', async ({ shift, stop }) => {
    // Arrange: Click the scrim, which takes focus out of the dialog.
    const user = userEvent.setup();
    const onDismiss = vi.fn();
    render(<Confirmation onDismiss={onDismiss} />);
    await user.click(screen.getByRole('presentation'));
    expect(document.body).toHaveFocus();

    // Act: Continue with the keyboard.
    await user.tab({ shift });

    // Assert: The dialog is still open and has focus.
    expect(onDismiss).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: stop })).toHaveFocus();
  });

  it('keeps Tab on the panel while no control is usable', async () => {
    // Arrange: An action is running.
    const user = userEvent.setup();
    render(<Confirmation isPending />);

    // Act and Assert: Neither direction leaves the dialog.
    await user.tab();
    expect(screen.getByRole('dialog')).toHaveFocus();
    await user.tab({ shift: true });
    expect(screen.getByRole('dialog')).toHaveFocus();
  });

  it.each([
    { state: 'dismisses', allowed: true, calls: 1 },
    { state: 'does nothing while dismissing is blocked', allowed: false, calls: 0 },
  ])('$state on Escape and never lets it reach the page', async ({ allowed, calls }) => {
    // Arrange: The page has its own Escape handler. Dismissing starts out in the opposite state.
    const user = userEvent.setup();
    const onDismiss = vi.fn();
    const onPageKeyDown = vi.fn();
    document.addEventListener('keydown', onPageKeyDown);
    const { rerender } = render(<Confirmation onDismiss={allowed ? undefined : onDismiss} />);
    rerender(<Confirmation onDismiss={allowed ? onDismiss : undefined} />);

    // Act: Press Escape in the dialog, and again after focus has left it.
    await user.keyboard('{Escape}');
    const callsFromDialog = onDismiss.mock.calls.length;
    await user.click(screen.getByRole('presentation'));
    await user.keyboard('{Escape}');

    // Assert: Only the dialog reacts, according to its latest state.
    expect(callsFromDialog).toBe(calls);
    expect(onDismiss).toHaveBeenCalledTimes(calls * 2);
    expect(onPageKeyDown).not.toHaveBeenCalled();
    document.removeEventListener('keydown', onPageKeyDown);
  });

  it('holds focus on the panel while an action runs, data refreshes and the action fails', async () => {
    // Arrange: The driver has chosen the destructive action.
    const user = userEvent.setup();
    const { rerender } = render(<Confirmation />);
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    const dialog = screen.getByRole('dialog');

    // Act: The action starts, which disables both buttons.
    rerender(<Confirmation isPending />);

    // Assert: The panel takes over.
    await waitFor(() => expect(dialog).toHaveFocus());

    // Act: Data refreshes while the action runs, and then the action fails.
    rerender(<Confirmation isPending><p>Updated prices</p></Confirmation>);
    rerender(<Confirmation><p role="alert">Deletion failed</p></Confirmation>);

    // Assert: Focus does not go back to the destructive action.
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(dialog).toHaveFocus();
  });

  it('moves focus to the panel when the focused control disappears', async () => {
    // Arrange: The driver is on a control inside a part that updates on its own.
    const user = userEvent.setup();
    function Retry() {
      const [done, setDone] = useState(false);
      return done ? <p>Retried</p> : <button type="button" onClick={() => setDone(true)}>Retry</button>;
    }
    render(<Confirmation><Retry /></Confirmation>);

    // Act: The control removes itself, without the dialog rendering again.
    await user.click(screen.getByRole('button', { name: 'Retry' }));

    // Assert: Focus stays in the dialog.
    expect(screen.getByText('Retried')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveFocus());
  });

  it('hands over cleanly when another dialog replaces it in one update', () => {
    // Arrange: Open the first dialog.
    const { rerender, unmount } = render(<Confirmation key="first" />);

    // Act: The caller swaps it for a second one.
    rerender(<Confirmation key="second" />);

    // Assert: The second dialog owns the page and focus.
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(page).toHaveAttribute('inert');
    expect(document.body.style.overflow).toBe('hidden');

    // Act: Close the second one.
    unmount();

    // Assert: The page is reachable and focus is back where it started.
    expect(page).not.toHaveAttribute('inert');
    expect(document.body.style.overflow).toBe('');
    expect(opener).toHaveFocus();
  });

  it('opens and closes the same way under StrictMode', () => {
    // Arrange and Act: Open the dialog with doubled effects, as in development.
    const { unmount } = render(<Confirmation />, { reactStrictMode: true });

    // Assert: It opened normally.
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();

    // Act: Close it.
    unmount();

    // Assert: The opener and the page are restored.
    expect(opener).toHaveFocus();
    expect(page).not.toHaveAttribute('inert');
  });

  it('returns focus to a control that becomes usable in the update that closes the dialog', () => {
    // Arrange: The page disables its trigger while the dialog is open.
    function Page({ isOpen }: { isOpen: boolean }) {
      return (
        <>
          <button type="button" disabled={isOpen}>Resolve conflict</button>
          {isOpen && <Confirmation />}
        </>
      );
    }
    const { rerender } = render(<Page isOpen={false} />);
    const trigger = screen.getByRole('button', { name: 'Resolve conflict' });
    trigger.focus();
    rerender(<Page isOpen />);

    // Act: Close the dialog, which enables the trigger again.
    rerender(<Page isOpen={false} />);

    // Assert: Focus is not lost.
    expect(trigger).toHaveFocus();
  });

  it('gives Escape and Tab back to the page after closing', async () => {
    // Arrange: Open and close the dialog.
    const user = userEvent.setup();
    const onPageKeyDown = vi.fn();
    const next = document.createElement('button');
    page.append(next);
    const { unmount } = render(<Confirmation />);
    unmount();
    document.addEventListener('keydown', onPageKeyDown);

    // Act: Use the page.
    await user.keyboard('{Escape}');
    await user.tab();

    // Assert: The page reacts as usual.
    expect(onPageKeyDown).toHaveBeenCalledWith(expect.objectContaining({ key: 'Escape' }));
    expect(next).toHaveFocus();
    document.removeEventListener('keydown', onPageKeyDown);
  });

  it.each([
    { content: 'its safe action', isPending: false },
    { content: 'the panel', isPending: true },
  ])('opens a bottom sheet on $content and closes it without scrolling', ({ isPending }) => {
    // Arrange: jsdom cannot scroll, so record how focus is requested.
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');

    // Act: Open and close the sheet.
    const { unmount } = render(<Confirmation placement="bottom-sheet" isPending={isPending} />);
    unmount();

    // Assert: The last request on opening and the one on closing leave the scroll position alone.
    expect(focus.mock.calls.slice(-2)).toEqual([[{ preventScroll: true }], [{ preventScroll: true }]]);
    expect(opener).toHaveFocus();
    focus.mockRestore();
  });
});
