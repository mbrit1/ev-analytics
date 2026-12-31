import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthError } from '@supabase/supabase-js';
import App from './App';
import { applyDeviceProfile } from '../test/deviceProfile';
import { useAuth } from '../features/auth';
import type { ChargingSession } from '../infra/db';
import { useSyncStatus } from '../features/offline-sync';
import type { SaveSessionRequest } from '../features/charging-sessions';

const {
  existingSession,
  submittedSession,
  mockSaveSession,
  mockUseOverallChargingPrice,
  localSessions,
} = vi.hoisted(() => {
  const timestamp = new Date('2026-06-01T08:00:00.000Z');
  const baseSession = {
    user_id: 'user-1',
    session_timestamp: timestamp,
    provider_id: 'provider-1',
    provider_name_snapshot: 'Provider',
    charging_plan_name_snapshot: 'Plan',
    charging_type: 'AC' as const,
    kwh_billed: 10,
    total_cost: 400,
    session_mode: 'plan' as const,
    tariff_plan_id: 'plan-1',
    plan_selection_id: 'selection-1',
    price_snapshot: { label: 'Provider Plan', kWhPrice: 40, sessionFee: 0 },
    pricing_context: 'standard' as const,
    applied_price_per_kwh: 40,
    applied_ac_price_per_kwh: 40,
    applied_dc_price_per_kwh: 60,
    applied_roaming_ac_price_per_kwh: 50,
    applied_roaming_dc_price_per_kwh: 70,
    applied_monthly_base_fee: 0,
    applied_session_fee: 0,
    created_at: timestamp,
    updated_at: timestamp,
  };

  return {
    existingSession: { ...baseSession, id: 'session-existing' },
    submittedSession: {
      session: {
        ...baseSession,
        id: 'session-existing',
        notes: 'Edited',
        updated_at: new Date('2026-06-02T08:00:00.000Z'),
      },
      mode: 'edit',
    } satisfies SaveSessionRequest,
    mockSaveSession: vi.fn(),
    mockUseOverallChargingPrice: vi.fn(),
    localSessions: [] as ChargingSession[],
  };
});

