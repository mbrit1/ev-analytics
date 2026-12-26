import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignOutDialog } from './SignOutDialog';

/** Connectivity guidance of the sign-out dialog. The ModalDialog suite covers keyboard and focus rules. */
describe('SignOutDialog', () => {
  const online = 'We stopped sign-out because we couldn’t verify your changes. Keep your browser data and check again.';
  const offline = 'We stopped sign-out because we couldn’t verify your changes. Keep your browser data, reconnect, then check again.';

  function renderUncertain() {
    render(
      <SignOutDialog view={{ kind: 'uncertain' }} trigger={document.createElement('button')} dismiss={vi.fn()} recover={vi.fn()} />,
    );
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
});
