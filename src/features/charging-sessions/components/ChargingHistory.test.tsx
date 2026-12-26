import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { ChargingHistory } from './ChargingHistory';
import { db, type ChargingSession } from '../../../infra/db';
import { saveSession } from '../services/sessionService';
import * as sessionService from '../services/sessionService';
import { formatCurrency, formatKwh } from '../../../shared/lib';

vi.mock('../../auth', () => ({
  useAuth: () => ({ user: { id: 'user-1' } }),
}));

/**
 * Test suite for the charging history UI.
 *
 * Ensures newly saved sessions appear without a full reload, retain the
 * existing empty state, and render under stable month-group summaries derived
 * from the Dexie live-query subscription used by {@link useSessions}.
 */
describe('ChargingHistory', () => {
  type SessionOverrides =
    | Partial<Extract<ChargingSession, { session_mode: 'plan' }>>
    | Partial<Extract<ChargingSession, { session_mode: 'ad_hoc' }>>;

  const scrollIntoViewMock = vi.fn();
  const scrollToMock = vi.fn();
  const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
  const originalScrollTo = window.scrollTo;

  function buildSession(
    id: string,
    sessionTimestamp: string,
    overrides: SessionOverrides = {}
  ): ChargingSession {
    const timestamp = new Date(sessionTimestamp);

    return {
      id,
      user_id: 'user-1',
      session_timestamp: timestamp,
      provider_id: 'provider-1',
      provider_name_snapshot: 'Tesla',
      charging_plan_name_snapshot: 'Standard',
      charging_type: 'AC',
      kwh_billed: 12.5,
      total_cost: 5000,
      session_mode: 'plan',
      tariff_plan_id: 'plan-1',
      plan_selection_id: 'sel-1',
      price_snapshot: { label: 'Tesla Standard', kWhPrice: 40, sessionFee: 0 },
      pricing_context: 'standard',
      applied_price_per_kwh: 40,
      applied_ac_price_per_kwh: 40,
      applied_dc_price_per_kwh: 40,
      applied_roaming_ac_price_per_kwh: undefined,
      applied_roaming_dc_price_per_kwh: undefined,
      applied_monthly_base_fee: undefined,
      applied_session_fee: 0,
      created_at: timestamp,
      updated_at: timestamp,
      ...overrides,
    } as unknown as ChargingSession;
  }

  beforeEach(async () => {
    // Arrange: Start each test from a clean IndexedDB state.
    await db.delete();
    await db.open();
    await db.providers.add({
      id: 'provider-1',
      user_id: 'user-1',
      name: 'Tesla',
      created_at: new Date('2026-01-01T00:00:00.000Z'),
      updated_at: new Date('2026-01-01T00:00:00.000Z'),
    });
    // Saving a plan session requires its tariff version.
    await db.charging_plans.add({
      id: 'plan-1',
      user_id: 'user-1',
      provider_id: 'provider-1',
      name: 'Standard',
      valid_from: new Date('2026-01-01T00:00:00.000Z'),
      valid_to: null,
      ac_price_per_kwh: 40,
      dc_price_per_kwh: 40,
      monthly_base_fee: 0,
      session_fee: 0,
      created_at: new Date('2026-01-01T00:00:00.000Z'),
      updated_at: new Date('2026-01-01T00:00:00.000Z'),
    });
    scrollIntoViewMock.mockReset();
    scrollToMock.mockReset();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoViewMock,
    });
    vi.stubGlobal('scrollTo', scrollToMock);
  });

  afterEach(() => {
    // Unmount first: a pending effect may still scroll, and jsdom has no scrollIntoView.
    cleanup();
    vi.restoreAllMocks();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: originalScrollIntoView,
    });
    vi.stubGlobal('scrollTo', originalScrollTo);
  });

  it('retries a failed local history read after ready hydration and focuses the recovered row', async () => {
    // Arrange: A saved receipt exists, but its first owner-scoped read fails.
    await db.sessions.add(buildSession('saved', '2026-05-30T10:00:00.000Z'));
    const read = vi.spyOn(sessionService, 'getSessions').mockRejectedValueOnce(new Error('private diagnostic'));
    const onRetryHydration = vi.fn();
    const user = userEvent.setup();

    // Act: Let the local query settle after successful hydration.
    render(
      <ChargingHistory
        hydrationState={{ status: 'ready' }}
        onRetryHydration={onRetryHydration}
        onSelectSession={vi.fn()}
      />
    );
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());

    // Assert: Failure must never invite the owner to record a first session.
    expect(screen.queryByText('No Sessions Yet')).not.toBeInTheDocument();
    expect(screen.queryByText(/log your first session/)).not.toBeInTheDocument();
    expect(screen.queryByText(/private diagnostic/)).not.toBeInTheDocument();
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Charging history couldn’t be loaded.');
    await user.tab();
    expect(within(alert).getByRole('button', { name: 'Try again' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('button', { name: /Edit session Tesla/ })).toHaveFocus();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(2);
    expect(onRetryHydration).not.toHaveBeenCalled();
  });

  it('keeps focus through loading and a repeated failure, then focuses confirmed empty history', async () => {
    // Arrange: Delay the retry so its pending state is observable.
    const user = userEvent.setup();
    let rejectRead!: (error: Error) => void;
    const pending = new Promise<ChargingSession[]>((_, reject) => { rejectRead = reject; });
    vi.spyOn(sessionService, 'getSessions')
      .mockRejectedValueOnce(new Error('Read failed'))
      .mockReturnValueOnce(pending);
    render(<ChargingHistory hydrationState={{ status: 'ready' }} />);
    await screen.findByRole('alert');

    // Act: Retry with the keyboard while the local read is still unavailable.
    await user.tab();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('status')).toHaveFocus();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText('No Sessions Yet')).not.toBeInTheDocument();
    await act(async () => rejectRead(new Error('Still unavailable')));

    // Assert: The live retry is focused, and only the next successful read confirms zero.
    expect(await screen.findByRole('button', { name: 'Try again' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('heading', { name: 'No Sessions Yet' })).toHaveFocus();
  });

  it.each([
    undefined,
    { type: 'session', sessionId: 'saved' },
    { type: 'position', scrollY: 640, focusSessionId: 'saved' },
  ] as const)('does not reclaim focus if the user leaves during a retry with restoration %j', async (restorationRequest) => {
    // Arrange: An independent action remains available while reading history.
    const user = userEvent.setup();
    const onRestorationComplete = vi.fn();
    let resolveRead!: (sessions: ChargingSession[]) => void;
    const pending = new Promise<ChargingSession[]>((resolve) => { resolveRead = resolve; });
    vi.spyOn(sessionService, 'getSessions')
      .mockRejectedValueOnce(new Error('Read failed'))
      .mockReturnValueOnce(pending);
    render(
      <>
        <button>Add Session</button>
        <ChargingHistory
          onSelectSession={vi.fn()}
          restorationRequest={restorationRequest}
          onRestorationComplete={onRestorationComplete}
        />
      </>,
      { reactStrictMode: true },
    );

    // Act: Move away from the focused loading status before the rows return.
    await screen.findByRole('alert');
    await user.tab();
    await user.tab();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('status')).toHaveFocus();
    await user.tab({ shift: true });
    expect(screen.getByRole('button', { name: 'Add Session' })).toHaveFocus();
    scrollIntoViewMock.mockClear();
    await act(async () => resolveRead([buildSession('saved', '2026-05-30T10:00:00.000Z')]));

    // Assert: Recovery does not interrupt the next action.
    expect(await screen.findByRole('button', { name: /Edit session Tesla/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add Session' })).toHaveFocus();
    expect(scrollToMock).not.toHaveBeenCalled();
    expect(scrollIntoViewMock).not.toHaveBeenCalled();
    expect(onRestorationComplete).toHaveBeenCalledTimes(restorationRequest ? 1 : 0);
  });

  it.each(['session', 'position'] as const)('honors pending %s restoration when focus stays through retry', async (type) => {
    // Arrange: The form targeted an older receipt, not the first recovered card.
    const user = userEvent.setup();
    const onRestorationComplete = vi.fn();
    const focusedCards: string[] = [];
    await db.sessions.bulkAdd([
      buildSession('newest', '2026-05-31T10:00:00.000Z'),
      buildSession('saved', '2026-05-30T10:00:00.000Z', { provider_name_snapshot: 'Ionity' }),
    ]);
    vi.spyOn(sessionService, 'getSessions').mockRejectedValueOnce(new Error('Read failed'));
    render(
      <div onFocus={({ target }) => {
        if (target.dataset.sessionId) focusedCards.push(target.dataset.sessionId);
      }}>
        <ChargingHistory
          onSelectSession={vi.fn()}
          restorationRequest={type === 'session'
            ? { type, sessionId: 'saved' }
            : { type, scrollY: 640, focusSessionId: 'saved' }}
          onRestorationComplete={onRestorationComplete}
        />
      </div>
    );

    // Act: Retry without leaving the loading status.
    await screen.findByRole('alert');
    await user.tab();
    await user.keyboard('{Enter}');

    // Assert: The original form target and saved position still take precedence.
    expect(await screen.findByRole('button', { name: /Edit session Ionity/ })).toHaveFocus();
    expect(focusedCards).toEqual(['saved']);
    expect(onRestorationComplete).toHaveBeenCalledTimes(1);
    if (type === 'position') expect(scrollToMock).toHaveBeenCalledWith({ top: 640, behavior: 'auto' });
  });

  it('keeps rows editable without claiming upload success when only the pending lookup fails', async () => {
    // Arrange: The owner-scoped session read succeeds independently of the outbox.
    const user = userEvent.setup();
    const onSelectSession = vi.fn();
    const session = buildSession('saved', '2026-05-30T10:00:00.000Z');
    await db.sessions.add(session);
    const pendingLookup = vi.spyOn(db.sync_outbox, 'where').mockImplementation(() => {
      throw new Error('Pending lookup failed');
    });

    // Act: Open the readable receipt.
    render(<ChargingHistory onSelectSession={onSelectSession} />);
    await user.click(await screen.findByRole('button', { name: /Edit session Tesla/ }));

    // Assert: History does not infer a successful upload or hide the local row.
    expect(pendingLookup).toHaveBeenCalled();
    expect(onSelectSession).toHaveBeenCalledWith(session);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText(/synced/i)).not.toBeInTheDocument();
  });

  it('preserves the dedicated missing-receipt warning when the local read also fails', async () => {
    // Arrange: A missing receipt with queued changes requires its existing recovery path.
    vi.spyOn(sessionService, 'getSessions').mockRejectedValueOnce(new Error('Read failed'));
    const onRetryHydration = vi.fn();
    const user = userEvent.setup();
    render(<ChargingHistory
      hydrationState={{ status: 'failed', failureKind: 'missing_local_session' }}
      onRetryHydration={onRetryHydration}
    />);

    // Act: Use the existing receipt recovery action.
    const alert = await screen.findByRole('alert');
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));

    // Assert: The warning remains specific and the recovery request is unchanged.
    expect(alert).toHaveTextContent('A session needs recovery');
    expect(alert).toHaveTextContent('pending changes are still in the sync queue');
    expect(onRetryHydration).toHaveBeenCalledTimes(1);
  });

  it('keeps the empty state unchanged when there are no sessions', async () => {
    // Arrange: Render the history with an empty database.
    render(<ChargingHistory />);

    // Act: Wait for the empty state to appear.
    const emptyHeading = await screen.findByText('No Sessions Yet');

    // Assert: The existing empty state copy remains visible.
    expect(emptyHeading).toBeInTheDocument();
    expect(
      screen.getByText('Your charging history will appear here once you log your first session.')
    ).toBeInTheDocument();
  });

  it.each(['idle', 'loading'] as const)('keeps the empty history on its %s skeleton while sessions hydrate', async (status) => {
    // Arrange: render an empty local cache before or during remote session hydration.
    render(<ChargingHistory hydrationState={{ status }} />);

    // Act: wait for the local live query to settle.
    await waitFor(() => {
      expect(screen.queryByText('No Sessions Yet')).not.toBeInTheDocument();
    });

    // Assert: an unfinished hydration exposes one concise polite status while decorative skeletons stay hidden.
    expect(screen.getByRole('status')).toHaveTextContent('Loading charging sessions');
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(document.querySelector('.animate-pulse')).toHaveClass('motion-reduce:animate-none');
    expect(document.querySelectorAll('[aria-hidden="true"]')).toHaveLength(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps card interaction and numeric alignment contracts explicit', async () => {
    // Arrange: persist a session with visible date and optional SoC values.
    await act(async () => {
      await saveSession({
        session: buildSession('session-contracts', '2026-05-30T10:00:00.000Z', {
          start_soc_percentage: 21,
          end_soc_percentage: 78,
        }),
        mode: 'new',
      });
    });

    // Act: render an editable history card.
    render(<ChargingHistory onSelectSession={vi.fn()} />);
    const card = await screen.findByRole('button');

    // Assert: interaction feedback is constrained to fine hover pointers and reduced motion, while date/SoC scan consistently.
    expect(card).toHaveClass('[@media(hover:hover)_and_(pointer:fine)]:hover:bg-secondary/5');
    expect(card).toHaveClass('active:bg-secondary/10', 'focus-visible:ring-2', 'motion-reduce:transition-none');
    expect(screen.getByText('30.05.2026')).toHaveClass('tabular-nums');
    expect(screen.getByText('SoC 21% → 78%')).toHaveClass('tabular-nums');
  });

  it('shows a retryable error instead of an empty history when session hydration fails', async () => {
    // Arrange: render an empty local cache with a failed remote session hydration.
    const onRetryHydration = vi.fn();
    const user = userEvent.setup();
    render(
      <ChargingHistory
        hydrationState={{ status: 'failed', failureKind: 'invalid_data' }}
        onRetryHydration={onRetryHydration}
      />
    );

    // Act: wait for the failure state and request another attempt.
    const alert = await screen.findByRole('alert');
    const retryButton = screen.getByRole('button', { name: 'Try again' });
    await user.click(retryButton);

    // Assert: the user receives actionable, non-technical feedback instead of the normal empty state.
    expect(alert).toHaveTextContent('Sessions couldn’t be loaded');
    expect(alert).toHaveTextContent(
      'Your charging history is currently unavailable. Your saved data has not been changed. Try again, or check back later if the problem continues.'
    );
    expect(screen.queryByText('No Sessions Yet')).not.toBeInTheDocument();
    expect(retryButton).toHaveClass('min-h-[44px]');
    expect(onRetryHydration).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('explains a missing local receipt with cached sessions %s', async (cached) => {
    // Arrange: The missing row cannot be recovered by guessing from its queued payload.
    if (cached) await saveSession({ session: buildSession('unrelated', '2026-05-30T10:00:00.000Z'), mode: 'new' });

    // Act: Render the existing failure surface with the distinct recovery reason.
    render(<ChargingHistory hydrationState={{ status: 'failed', failureKind: 'missing_local_session' }} />);

    // Assert: Avoid promising success or exposing identifying information.
    const warning = await screen.findByText('A session needs recovery');
    expect(warning).toBeInTheDocument();
    expect(screen.getByText('The receipt is missing from this device. Its pending changes are still in the sync queue.')).toBeInTheDocument();
    if (cached) expect(screen.getByText('Tesla')).toBeInTheDocument();
    expect(screen.queryByText('No Sessions Yet')).not.toBeInTheDocument();
  });

  it('keeps cached sessions visible and warns when a refresh fails', async () => {
    // Arrange: save a local session before simulating a failed remote refresh.
    const onRetryHydration = vi.fn();
    const user = userEvent.setup();
    await act(async () => {
      await saveSession({ session: buildSession('session-cached-failure', '2026-05-30T10:00:00.000Z'), mode: 'new' });
    });

    render(
      <ChargingHistory
        hydrationState={{ status: 'failed', failureKind: 'network' }}
        onRetryHydration={onRetryHydration}
      />
    );

    // Act: wait for the local session and invoke the available retry action.
    expect(await screen.findByText('Tesla')).toBeInTheDocument();
    const warning = screen.getByRole('status');
    const retryButton = screen.getByRole('button', { name: 'Try again' });
    await user.click(retryButton);

    // Assert: cached data remains usable while the stale-data warning is announced politely.
    expect(warning).toHaveAttribute('aria-live', 'polite');
    expect(warning).toHaveTextContent('Sessions couldn’t be refreshed');
    expect(warning).toHaveTextContent(
      'Showing sessions saved on this device. Recent changes from another device may not be available.'
    );
    expect(retryButton).toHaveClass('min-h-[44px]');
    expect(onRetryHydration).toHaveBeenCalledTimes(1);
  });

  it('keeps cached sessions visible without a warning while another refresh is loading', async () => {
    // Arrange: save one local session while a new remote hydration attempt is in progress.
    await act(async () => {
      await saveSession({ session: buildSession('session-cached-loading', '2026-05-30T10:00:00.000Z'), mode: 'new' });
    });

    // Act: render the cached history in its loading state.
    render(<ChargingHistory hydrationState={{ status: 'loading' }} />);

    // Assert: a usable cache wins over the loading skeleton and no stale-data warning is needed.
    expect(await screen.findByText('Tesla')).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('renders a saved session after saveSession commits', async () => {
    // Arrange: Render the empty history first.
    render(<ChargingHistory />);
    expect(await screen.findByText('No Sessions Yet')).toBeInTheDocument();

    const session = buildSession('session-1', '2026-05-30T10:00:00.000Z');

    // Act: Save a session after the component is already mounted.
    await act(async () => {
      await saveSession({ session, mode: 'new' });
    });

    // Assert: The live query causes the history list to update.
    await waitFor(() => {
      expect(screen.getByText('Mai 2026')).toBeInTheDocument();
    });
    expect(screen.getByText('Tesla')).toBeInTheDocument();
    expect(screen.queryByText('Charging History')).not.toBeInTheDocument();
  });

  it('renders the billing provider as primary identity and a distinct CPO as secondary context', async () => {
    // Arrange: persist the real-world two-party ad-hoc identity example.
    const session = buildSession('session-cariqa', '2026-07-17T10:00:00.000Z', {
      session_mode: 'ad_hoc',
      provider_id: null,
      provider_name_snapshot: 'Cariqa',
      charging_plan_name_snapshot: 'Ad-Hoc',
      tariff_plan_id: null,
      plan_selection_id: null,
      pricing_context: 'ad_hoc',
      ad_hoc_pricing: {
        cpoName: 'TEAG',
        pricePerKwh: 59,
        pricePerSession: null,
        receiptUrl: null,
        notes: null,
      },
    });
    await act(async () => {
      await saveSession({ session, mode: 'new' });
    });

    // Act: render the history card from local persistence.
    render(<ChargingHistory />);

    // Assert: commercial roles are presented with the required hierarchy and copy.
    expect(await screen.findByText('Cariqa')).toBeInTheDocument();
    expect(screen.getByText('Operated by TEAG')).toBeInTheDocument();
    expect(screen.queryByText(/^TEAG$/)).not.toBeInTheDocument();
  });

  it('shows the saved ad-hoc DC type and price in the overview', async () => {
    // Arrange: persist a DC ad-hoc session with a historical price snapshot.
    const user = userEvent.setup();
    const onSelectSession = vi.fn();
    const session = buildSession('session-ad-hoc-dc', '2026-07-17T10:00:00.000Z', {
      session_mode: 'ad_hoc',
      provider_id: null,
      provider_name_snapshot: 'Cariqa',
      charging_plan_name_snapshot: 'Ad-Hoc',
      tariff_plan_id: null,
      plan_selection_id: null,
      charging_type: 'DC',
      pricing_context: 'ad_hoc',
      ad_hoc_pricing: {
        cpoName: 'TEAG',
        pricePerKwh: 59,
        pricePerSession: 199,
        receiptUrl: null,
        notes: null,
      },
      applied_price_per_kwh: 59,
      kwh_billed: 10,
      total_cost: 789,
    });
    await act(async () => {
      await saveSession({ session, mode: 'new' });
    });

    // Act: render the overview from the persisted local session.
    render(<ChargingHistory onSelectSession={onSelectSession} />);

    // Act: read the rendered DC type and reopen the persisted session from its card.
    const provider = await screen.findByText('Cariqa');
    const card = provider.closest('button');
    expect(card).not.toBeNull();
    await user.click(card!);

    // Assert: overview and edit callback retain DC and the saved pricing snapshot/cost.
    expect(screen.getByText(/Ad-Hoc • DC/)).toBeInTheDocument();
    expect(screen.getByText('7,89 €')).toBeInTheDocument();
    expect(screen.getByText(/Operated by TEAG/)).toBeInTheDocument();
    expect(onSelectSession).toHaveBeenCalledWith(expect.objectContaining({
      id: session.id,
      charging_type: 'DC',
      ad_hoc_pricing: expect.objectContaining({ pricePerKwh: 59, pricePerSession: 199 }),
      total_cost: 789,
    }));
  });

  it('omits unavailable or equivalent operator metadata without changing the billing identity', async () => {
    // Arrange: persist one missing-CPO session and one case/whitespace-equivalent session.
    await act(async () => {
      await saveSession({
        session: buildSession('session-no-cpo', '2026-07-17T10:00:00.000Z', {
          session_mode: 'ad_hoc',
          provider_id: null,
          provider_name_snapshot: 'Cariqa',
          charging_plan_name_snapshot: 'Ad-Hoc',
          tariff_plan_id: null,
          plan_selection_id: null,
          pricing_context: 'ad_hoc',
          ad_hoc_pricing: {
            cpoName: null,
            pricePerKwh: 59,
            pricePerSession: null,
            receiptUrl: null,
            notes: null,
          },
        }),
        mode: 'new',
      });
      await saveSession({
        session: buildSession('session-same-cpo', '2026-07-18T10:00:00.000Z', {
          session_mode: 'ad_hoc',
          provider_id: null,
          provider_name_snapshot: 'FastNet',
          charging_plan_name_snapshot: 'Ad-Hoc',
          tariff_plan_id: null,
          plan_selection_id: null,
          pricing_context: 'ad_hoc',
          ad_hoc_pricing: {
            cpoName: '  fastnet  ',
            pricePerKwh: 59,
            pricePerSession: null,
            receiptUrl: null,
            notes: null,
          },
        }),
        mode: 'new',
      });
    });

    // Act: render both canonical display cases.
    render(<ChargingHistory />);

    // Assert: no invented or duplicate operator line is shown.
    expect(await screen.findByText('Cariqa')).toBeInTheDocument();
    expect(screen.getByText('FastNet')).toBeInTheDocument();
    expect(screen.queryByText(/Operated by/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Unknown/i)).not.toBeInTheDocument();
  });

  it('keeps a long billing-provider name readable within the history card', async () => {
    // Arrange: persist an ad-hoc session with a deliberately long primary identity.
    const longName = 'A very long billing provider name used for cross-border charging receipts';
    await act(async () => {
      await saveSession({
        session: buildSession('session-long-provider', '2026-07-19T10:00:00.000Z', {
          session_mode: 'ad_hoc',
          provider_id: null,
          provider_name_snapshot: longName,
          charging_plan_name_snapshot: 'Ad-Hoc',
          tariff_plan_id: null,
          plan_selection_id: null,
          pricing_context: 'ad_hoc',
          ad_hoc_pricing: {
            cpoName: null,
            pricePerKwh: 59,
            pricePerSession: null,
            receiptUrl: null,
            notes: null,
          },
        }),
        mode: 'new',
      });
    });

    // Act: render the long identity.
    render(<ChargingHistory />);

    // Assert: the complete name remains visible and may wrap instead of overflowing.
    const heading = await screen.findByText(longName);
    expect(heading).toHaveClass('break-words');
    expect(heading.parentElement).toHaveClass('min-w-0');
  });

  it('keeps long saved values together in the same edit control with price break opportunities', async () => {
    // Arrange: persist a long snapshot label and a large recorded amount.
    const label = 'CrossBorderChargingNetworkCommercialStandard';
    const session = buildSession('session-long-values', '2026-07-19T10:00:00.000Z', {
      provider_name_snapshot: '',
      price_snapshot: { label, kWhPrice: 40, sessionFee: 0 },
      total_cost: 123456789,
      kwh_billed: 1234.56,
    });
    await saveSession({ session, mode: 'new' });
    const onSelectSession = vi.fn();
    const user = userEvent.setup();

    // Act: select the session through its displayed price.
    render(<ChargingHistory onSelectSession={onSelectSession} />);
    const card = await screen.findByRole('button', { name: /Edit session Unknown provider/ });
    const price = within(card).getByText(formatCurrency(session.total_cost));
    await user.click(price);

    // Assert: the full values survive wrapping and select the original session.
    expect(card).toHaveTextContent(`${label} • AC`);
    expect(card).toHaveTextContent('1.234,56 kWh');
    expect(card).toHaveAccessibleName(expect.stringContaining(formatCurrency(session.total_cost).replace(/\s/g, ' ')));
    expect(price.querySelectorAll('wbr')).toHaveLength(2);
    expect(onSelectSession).toHaveBeenCalledWith(expect.objectContaining({ id: session.id }));
  });

  it('renders month group labels and stable summaries while keeping session cards visible', async () => {
    // Arrange: Save sessions across two months, including explicit zero totals.
    render(<ChargingHistory />);
    expect(await screen.findByText('No Sessions Yet')).toBeInTheDocument();

    const maySession = buildSession('session-may', '2026-05-18T10:00:00.000Z', {
      total_cost: 2204,
      kwh_billed: 51.25,
    });
    const juneSessionOne = buildSession('session-june-1', '2026-06-01T10:00:00.000Z', {
      total_cost: 2200,
      kwh_billed: 51.75,
    });
    const juneSessionTwo = buildSession('session-june-2', '2026-06-03T10:00:00.000Z', {
      provider_name_snapshot: 'Ionity',
      total_cost: 0,
      kwh_billed: 0,
    });

    await act(async () => {
      await saveSession({ session: maySession, mode: 'new' });
      await saveSession({ session: juneSessionOne, mode: 'new' });
      await saveSession({ session: juneSessionTwo, mode: 'new' });
    });

    // Act: Wait for grouped month headings to render.
    await waitFor(() => {
      expect(screen.getByText('Juni 2026')).toBeInTheDocument();
    });

    // Assert: Group labels, compact summaries, and existing cards all remain visible.
    expect(screen.getByText('Mai 2026')).toBeInTheDocument();
    expect(screen.getByText('51,75 kWh · 22,00 €')).toBeInTheDocument();
    expect(screen.getByText('51,25 kWh · 22,04 €')).toBeInTheDocument();
    expect(screen.queryByText('2 Sessions · 22,00 € · 51,75 kWh')).not.toBeInTheDocument();
    expect(screen.queryByText('1 Session · 22,04 € · 51,25 kWh')).not.toBeInTheDocument();
    expect(screen.queryByText('2 Sessions')).not.toBeInTheDocument();
    expect(screen.getAllByText('Tesla')).toHaveLength(2);
    expect(screen.getByText('Ionity')).toBeInTheDocument();
    expect(screen.getByText('22,00 €')).toBeInTheDocument();
    expect(screen.getByText('0,00 €')).toBeInTheDocument();
  });

  it('uses level-two month headings and rich, distinguishable names for editable cards', async () => {
    // Arrange: save same-provider/same-date sessions with unavailable optional values.
    await act(async () => {
      await saveSession({
        session: buildSession('session-same-day-1', '2026-05-30T10:00:00.000Z', {
          total_cost: 500,
          kwh_billed: 12.5,
          charging_plan_name_snapshot: 'Standard',
          start_soc_percentage: undefined,
          end_soc_percentage: undefined,
        }),
        mode: 'new',
      });
      await saveSession({
        session: buildSession('session-same-day-2', '2026-05-30T16:00:00.000Z', {
          total_cost: 700,
          kwh_billed: 17.5,
          charging_plan_name_snapshot: 'Standard',
          start_soc_percentage: undefined,
          end_soc_percentage: undefined,
        }),
        mode: 'new',
      });
    });

    // Act: render the editable history.
    render(<ChargingHistory onSelectSession={vi.fn()} />);

    // Assert: month groups follow the page heading and card names contain actionable context.
    expect(await screen.findByRole('heading', { level: 2, name: 'Mai 2026' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 3, name: 'Mai 2026' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Tesla' })).not.toBeInTheDocument();
    const firstCard = document.querySelector<HTMLButtonElement>('[data-session-id="session-same-day-1"]');
    const secondCard = document.querySelector<HTMLButtonElement>('[data-session-id="session-same-day-2"]');
    expect(firstCard).not.toBeNull();
    expect(secondCard).not.toBeNull();
    if (firstCard == null || secondCard == null) {
      throw new Error('Expected both same-day session cards to render');
    }
    const firstLocalTime = new Date('2026-05-30T10:00:00.000Z').toLocaleTimeString('de-DE', {
      hour: '2-digit',
      minute: '2-digit',
    });
    const secondLocalTime = new Date('2026-05-30T16:00:00.000Z').toLocaleTimeString('de-DE', {
      hour: '2-digit',
      minute: '2-digit',
    });
    expect(firstCard).toHaveAccessibleName(expect.stringContaining(`Edit session Tesla on 30.05.2026 at ${firstLocalTime}`));
    expect(firstCard).toHaveAccessibleName(expect.stringContaining('Tesla Standard AC'));
    expect(firstCard).toHaveAccessibleName(expect.stringContaining('cost 5,00 €'));
    expect(firstCard).toHaveAccessibleName(expect.stringContaining(`energy ${formatKwh(12.5)} kWh`));
    expect(secondCard).toHaveAccessibleName(expect.stringContaining(`Edit session Tesla on 30.05.2026 at ${secondLocalTime}`));
    expect(secondCard).toHaveAccessibleName(expect.stringContaining('Tesla Standard AC'));
    expect(secondCard).toHaveAccessibleName(expect.stringContaining('cost 7,00 €'));
    expect(secondCard).toHaveAccessibleName(expect.stringContaining(`energy ${formatKwh(17.5)} kWh`));
    expect(firstCard).not.toHaveAccessibleName(expect.stringMatching(/SoC.*0/));
    expect(firstCard.getAttribute('aria-label')).not.toBe(secondCard.getAttribute('aria-label'));
  });

  it('keeps session cards non-interactive when no selection handler is provided', async () => {
    // Arrange: render the history without an edit handler and persist one session.
    render(<ChargingHistory />);
    expect(await screen.findByText('No Sessions Yet')).toBeInTheDocument();

    const session = buildSession('session-static', '2026-05-30T10:00:00.000Z');
    await act(async () => {
      await saveSession({ session, mode: 'new' });
    });

    // Act: wait for the saved card content to appear.
    await waitFor(() => {
      expect(screen.getByText('Mai 2026')).toBeInTheDocument();
    });

    // Assert: the card stays visible without exposing an inert button.
    expect(screen.queryByRole('button', {
      name: /Edit session Tesla/,
    })).not.toBeInTheDocument();
    expect(screen.getByText('Tesla')).toBeInTheDocument();
  });

  it('shows an unavailable date for a malformed locally stored timestamp', async () => {
    // Arrange: persist valid and malformed records as they may exist in the local cache.
    const validSession = buildSession('session-valid-timestamp', '2026-05-30T10:00:00.000Z');
    const malformedSession = {
      ...buildSession('session-invalid-timestamp', '2026-05-30T10:00:00.000Z'),
      session_timestamp: 'not-a-date',
    } as unknown as ChargingSession;
    await db.sessions.bulkAdd([validSession, malformedSession]);
    render(<ChargingHistory onSelectSession={vi.fn()} />);

    // Act: wait for both cached cards to render.
    const malformedCard = await waitFor(() => {
      const card = document.querySelector<HTMLButtonElement>('[data-session-id="session-invalid-timestamp"]');
      expect(card).not.toBeNull();
      return card as HTMLButtonElement;
    });

    // Assert: malformed dates have clear copy and their action name has no invented time.
    expect(malformedCard).toHaveTextContent('Date unavailable');
    expect(malformedCard).toHaveAccessibleName(expect.stringContaining('on Date unavailable'));
    expect(malformedCard.getAttribute('aria-label')).not.toMatch(/ at \d{2}:\d{2}/);
    const validCard = document.querySelector<HTMLButtonElement>('[data-session-id="session-valid-timestamp"]');
    expect(validCard).not.toBeNull();
    expect(validCard).toHaveTextContent('30.05.2026');
    expect(validCard).toHaveAccessibleName(expect.stringContaining('30.05.2026 at'));
  });

  it('emits the selected session when a history card is clicked', async () => {
    // Arrange: render and persist one visible session.
    const user = userEvent.setup();
    const onSelectSession = vi.fn();
    render(<ChargingHistory onSelectSession={onSelectSession} />);
    expect(await screen.findByText('No Sessions Yet')).toBeInTheDocument();

    const session = buildSession('session-click', '2026-05-30T10:00:00.000Z');
    await act(async () => {
      await saveSession({ session, mode: 'new' });
    });

    const trigger = await screen.findByRole('button', {
      name: /Edit session Tesla/,
    });

    // Act: inspect the interactive card shell, then activate it.
    const slab = trigger.parentElement;
    await user.click(trigger);

    // Assert: only the button owns card padding and the session is emitted.
    expect(slab).not.toHaveClass('p-8');
    expect(onSelectSession).toHaveBeenCalledWith(expect.objectContaining({
      id: 'session-click',
    }));
  });

  it('emits the selected session from an accessible card button with keyboard activation', async () => {
    // Arrange: render and persist one visible session.
    const user = userEvent.setup();
    const onSelectSession = vi.fn();
    render(<ChargingHistory onSelectSession={onSelectSession} />);
    expect(await screen.findByText('No Sessions Yet')).toBeInTheDocument();

    const session = buildSession('session-edit', '2026-05-30T10:00:00.000Z');
    await act(async () => {
      await saveSession({ session, mode: 'new' });
    });

    const trigger = await screen.findByRole('button', {
      name: /Edit session Tesla/,
    });

    // Act: focus with Tab and activate with Enter, then Space.
    await user.tab();
    expect(trigger).toHaveFocus();

    await user.keyboard('{Enter}');
    await user.keyboard(' ');

    // Assert: native button behavior emits the exact selected session for both keys.
    expect(onSelectSession).toHaveBeenNthCalledWith(1, expect.objectContaining({
      id: 'session-edit',
    }));
    expect(onSelectSession).toHaveBeenNthCalledWith(2, expect.objectContaining({
      id: 'session-edit',
    }));
  });

  it('restores a requested session after the live query renders it, then completes once', async () => {
    // Arrange: render with a pending restore target before the session exists.
    const onRestorationComplete = vi.fn();
    render(
      <ChargingHistory
        onSelectSession={vi.fn()}
        restorationRequest={{
          type: 'session',
          sessionId: 'session-restore',
        }}
        onRestorationComplete={onRestorationComplete}
      />
    );
    expect(await screen.findByText('No Sessions Yet')).toBeInTheDocument();

    const session = buildSession('session-restore', '2026-05-30T10:00:00.000Z');

    // Act: save the target session after the component has already subscribed.
    await act(async () => {
      await saveSession({ session, mode: 'new' });
    });

    const trigger = await screen.findByRole('button', {
      name: /Edit session Tesla/,
    });

    // Assert: restoration waits for the card, avoids smooth scrolling, focuses it, and completes once.
    await waitFor(() => {
      expect(scrollIntoViewMock).toHaveBeenCalledWith({
        behavior: 'auto',
        block: 'center',
      });
    });
    expect(trigger).toHaveFocus();
    expect(onRestorationComplete).toHaveBeenCalledTimes(1);
    expect(trigger).toHaveAttribute('data-session-id', 'session-restore');
  });

  it('does not complete restoration until the requested session exists', async () => {
    // Arrange: render with a restore target that is not yet present.
    const onRestorationComplete = vi.fn();
    render(
      <ChargingHistory
        restorationRequest={{
          type: 'session',
          sessionId: 'session-missing',
        }}
        onRestorationComplete={onRestorationComplete}
      />
    );
    expect(await screen.findByText('No Sessions Yet')).toBeInTheDocument();

    const otherSession = buildSession('session-other', '2026-05-30T10:00:00.000Z');

    // Act: save a different session so the list re-renders without the target.
    await act(async () => {
      await saveSession({ session: otherSession, mode: 'new' });
    });

    await screen.findByText('Tesla');

    // Assert: nothing restores or completes until the requested target appears.
    expect(scrollIntoViewMock).not.toHaveBeenCalled();
    expect(onRestorationComplete).not.toHaveBeenCalled();
  });

  it('runs restoration once per request even if the same target re-renders again', async () => {
    // Arrange: save the target before mounting so the first render can restore immediately.
    const onRestorationComplete = vi.fn();
    const session = buildSession('session-once', '2026-05-30T10:00:00.000Z');
    await act(async () => {
      await saveSession({ session, mode: 'new' });
    });

    const { rerender } = render(
      <ChargingHistory
        onSelectSession={vi.fn()}
        restorationRequest={{
          type: 'session',
          sessionId: 'session-once',
        }}
        onRestorationComplete={onRestorationComplete}
      />
    );

    await screen.findByRole('button', {
      name: /Edit session Tesla/,
    });

    await waitFor(() => {
      expect(onRestorationComplete).toHaveBeenCalledTimes(1);
    });

    // Act: re-render with the same request object contents after the card already exists.
    rerender(
      <ChargingHistory
        onSelectSession={vi.fn()}
        restorationRequest={{
          type: 'session',
          sessionId: 'session-once',
        }}
        onRestorationComplete={onRestorationComplete}
      />
    );

    // Assert: the same restore request is not re-applied.
    await waitFor(() => {
      expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
    });
    expect(onRestorationComplete).toHaveBeenCalledTimes(1);
  });

  it('allows a new implicit restoration request for the same session after the prior request is cleared', async () => {
    // Arrange: render one visible session and complete an initial implicit restoration.
    const onRestorationComplete = vi.fn();
    const session = buildSession('session-repeat', '2026-05-30T10:00:00.000Z');
    await act(async () => {
      await saveSession({ session, mode: 'new' });
    });

    const { rerender } = render(
      <ChargingHistory
        onSelectSession={vi.fn()}
        restorationRequest={{
          type: 'session',
          sessionId: 'session-repeat',
        }}
        onRestorationComplete={onRestorationComplete}
      />
    );

    await screen.findByRole('button', {
      name: /Edit session Tesla/,
    });
    await waitFor(() => {
      expect(onRestorationComplete).toHaveBeenCalledTimes(1);
    });

    // Act: clear the request, then issue a fresh implicit request for the same session.
    rerender(<ChargingHistory onSelectSession={vi.fn()} />);
    rerender(
      <ChargingHistory
        onSelectSession={vi.fn()}
        restorationRequest={{
          type: 'session',
          sessionId: 'session-repeat',
        }}
        onRestorationComplete={onRestorationComplete}
      />
    );

    // Assert: the second request is treated as a new attempt.
    await waitFor(() => {
      expect(scrollIntoViewMock).toHaveBeenCalledTimes(2);
    });
    expect(onRestorationComplete).toHaveBeenCalledTimes(2);
  });

  it('does not re-run an explicit restoration request key after a different request completes', async () => {
    // Arrange: save two sessions to exercise explicit dedupe across interleaved requests.
    const onRestorationComplete = vi.fn();
    await act(async () => {
      await saveSession({ session: buildSession('session-a', '2026-05-30T10:00:00.000Z'), mode: 'new' });
      await saveSession({
        session: buildSession('session-b', '2026-05-31T10:00:00.000Z', {
          provider_name_snapshot: 'Ionity',
        }),
        mode: 'new',
      });
    });

    const { rerender } = render(
      <ChargingHistory
        onSelectSession={vi.fn()}
        restorationRequest={{
          type: 'session',
          sessionId: 'session-a',
          requestKey: 'restore-a',
        }}
        onRestorationComplete={onRestorationComplete}
      />
    );

    await screen.findByRole('button', {
      name: /Edit session Tesla/,
    });
    await waitFor(() => {
      expect(onRestorationComplete).toHaveBeenCalledTimes(1);
    });

    rerender(
      <ChargingHistory
        onSelectSession={vi.fn()}
        restorationRequest={{
          type: 'session',
          sessionId: 'session-b',
          requestKey: 'restore-b',
        }}
        onRestorationComplete={onRestorationComplete}
      />
    );
    await waitFor(() => {
      expect(onRestorationComplete).toHaveBeenCalledTimes(2);
    });

    // Act: issue the original explicit request key again.
    rerender(
      <ChargingHistory
        onSelectSession={vi.fn()}
        restorationRequest={{
          type: 'session',
          sessionId: 'session-a',
          requestKey: 'restore-a',
        }}
        onRestorationComplete={onRestorationComplete}
      />
    );

    // Assert: explicit request keys are one-shot even after other requests complete.
    await waitFor(() => {
      expect(scrollIntoViewMock).toHaveBeenCalledTimes(2);
    });
    expect(onRestorationComplete).toHaveBeenCalledTimes(2);
  });

  it('restores a saved scroll position immediately and optionally focuses the prior session card', async () => {
    // Arrange: save one session so the focus target exists.
    const onRestorationComplete = vi.fn();
    const session = buildSession('session-position', '2026-05-30T10:00:00.000Z');
    await act(async () => {
      await saveSession({ session, mode: 'new' });
    });

    // Act: render history with a position-based restoration request.
    render(
      <ChargingHistory
        onSelectSession={vi.fn()}
        restorationRequest={{
          type: 'position',
          scrollY: 640,
          focusSessionId: 'session-position',
        }}
        onRestorationComplete={onRestorationComplete}
      />
    );

    const trigger = await screen.findByRole('button', {
      name: /Edit session Tesla/,
    });

    // Assert: the previous window offset is restored without smooth scrolling and the card regains focus.
    await waitFor(() => {
      expect(scrollToMock).toHaveBeenCalledWith({ top: 640, behavior: 'auto' });
    });
    expect(trigger).toHaveFocus();
    expect(onRestorationComplete).toHaveBeenCalledTimes(1);
    expect(scrollIntoViewMock).not.toHaveBeenCalled();
  });

  it('waits for the requested focus card before running a position restoration', async () => {
    // Arrange: render with a pending position restore that also wants to refocus a session card.
    const onRestorationComplete = vi.fn();
    render(
      <ChargingHistory
        onSelectSession={vi.fn()}
        restorationRequest={{
          type: 'position',
          scrollY: 640,
          focusSessionId: 'session-delayed-focus',
        }}
        onRestorationComplete={onRestorationComplete}
      />
    );
    expect(await screen.findByText('No Sessions Yet')).toBeInTheDocument();

    // Assert: nothing restores until the focus target exists.
    expect(scrollToMock).not.toHaveBeenCalled();
    expect(onRestorationComplete).not.toHaveBeenCalled();

    // Act: save the requested session after the component has mounted.
    await act(async () => {
      await saveSession({ session: buildSession('session-delayed-focus', '2026-05-30T10:00:00.000Z'), mode: 'new' });
    });

    const trigger = await screen.findByRole('button', {
      name: /Edit session Tesla/,
    });

    // Assert: the request restores position only after the card can also take focus.
    await waitFor(() => {
      expect(scrollToMock).toHaveBeenCalledWith({ top: 640, behavior: 'auto' });
    });
    expect(trigger).toHaveFocus();
    expect(onRestorationComplete).toHaveBeenCalledTimes(1);
  });

  it('completes a position-only restoration request after the loading state settles, even when history is empty', async () => {
    // Arrange: render with a position request before the live query has produced any cards.
    const onRestorationComplete = vi.fn();
    render(
      <ChargingHistory
        onSelectSession={vi.fn()}
        restorationRequest={{
          type: 'position',
          scrollY: 420,
        }}
        onRestorationComplete={onRestorationComplete}
      />
    );
    expect(await screen.findByText('No Sessions Yet')).toBeInTheDocument();

    // Assert: once loading settles, the request restores position and clears even without cards.
    await waitFor(() => {
      expect(scrollToMock).toHaveBeenCalledWith({ top: 420, behavior: 'auto' });
    });
    expect(onRestorationComplete).toHaveBeenCalledTimes(1);
  });
});