vi.mock('../features/auth', () => ({
  useAuth: vi.fn(),
  LoginForm: () => <div data-testid="login-form">Login Form</div>,
}));
vi.mock('../features/charging-plans', async (importOriginal) => ({
  ...await importOriginal<typeof import('../features/charging-plans')>(),
  TariffList: ({
    tariffFormState,
    onCreateTariff,
    onCloseForm,
  }: {
    tariffFormState: { mode: 'closed' } | { mode: 'create' } | { mode: 'edit'; logicalTariffKey: string };
    onCreateTariff: () => void;
    onCloseForm: () => void;
  }) => {
    const [isActionOverlayOpen, setIsActionOverlayOpen] = React.useState(false);

    return (
      <div>
        Tariff List
        {tariffFormState.mode !== 'closed' ? (
          <div>
            Tariff Form
            <button type="button" onClick={onCloseForm}>
              Close Tariff Form
            </button>
          </div>
        ) : (
          <>
            <button type="button" onClick={onCreateTariff}>
              Open Tariff Form
            </button>
            <button type="button" onClick={() => setIsActionOverlayOpen(true)}>
              Open Tariff Action Overlay
            </button>
            {isActionOverlayOpen ? (
              <div role="dialog" aria-label="Tariff Actions">
                <button type="button" onClick={() => setIsActionOverlayOpen(false)}>
                  Close Tariff Action Overlay
                </button>
              </div>
            ) : null}
          </>
        )}
      </div>
    );
  },
}));
vi.mock('../features/charging-sessions', () => ({
  ChargingHistory: ({
    onSelectSession,
    restorationRequest,
    onRestorationComplete,
  }: {
    onSelectSession?: (session: ChargingSession) => void;
    restorationRequest?: { type: 'position'; scrollY: number; focusSessionId?: string | null } | { type: 'session'; sessionId: string } | null;
    onRestorationComplete?: () => void;
  }) => (
    <div>
      Charging History
      <button
        type="button"
        onClick={() => onSelectSession?.(existingSession as ChargingSession)}
      >
        Open Existing Session
      </button>
      <button
        type="button"
        data-testid="restore-position"
        onClick={() => onRestorationComplete?.()}
      >
        {restorationRequest?.type === 'position' ? `Restore Position ${restorationRequest.scrollY}` : 'No Position Restore'}
      </button>
      <button
        type="button"
        data-testid="restore-session"
        onClick={() => onRestorationComplete?.()}
      >
        {restorationRequest?.type === 'session' ? `Restore Session ${restorationRequest.sessionId}` : 'No Session Restore'}
      </button>
    </div>
  ),
  SessionForm: ({ onSubmit, onCancel, initialValues }: {
    onSubmit: (request: SaveSessionRequest) => Promise<void>;
    onCancel: () => void;
    initialValues?: ChargingSession;
  }) => (
    <div>
      <div>{initialValues ? 'Edit Session Form' : 'Session Form'}</div>
      <button
        type="button"
        onClick={() => {
          void onSubmit(submittedSession as SaveSessionRequest).catch(() => undefined);
        }}
      >
        Trigger Session Submit
      </button>
      <button type="button" onClick={onCancel}>Cancel Session Form</button>
    </div>
  ),
  saveSession: mockSaveSession,
  useSessions: () => ({ sessions: localSessions, pendingSyncIds: new Set<string>(), isLoading: false }),
}));
// eslint-disable-next-line boundaries/feature-public-api -- AnalyticsPage imports this hook inside its feature, so mocking the index would not reach it.
vi.mock('../features/analytics/hooks/useOverallChargingPrice', () => ({
  useOverallChargingPrice: mockUseOverallChargingPrice,
}));
vi.mock('../shared/ui', async () => ({
  ModalDialog: (await import('../shared/ui/ModalDialog')).ModalDialog,
  Navigation: ({
    activeTab,
    onTabChange,
  }: {
    activeTab: 'sessions' | 'tariffs' | 'analytics';
    onTabChange: (tab: 'sessions' | 'tariffs' | 'analytics') => void;
  }) => (
    <nav aria-label="Primary app navigation">
      <button type="button" aria-pressed={activeTab === 'sessions'} onClick={() => onTabChange('sessions')}>Sessions</button>
      <button type="button" aria-pressed={activeTab === 'tariffs'} onClick={() => onTabChange('tariffs')}>Tariffs</button>
      <button type="button" aria-pressed={activeTab === 'analytics'} onClick={() => onTabChange('analytics')}>Analytics</button>
    </nav>
  ),
  PageActionSlab: ({ heading, description, action, actionLabel, onAction, actionRef }: {
    heading: string;
    description: string;
    action?: React.ReactNode;
    actionLabel?: string;
    onAction?: () => void;
    actionRef?: React.Ref<HTMLButtonElement>;
  }) => (
    <section aria-label={heading}>
      <h1>{heading}</h1>
      <p>{description}</p>
      {typeof actionLabel === 'string' ? (
        <button
          type="button"
          aria-label={actionLabel}
          onClick={onAction}
          ref={actionRef}
        >
          {actionLabel}
        </button>
      ) : action}
    </section>
  ),
  Slab: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TactileMatrix: (await import('../shared/ui/TactileMatrix')).TactileMatrix,
}));
vi.mock('../features/offline-sync', () => ({
  SyncStatusIndicator: () => <div>Sync Status</div>,
  useProviderConflictRecovery: vi.fn(() => ({
    state: { kind: 'closed' },
    isOpen: false,
    isPending: false,
    open: vi.fn(),
    cancel: vi.fn(),
    confirm: vi.fn(async () => undefined),
    acknowledge: vi.fn(),
  })),
  useSyncStatus: vi.fn(() => ({
    queueLength: 0,
    hasPendingSync: false,
    pendingByTable: {
      providers: 0,
      charging_plans: 0,
      sessions: 0,
      provider_plan_selections: 0,
    },
    hasBlockingSyncError: false,
    retryCount: undefined,
    nextRetryAt: undefined,
    oldestPendingAt: undefined,
    hydration: {
      providers: { status: 'ready' },
      charging_plans: { status: 'ready' },
      sessions: { status: 'ready' },
    },
    hasHydrationFailure: false,
    isHydrating: false,
    displayState: 'synced',
    isLoading: false,
  })),
  startSyncRuntime: vi.fn(() => vi.fn()),
  retryActiveSyncRuntime: vi.fn(),
}));

/**
 * Test suite for the mobile action dock shell wiring.
 *
 * Verifies tab switching, contextual mobile create actions, and sign-out flows.
 */
