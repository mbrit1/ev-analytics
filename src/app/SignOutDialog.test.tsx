import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignOutDialog } from './SignOutDialog';

/** Connectivity guidance and document-level keyboard handling of the sign-out dialog. */
describe('SignOutDialog', () => {
  const online = 'We stopped sign-out because we couldn’t verify your changes. Keep your browser data and check again.';
  const offline = 'We stopped sign-out because we couldn’t verify your changes. Keep your browser data, reconnect, then check again.';

  function renderUncertain() {
    const dismiss = vi.fn();
    const view = render(
      <SignOutDialog view={{ kind: 'uncertain' }} trigger={document.createElement('button')} dismiss={dismiss} recover={vi.fn()} />,
    );
    return { dismiss, ...view };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('asks the owner to reconnect when opened offline', () => {
    // Arrange
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);

    // Act
    renderUncertain();

    // Assert
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(offline);
  });

  it('updates the uncertain guidance when connectivity changes', () => {
    // Arrange
    const connected = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    renderUncertain();
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(online);

    // Act
    connected.mockReturnValue(false);
    act(() => { window.dispatchEvent(new Event('offline')); });

    // Assert
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(offline);

    // Act
    connected.mockReturnValue(true);
    act(() => { window.dispatchEvent(new Event('online')); });

    // Assert
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(online);
  });

  it('keeps Escape from background handlers and stops listening once closed', async () => {
    // Arrange
    const user = userEvent.setup();
    const background = vi.fn();
    document.addEventListener('keydown', background);
    const { dismiss, unmount } = renderUncertain();
    await user.click(screen.getByRole('dialog').parentElement!);

    // Act
    await user.keyboard('{Escape}');

    // Assert
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(background).not.toHaveBeenCalled();

    // Act
    unmount();
    await user.keyboard('{Escape}');

    // Assert
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(background).toHaveBeenCalledTimes(1);
    document.removeEventListener('keydown', background);
  });
});
