import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import { useAuth } from '../features/auth';
import type { TariffFormState, TariffRestoreRequest } from '../features/charging-plans';
import { useSyncStatus } from '../features/offline-sync';

const lateSave = vi.hoisted(() => ({ finish: () => {} }));

vi.mock('../features/auth', () => ({
  useAuth: vi.fn(),
  LoginForm: () => <div data-testid="login-form">Login Form</div>,
}));
vi.mock('../features/charging-plans', async (importOriginal) => ({
  ...await importOriginal<typeof import('../features/charging-plans')>(),
  TariffList: ({
    tariffFormState,
    restorationRequest,
    onCreateTariff,
    onEditTariff,
    onCloseForm,
    onSaveComplete,
    onRestorationComplete,
  }: {
    tariffFormState: TariffFormState;
    restorationRequest?: TariffRestoreRequest;
    onCreateTariff: () => void;
    onEditTariff: (logicalTariffKey: string, event: React.MouseEvent<HTMLAnchorElement>) => void;
    onCloseForm: (intent?: 'create-cancel') => void;
    onSaveComplete: (logicalTariffKey: string | null) => void;
    onRestorationComplete: () => void;
  }) => {
    const [currentTariffKey, setCurrentTariffKey] = React.useState('provider-1::lidl');
    const [focusTariffKey, setFocusTariffKey] = React.useState<string | null>(null);
    const mainAnchorRef = React.useRef<HTMLAnchorElement | null>(null);

    React.useEffect(() => {
      if (!restorationRequest) {
        return;
      }

      window.scrollTo({ top: restorationRequest.scrollY, behavior: 'auto' });
      setFocusTariffKey(restorationRequest.focusTariffKey ?? null);
      if (restorationRequest.focusAction === 'add-tariff') {
        document.querySelector<HTMLButtonElement>('button[aria-label="Add Tariff"]')?.focus({ preventScroll: true });
      } else {
        mainAnchorRef.current?.focus();
      }

      onRestorationComplete();
    }, [onRestorationComplete, restorationRequest]);

    React.useEffect(() => {
      if (focusTariffKey !== currentTariffKey) {
        return;
      }

      mainAnchorRef.current?.focus();
    }, [currentTariffKey, focusTariffKey]);

    const currentLabel = currentTariffKey === 'provider-1::lidl plus'
      ? 'Open tariff Ionity Lidl Plus'
      : 'Open tariff Ionity Lidl';

    return (
      <div>
        {tariffFormState.mode === 'closed' ? <h1>Tariffs</h1> : null}
        {tariffFormState.mode === 'closed' ? (
          <button type="button" aria-label="Add Tariff" onClick={() => onCreateTariff()}>
            Add Tariff
          </button>
        ) : null}
        {tariffFormState.mode === 'closed' ? (
          <a
            ref={mainAnchorRef}
            href={`#tariffs/edit/${encodeURIComponent(currentTariffKey)}`}
            onClick={(event) => onEditTariff(currentTariffKey, event)}
          >
            {currentLabel}
          </a>
        ) : null}
        {tariffFormState.mode !== 'closed' ? (
          <section aria-label="Tariff Form Surface">
            <h1>{tariffFormState.mode === 'edit' ? 'Edit Tariff' : 'Create Tariff'}</h1>
            <button
              type="button"
              onClick={() => {
                setCurrentTariffKey('provider-1::lidl plus');
                onSaveComplete('provider-1::lidl plus');
              }}
            >
              Save Tariff
            </button>
            <button
              type="button"
              onClick={() => { lateSave.finish = () => onSaveComplete('provider-1::lidl plus'); }}
            >
              Save Slowly
            </button>
            <button type="button" onClick={() => onSaveComplete(null)}>
              Delete Tariff
            </button>
            <button type="button" onClick={() => onCloseForm(tariffFormState.mode === 'create' ? 'create-cancel' : undefined)}>
              Cancel
            </button>
          </section>
        ) : null}
      </div>
    );
  },
}));
vi.mock('../features/charging-sessions', () => ({
  ChargingHistory: () => <div>Charging History</div>,
  SessionForm: () => <div>Session Form</div>,
  saveSession: vi.fn(),
}));
vi.mock('../features/analytics', () => ({ AnalyticsPage: () => <div>Analytics</div> }));
vi.mock('../shared/ui', () => ({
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
      {actionLabel ? (
        <button type="button" aria-label={actionLabel} onClick={onAction} ref={actionRef}>{actionLabel}</button>
      ) : action}
    </section>
  ),
  Navigation: ({
    activeTab,
    onTabChange,
  }: {
    activeTab: 'sessions' | 'tariffs' | 'analytics';
    onTabChange: (tab: 'sessions' | 'tariffs' | 'analytics') => void;
  }) => (
    <nav aria-label="Primary app navigation">
      <button type="button" aria-pressed={activeTab === 'sessions'} onClick={() => onTabChange('sessions')}>
        Sessions
      </button>
      <button type="button" aria-pressed={activeTab === 'tariffs'} onClick={() => onTabChange('tariffs')}>
        Tariffs
      </button>
      <button type="button" aria-pressed={activeTab === 'analytics'} onClick={() => onTabChange('analytics')}>
        Analytics
      </button>
    </nav>
  ),
  Slab: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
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
 * Test suite for app-owned tariff create/edit mode.
 *
 * Verifies tariff editing replaces the list surface and restores list context
 * after cancel or save.
 */
describe('App tariff editing', () => {
  const mockScrollTo = vi.fn();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState({ unrelated: 'keep-me' }, '', '/');
    vi.stubGlobal('scrollTo', mockScrollTo);
    Object.defineProperty(window, 'scrollY', {
      configurable: true,
      writable: true,
      value: 640,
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
      user: {
        id: 'user-1',
        email: 'driver@example.com',
        app_metadata: {},
        user_metadata: {},
        aud: 'authenticated',
        created_at: new Date().toISOString(),
      } as never,
      session: null,
      loading: false,
      signIn: vi.fn(),
      signOut: vi.fn().mockResolvedValue({ error: null }),
    });
  });

  it('hides the tariff list while edit mode is active and restores it on cancel', async () => {
    // Arrange: Render the authenticated app, switch to tariffs, and capture scroll.
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Tariffs' }));
    expect(await screen.findByRole('heading', { name: 'Tariffs' })).toBeInTheDocument();

    // Act: Activate the main card anchor, then click "Cancel".
    await user.click(screen.getByRole('link', { name: 'Open tariff Ionity Lidl' }));
    expect(await screen.findByRole('heading', { name: 'Edit Tariff' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Tariffs' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    // Assert: "Edit Tariff" replaces "Tariffs", then focus returns to the main card anchor.
    expect(await screen.findByRole('heading', { name: 'Tariffs' })).toBeInTheDocument();
    await waitFor(() => {
      expect(mockScrollTo).toHaveBeenCalledWith({ top: 640, behavior: 'auto' });
      expect(screen.getByRole('link', { name: 'Open tariff Ionity Lidl' })).toHaveFocus();
    });
  });

  it('returns ordinary create cancellation focus to the live Add Tariff action', async () => {
    // Arrange: Open ordinary creation from the list action.
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Tariffs' }));
    await user.click(await screen.findByRole('button', { name: 'Add Tariff' }));

    // Act: Cancel after the original Add action has unmounted.
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    // Assert: Focus returns to the re-rendered action instead of the tariff card.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add Tariff' })).toHaveFocus());
  });

  it('restores focus to the renamed tariff after save completes', async () => {
    // Arrange: Render tariffs with a logical tariff named "Lidl".
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Tariffs' }));
    expect(await screen.findByRole('heading', { name: 'Tariffs' })).toBeInTheDocument();

    // Act: Open edit from the main anchor and submit a mocked rename to "Lidl Plus".
    await user.click(screen.getByRole('link', { name: 'Open tariff Ionity Lidl' }));
    await user.click(screen.getByRole('button', { name: 'Save Tariff' }));

    // Assert: List mode returns and focus lands on the renamed main anchor.
    expect(await screen.findByRole('heading', { name: 'Tariffs' })).toBeInTheDocument();
    await waitFor(() => {
      expect(mockScrollTo).toHaveBeenCalledWith({ top: 640, behavior: 'auto' });
      expect(screen.getByRole('link', { name: 'Open tariff Ionity Lidl Plus' })).toHaveFocus();
    });
  });

  it('returns to the top of the list and the Add Tariff action after a tariff was deleted in the editor', async () => {
    // Arrange: Open the editor from a scrolled list.
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Tariffs' }));
    await user.click(await screen.findByRole('link', { name: 'Open tariff Ionity Lidl' }));

    // Act: Report that the tariff is gone.
    await user.click(screen.getByRole('button', { name: 'Delete Tariff' }));

    // Assert: The address of the deleted tariff is replaced, and focus does not need its card.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add Tariff' })).toHaveFocus());
    expect(mockScrollTo).toHaveBeenLastCalledWith({ top: 0, behavior: 'auto' });
    expect(window.location.hash).toBe('#tariffs');
  });

  it('keeps an editor opened with Forward when an earlier create save finishes late', async () => {
    // Arrange: Leave an editor with Back, then start saving a new tariff.
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Tariffs' }));
    await user.click(await screen.findByRole('link', { name: 'Open tariff Ionity Lidl' }));
    act(() => window.history.back());
    await user.click(await screen.findByRole('button', { name: 'Add Tariff' }));
    await user.click(screen.getByRole('button', { name: 'Save Slowly' }));
    act(() => window.history.forward());
    expect(await screen.findByRole('heading', { name: 'Edit Tariff' })).toBeInTheDocument();
    const { hash } = window.location;

    // Act
    act(() => lateSave.finish());

    // Assert
    expect(screen.getByRole('heading', { name: 'Edit Tariff' })).toBeInTheDocument();
    expect(window.location.hash).toBe(hash);
    expect(hash).toBe('#tariffs/edit/provider-1%3A%3Alidl');
  });

  it('closes an editor and clears pending tariff restoration when the user leaves the Tariffs tab', async () => {
    // Arrange: Open a tariff editor from the list.
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Tariffs' }));
    await user.click(screen.getByRole('link', { name: 'Open tariff Ionity Lidl' }));

    // Act: Select another top-level tab.
    await user.click(screen.getByRole('button', { name: 'Analytics' }));

    // Assert: The editor cannot remain stale behind a marked non-Tariffs entry.
    expect(screen.queryByRole('heading', { name: 'Edit Tariff' })).not.toBeInTheDocument();
    expect(window.location.hash).toBe('');
    expect(window.history.state).toMatchObject({ evAnalytics: { tab: 'analytics' } });
  });
});