describe('App mobile action dock', () => {
  const mockSignOut = vi.fn();
  const mockScrollTo = vi.fn();

  const authenticatedUser = {
    id: 'user-1',
    email: 'driver@example.com',
    app_metadata: {},
    user_metadata: {},
    aud: 'authenticated',
    created_at: new Date().toISOString(),
  };

  beforeEach(() => {
    applyDeviceProfile('touch');
    vi.clearAllMocks();
    localSessions.length = 0;
    window.history.replaceState({}, '', '/');
    vi.stubGlobal('scrollTo', mockScrollTo);
    Object.defineProperty(window, 'scrollY', {
      configurable: true,
      writable: true,
      value: 0,
    });
    mockSignOut.mockResolvedValue({ error: null });
    mockSaveSession.mockReset();
    mockUseOverallChargingPrice.mockReturnValue({
      status: 'success',
      result: { status: 'empty' },
    });
    vi.mocked(useSyncStatus).mockReturnValue({
      queueLength: 0,
      hasPendingSync: false,
      pendingByTable: {
        providers: 0,
        charging_plans: 0,
        sessions: 0,
        provider_plan_selections: 0,
      },
      hasBlockingSyncError: false,
      retryCount: undefined,
      nextRetryAt: undefined,
      oldestPendingAt: undefined,
      hydration: {
        providers: { status: 'ready' },
        charging_plans: { status: 'ready' },
        sessions: { status: 'ready' },
      },
      hasHydrationFailure: false,
      isHydrating: false,
      displayState: 'synced',
      isLoading: false,
    });
    vi.mocked(useAuth).mockReturnValue({
      user: authenticatedUser,
      session: null,
      loading: false,
      signIn: vi.fn(),
      signOut: mockSignOut,
    });
  });

  it('renders the Sessions action while reserving dock clearance', () => {
    // Arrange: Render the authenticated app shell.
    const { container } = render(<App />);

    // Assert: The shell keeps the current dock clearance token budget.
    const main = container.querySelector('main');
    expect(main).not.toBeNull();
    expect(main).toHaveClass('pb-[var(--mobile-content-clearance-dock-only)]');
    expect(main).toHaveClass('md:pb-8');

    expect(screen.getByRole('heading', { name: 'Charging History' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add Session' })).toBeInTheDocument();
    expect(screen.queryByText('Add Session Pill')).not.toBeInTheDocument();
  });

  it('switches between sessions and tariffs views through the navigation controls', async () => {
    // Arrange: Set up an authenticated app shell with the navigation dock mock.
    const user = userEvent.setup();
    render(<App />);

    expect(screen.getByRole('heading', { name: 'Charging History' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Sessions' })).not.toBeInTheDocument();

    // Act: Jump to tariffs from the default sessions view and then back again.
    await user.click(screen.getByRole('button', { name: 'Tariffs' }));
    expect(await screen.findByText('Tariff List')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Sessions' }));
    expect(await screen.findByRole('heading', { name: 'Charging History' })).toBeInTheDocument();
  });

  it.each(['direct', 'Add Session', 'Open Existing Session'])('opens the suspect Driving session after %s', async entry => {
    // Arrange: Show an unambiguous typo in the last completed month.
    const now = new Date();
    const user = userEvent.setup();
    for (const [index, km] of [10000, 11000, 99000, 12000, 13000].entries()) {
      localSessions.push({
        ...existingSession, id: 'reading-' + index, start_soc_percentage: 40, odometer_km: km,
        session_timestamp: new Date(now.getFullYear(), now.getMonth() - 1, index + 1, 12),
      });
    }
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Analytics' }));
    if (entry !== 'direct') {
      await user.click(screen.getByRole('button', { name: 'Sessions' }));
      await user.click(screen.getByRole('button', { name: entry }));
      expect(screen.getByRole('button', { name: 'Cancel Session Form' })).toBeVisible();
      window.history.back();
      await screen.findByRole('region', { name: 'Driving' });
    }
    await user.click(screen.getByRole('button', { name: 'Previous month' }));

    // Act
    const driving = within(screen.getByRole('region', { name: 'Driving' }));
    expect(await driving.findByText('1 odometer value looks wrong')).toBeVisible();
    await user.click(driving.getByRole('button', { name: /99.000 km/ }));

    // Assert
    expect(screen.getByTestId('restore-session')).toHaveTextContent('Restore Session reading-2');
  });

  it('does not show a contextual create pill on analytics', async () => {
    // Arrange: Render the authenticated shell and move to the analytics tab.
    const user = userEvent.setup();
    render(<App />);

    // Act: Switch to the analytics tab where mobile create actions are suppressed.
    await user.click(screen.getByRole('button', { name: 'Analytics' }));

    // Assert: The mobile create pill stays hidden on analytics.
    expect(within(screen.getByRole('region', { name: 'Selected-period analytics' })).getByRole('button', { name: 'Add Session' })).toBeInTheDocument();
    expect(screen.queryByText('Add Tariff Pill')).not.toBeInTheDocument();
    expect(screen.queryByText('Analytics is planned and will be available in a future update.')).not.toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Selected-period analytics' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Lifetime overall price' })).toBeInTheDocument();
    expect(screen.getByText(/No charging sessions recorded for this month yet/)).toBeInTheDocument();
    expect(document.querySelector('main')).toHaveClass(
      'pb-[var(--mobile-content-clearance-dock-only)]',
      'md:pb-8',
    );

    // Act: Reuse the analytics empty-state action.
    await user.click(within(screen.getByRole('region', { name: 'Selected-period analytics' })).getByRole('button', { name: 'Add Session' }));

    // Assert: The established session form opens on the sessions destination.
    expect(screen.getByText('Session Form')).toBeInTheDocument();
  });

  it('opens the existing tariff list when an Overall Price conflict is reviewed', async () => {
    // Arrange: Return the overlap state that exposes the Analytics remediation action.
    mockUseOverallChargingPrice.mockReturnValue({
      status: 'success',
      result: {
        status: 'unavailable',
        reason: 'overlapping_paid_tariffs',
        conflicts: [{
          providerId: 'provider-enbw',
          tariffNames: ['EnBW L', 'EnBW M'],
          month: '2026-07',
        }],
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Analytics' }));

    // Act: Use the conflict remediation action.
    await user.click(screen.getByRole('button', { name: 'Review tariffs' }));

    // Assert: Reuse the primary Tariffs destination without opening a new form.
    expect(await screen.findByText('Tariff List')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Tariffs' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText('Tariff Form')).not.toBeInTheDocument();
  });

  it('resets Analytics to the current month after leaving and re-entering', async () => {
    // Arrange: Select a historical month in the vertical Analytics page.
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Analytics' }));
    await user.click(screen.getByRole('button', { name: 'Previous month' }));
    expect(screen.getByRole('button', { name: 'Next month' })).toBeEnabled();

    // Act: Leave the route, which unmounts local month selection, then return.
    await user.click(screen.getByRole('button', { name: 'Sessions' }));
    await user.click(screen.getByRole('button', { name: 'Analytics' }));

    // Assert: A fresh Analytics entry shows both sections and the current month.
    expect(screen.getByRole('button', { name: 'Next month' })).toBeDisabled();
    expect(screen.getByRole('region', { name: 'Selected-period analytics' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Lifetime overall price' })).toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
  });

  it('opens the session form when Add Session is invoked from the page action slab', async () => {
    // Arrange: Render the authenticated shell and its Sessions action slab.
    const user = userEvent.setup();
    render(<App />);

    // Act: Trigger the contextual add action.
    await user.click(screen.getByRole('button', { name: 'Add Session' }));

    // Assert: The existing Add Session flow opens the session form surface.
    expect(screen.getByText('Session Form')).toBeInTheDocument();
    expect(screen.queryByText('Edit Session Form')).not.toBeInTheDocument();
  });

  it('returns focus to the surviving Add Session button after cancelling create', async () => {
    // Arrange: open the nonmodal create form from the page action slab.
    const user = userEvent.setup();
    render(<App />);
    const addSessionButton = screen.getByRole('button', { name: 'Add Session' });
    await user.click(addSessionButton);
    expect(screen.getByText('Session Form')).toBeInTheDocument();
    expect(addSessionButton.isConnected).toBe(false);
    const focusSpy = vi.spyOn(HTMLButtonElement.prototype, 'focus');

    // Act: cancel create, which re-renders the action slab and its button.
    await user.click(screen.getByRole('button', { name: 'Cancel Session Form' }));

    // Assert: focus returns to the newly mounted Add Session control.
    const restoredAddSessionButton = screen.getByRole('button', { name: 'Add Session' });
    expect(restoredAddSessionButton).toBeInstanceOf(HTMLButtonElement);
    expect(restoredAddSessionButton.isConnected).toBe(true);
    expect(restoredAddSessionButton).toHaveFocus();
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    expect(focusSpy.mock.contexts).toContain(restoredAddSessionButton);
    focusSpy.mockRestore();
  });

  it('keeps Tariffs dock-only without a mobile contextual create action', async () => {
    // Arrange: Render the authenticated shell and navigate to Tariffs.
    const user = userEvent.setup();
    const { container } = render(<App />);

    // Act: Enter the Tariffs destination.
    await user.click(screen.getByRole('button', { name: 'Tariffs' }));

    // Assert: Tariffs has no shell-owned mobile action and reserves only navigation-dock clearance.
    expect(screen.queryByText('Add Tariff Pill')).not.toBeInTheDocument();
    expect(container.querySelector('main')).toHaveClass(
      'pb-[var(--mobile-content-clearance-dock-only)]',
      'md:pb-8',
    );
  });

  it('keeps Tariffs dock-only while the list, editor, and action overlay change', async () => {
    // Arrange: Render the authenticated shell and navigate to Tariffs.
    const user = userEvent.setup();
    const { container } = render(<App />);
    await user.click(screen.getByRole('button', { name: 'Tariffs' }));

    const main = container.querySelector('main');
    expect(main).not.toBeNull();

    // Act: Open the feature-owned action overlay, then close it and open the editor.
    expect(main).toHaveClass('pb-[var(--mobile-content-clearance-dock-only)]');
    await user.click(screen.getByRole('button', { name: 'Open Tariff Action Overlay' }));

    // Assert: Tariffs still reserves only the navigation dock while the overlay is open.
    expect(screen.getByRole('dialog', { name: 'Tariff Actions' })).toBeInTheDocument();
    expect(main).toHaveClass('pb-[var(--mobile-content-clearance-dock-only)]');

    await user.click(screen.getByRole('button', { name: 'Close Tariff Action Overlay' }));
    await user.click(screen.getByRole('button', { name: 'Open Tariff Form' }));

    // Assert: The editor does not add the Sessions contextual-action reservation.
    expect(screen.getByText('Tariff Form')).toBeInTheDocument();
    expect(main).toHaveClass('pb-[var(--mobile-content-clearance-dock-only)]');
  });

  it('opens the selected session and cancel returns to history without persistence', async () => {
    // Arrange: open edit mode.
    const user = userEvent.setup();
    Object.defineProperty(window, 'scrollY', { configurable: true, writable: true, value: 840 });
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Open Existing Session' }));
    expect(screen.getByText('Edit Session Form')).toBeInTheDocument();

    // Act: cancel.
    await user.click(screen.getByRole('button', { name: 'Cancel Session Form' }));

    // Assert: history returns, requests prior-position restoration, and no write occurs.
    expect(screen.getByRole('heading', { name: 'Charging History' })).toBeInTheDocument();
    expect(screen.getByTestId('restore-position')).toHaveTextContent('Restore Position 840');
    expect(mockSaveSession).not.toHaveBeenCalled();
  });

  it('saves an edited session and then opens a blank create form', async () => {
    // Arrange: open edit mode.
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Open Existing Session' }));

    // Act: submit the prepared edit, return to history, then start create mode.
    await user.click(screen.getByRole('button', { name: 'Trigger Session Submit' }));
    await screen.findByRole('heading', { name: 'Charging History' });

    // Assert: the save receives the form's request and restoration targets the edited card.
    expect(mockSaveSession).toHaveBeenCalledWith(submittedSession);
    expect(screen.getByTestId('restore-session')).toHaveTextContent('Restore Session session-existing');

    // Act: reopen create mode after returning to history.
    await user.click(screen.getByRole('button', { name: 'Add Session' }));

    // Assert: edit state does not leak into the blank create form.
    expect(screen.getByText('Session Form')).toBeInTheDocument();
    expect(screen.queryByText('Edit Session Form')).not.toBeInTheDocument();
  });

  it('clears the pending history restoration request after the history acknowledges it', async () => {
    // Arrange: return from edit mode into history with a pending restoration request.
    const user = userEvent.setup();
    Object.defineProperty(window, 'scrollY', { configurable: true, writable: true, value: 512 });
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Open Existing Session' }));
    await user.click(screen.getByRole('button', { name: 'Cancel Session Form' }));
    expect(screen.getByTestId('restore-position')).toHaveTextContent('Restore Position 512');

    // Act: simulate the history component consuming the restore request.
    await user.click(screen.getByTestId('restore-position'));

    // Assert: the request is one-shot and no longer present after acknowledgement.
    expect(screen.getByTestId('restore-position')).toHaveTextContent('No Position Restore');
    expect(screen.getByTestId('restore-session')).toHaveTextContent('No Session Restore');
  });

  it('keeps edit mode open when the local update rejects', async () => {
    // Arrange: make the offline update transaction fail.
    const user = userEvent.setup();
    mockSaveSession.mockRejectedValueOnce(new Error('Outbox failed'));
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Open Existing Session' }));

    // Act: submit the edit.
    await user.click(screen.getByRole('button', { name: 'Trigger Session Submit' }));

    // Assert: App does not close edit mode after a rejected promise.
    expect(screen.getByText('Edit Session Form')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open Existing Session' })).not.toBeInTheDocument();
  });

  it('discards unsaved edit state when leaving the sessions tab', async () => {
    // Arrange: open edit mode and then navigate away.
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Open Existing Session' }));
    expect(screen.getByText('Edit Session Form')).toBeInTheDocument();

    // Act: leave sessions and then return.
    await user.click(screen.getByRole('button', { name: 'Tariffs' }));
    expect(await screen.findByText('Tariff List')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Sessions' }));

    // Assert: the shell returns to history instead of restoring the stale edit form.
    expect(await screen.findByRole('heading', { name: 'Charging History' })).toBeInTheDocument();
    expect(screen.queryByText('Edit Session Form')).not.toBeInTheDocument();
  });

  it('opens the tariff form from Tariffs instead of a mobile contextual action', async () => {
    // Arrange: Switch to Tariffs, which owns its create action in the page content.
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Tariffs' }));

    // Act: Trigger the list-owned create action.
    await user.click(screen.getByRole('button', { name: 'Open Tariff Form' }));

    // Assert: TariffList receives the create request and opens its existing form.
    expect(screen.getByText('Tariff Form')).toBeInTheDocument();
  });

  it('closes tariff create mode when leaving the tariffs tab', async () => {
    // Arrange: Open the tariff form from the Tariffs page action.
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Tariffs' }));
    await user.click(screen.getByRole('button', { name: 'Open Tariff Form' }));
    expect(screen.getByText('Tariff Form')).toBeInTheDocument();

    // Act: Leave the tariffs tab.
    await user.click(screen.getByRole('button', { name: 'Sessions' }));

    // Assert: Returning to tariffs does not reopen the create flow.
    await user.click(screen.getByRole('button', { name: 'Tariffs' }));
    expect(screen.queryByText('Tariff Form')).not.toBeInTheDocument();
  });

  it('surfaces sign-out errors without blocking the dock flow', async () => {
    // Arrange: Make the auth layer reject logout so the shell remains mounted.
    const user = userEvent.setup();
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockSignOut.mockRejectedValueOnce(new Error('network down'));
    vi.mocked(useAuth).mockReturnValue({
      user: authenticatedUser,
      session: null,
      loading: false,
      signIn: vi.fn(),
      signOut: mockSignOut,
    });

    // Act: Trigger logout from the app shell.
    render(<App />);
    await user.click(screen.getAllByRole('button', { name: 'Sign Out' })[0]);

    // Assert: The alert is surfaced and the app shell remains interactive.
    expect(screen.getByRole('dialog', { name: 'Sign-out failed' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add Session' })).toBeInTheDocument();
    consoleErrorSpy.mockRestore();
  });

  it('logs signOut auth error responses without blocking the dock flow', async () => {
    // Arrange: Make the auth layer return a Supabase auth error object.
    const user = userEvent.setup();
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const authError = { message: 'Token revoked' } as AuthError;
    mockSignOut.mockResolvedValueOnce({ error: authError });
    vi.mocked(useAuth).mockReturnValue({
      user: authenticatedUser,
      session: null,
      loading: false,
      signIn: vi.fn(),
      signOut: mockSignOut,
    });

    // Act: Trigger logout from the app shell.
    render(<App />);
    await user.click(screen.getAllByRole('button', { name: 'Sign Out' })[0]);

    // Assert: The auth error is logged and the shell stays mounted.
    expect(consoleErrorSpy).toHaveBeenCalledWith('Sign-out failed.');
    expect(screen.getByRole('dialog', { name: 'Sign-out failed' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add Session' })).toBeInTheDocument();
    consoleErrorSpy.mockRestore();
  });
});
