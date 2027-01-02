import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { applyDeviceProfile } from '../../../test/deviceProfile';
import { TariffList } from './TariffList';
import { useChargingPlans } from '../hooks/useChargingPlans';
import { useProviders } from '../hooks/useProviders';
import { useUtcToday } from '../hooks/useUtcToday';
import { useAuth } from '../../auth';
import type { ChargingPlan, Provider } from '../../../infra/db';
import { buildLogicalTariffs, type LogicalTariff } from '../model/logicalTariffs';
import { AddPaidTariffOverlapError, evaluatePaidTariffSwitch } from '../model/paidTariffSwitch';
import type { TariffChange } from '../model/tariffChanges';
import { DuplicateProviderNameError } from '../services/providerService';
import type { TariffVersionEditorProps } from './TariffVersionEditor';

let mockedCreatePlanOverrides: Partial<ChargingPlan> = {};
let mockedStagedProvider: { id: string; name: string } | undefined;
let replaceSubmitDuringAsyncOpen = false;
let useInitialValuesForCreateSubmission = false;
let latestInitialValues: Partial<ChargingPlan> | undefined;

vi.mock('../hooks/useChargingPlans');
vi.mock('../hooks/useProviders');
vi.mock('../hooks/useUtcToday');
vi.mock('../../auth');
vi.mock('./TariffForm', () => ({
  TariffForm: (props: unknown) => {
    const resolved = props as {
      initialValues?: Partial<ChargingPlan>;
      onCancel?: () => void;
      onSubmit?: (submission: unknown) => Promise<void>;
    };
    latestInitialValues = resolved.initialValues;
    const [error, setError] = useState<string | null>(null);
    const [submitVersion, setSubmitVersion] = useState(0);

    const handleSubmit = async () => {
      if (replaceSubmitDuringAsyncOpen) {
        setSubmitVersion((version) => version + 1);
      }
      try {
          const initialValues = useInitialValuesForCreateSubmission ? resolved.initialValues : undefined;
          const submission = {
            plan: buildPlan({
              id: initialValues ? 'cloned-created-plan' : 'created-plan',
              user_id: '',
              provider_id: initialValues?.provider_id ?? 'p1',
              name: initialValues?.name ?? 'Created Tariff',
              valid_from: initialValues ? utc('2026-10-01') : utc('2026-01-01'),
              ac_price_per_kwh: initialValues?.ac_price_per_kwh,
              dc_price_per_kwh: initialValues?.dc_price_per_kwh,
              roaming_ac_price_per_kwh: initialValues?.roaming_ac_price_per_kwh,
              roaming_dc_price_per_kwh: initialValues?.roaming_dc_price_per_kwh,
              monthly_base_fee: initialValues?.monthly_base_fee,
              session_fee: initialValues?.session_fee,
              affiliation: initialValues?.affiliation,
              notes: initialValues?.notes,
              ...mockedCreatePlanOverrides,
            }),
            ...(mockedStagedProvider ? { stagedProvider: mockedStagedProvider } : {}),
          } as const;
          await resolved.onSubmit?.(submission);
      } catch (submissionError) {
        setError(submissionError instanceof Error ? submissionError.message : 'Failed');
      }
    };

    return (
      <div>
        Tariff Form
        {resolved.initialValues?.name ? `:${resolved.initialValues.name}` : ''}
        {error && <div role="alert">{error}</div>}
        <button key={submitVersion} type="submit" onClick={handleSubmit}>Submit</button>
        <button type="button" onClick={resolved.onCancel}>Cancel</button>
      </div>
    );
  },
}));
vi.mock('./TariffVersionEditor', () => ({
  TariffVersionEditor: ({ opened, tariffLabel, onCancel }: TariffVersionEditorProps) => (
    <div>
      Tariff Editor:{opened.kind}:{opened.version.id}:{tariffLabel}
      <button type="button" onClick={onCancel}>Cancel</button>
    </div>
  ),
}));
vi.mock('./TemporaryPromotionForm', () => ({
  TemporaryPromotionForm: (props: unknown) => {
    const resolved = props as { onCancel?: () => void };
    return (
      <div>
        Temporary Promotion Form
        <button type="button" onClick={resolved.onCancel}>Cancel</button>
      </div>
    );
  },
}));

const utc = (value: string): Date => new Date(`${value}T00:00:00.000Z`);

const buildPlan = (overrides: Partial<ChargingPlan> = {}): ChargingPlan => ({
  id: overrides.id ?? 'plan-1',
  user_id: overrides.user_id ?? 'user-1',
  provider_id: overrides.provider_id ?? 'provider-1',
  name: overrides.name ?? 'Lidl',
  valid_from: overrides.valid_from ?? utc('2026-01-01'),
  valid_to: overrides.valid_to ?? null,
  ac_price_per_kwh: overrides.ac_price_per_kwh,
  dc_price_per_kwh: overrides.dc_price_per_kwh,
  roaming_ac_price_per_kwh: overrides.roaming_ac_price_per_kwh,
  roaming_dc_price_per_kwh: overrides.roaming_dc_price_per_kwh,
  monthly_base_fee: overrides.monthly_base_fee ?? 0,
  session_fee: overrides.session_fee ?? 0,
  affiliation: overrides.affiliation,
  notes: overrides.notes,
  created_at: overrides.created_at ?? utc('2026-01-01'),
  updated_at: overrides.updated_at ?? utc('2026-01-01'),
  deleted_at: overrides.deleted_at,
});

function addConflict(candidate: ChargingPlan, versions: ChargingPlan[]) {
  const decision = evaluatePaidTariffSwitch(candidate, versions, utc('2026-08-16'));
  if (decision.kind === 'none') throw new Error('Expected the submitted tariff to overlap.');
  return new AddPaidTariffOverlapError(candidate, decision);
}

const buildLogicalTariff = (overrides: Partial<LogicalTariff> = {}): LogicalTariff => {
  const baseline = buildPlan({
    id: 'baseline',
    provider_id: 'p1',
    name: 'Lidl',
    valid_from: utc('2026-01-01'),
    valid_to: utc('2026-08-15'),
    ac_price_per_kwh: 29,
    dc_price_per_kwh: 49,
    monthly_base_fee: 0,
    session_fee: 0,
  });
  const successor = buildPlan({
    id: 'successor',
    provider_id: 'p1',
    name: 'Lidl',
    valid_from: utc('2026-08-15'),
    ac_price_per_kwh: 35,
    dc_price_per_kwh: 55,
    monthly_base_fee: 0,
    session_fee: 0,
  });

  return {
    key: overrides.key ?? 'p1::lidl',
    providerId: overrides.providerId ?? 'p1',
    name: overrides.name ?? 'Lidl',
    versions: overrides.versions ?? [baseline, successor],
    priceVersions: overrides.priceVersions ?? overrides.versions ?? [baseline, successor],
    currentVersion: overrides.currentVersion ?? baseline,
    nextVersion: overrides.nextVersion === undefined ? successor : overrides.nextVersion,
    shownVersion: overrides.shownVersion ?? overrides.currentVersion ?? baseline,
    dateLabels: overrides.dateLabels ?? [],
    endsToday: overrides.endsToday ?? false,
    upcomingVisibility: overrides.upcomingVisibility ?? { kind: 'none' },
    lifecycle: overrides.lifecycle ?? {
      kind: 'current',
      finalEffectiveVersion: successor,
      finalActiveDate: null,
    },
    history: overrides.history ?? [],
  };
};

type ChargingPlansHookValue = ReturnType<typeof useChargingPlans>;
/** The tariff to end in a paid switch, with the versions shown when the switch was offered. */
const openedIncumbent = (incumbent: ChargingPlan) => ({
  userId: 'user-1',
  providerId: incumbent.provider_id,
  name: incumbent.name,
  openedVersions: [{
    id: incumbent.id, updated_at: incumbent.updated_at, valid_from: incumbent.valid_from, valid_to: null,
  }],
});

const buildHookValue = (
  overrides: Partial<ChargingPlansHookValue> = {},
): ChargingPlansHookValue => {
  const logicalTariff = buildLogicalTariff();

  return {
    planVersions: overrides.planVersions ?? logicalTariff.versions,
    logicalTariffs: overrides.logicalTariffs ?? [logicalTariff],
    isLoading: overrides.isLoading ?? false,
    changeTariff: overrides.changeTariff ?? vi.fn(),
  };
};

const renderTariffList = (
  props: Partial<React.ComponentProps<typeof TariffList>> = {},
) => render(
  <TariffList
    tariffFormState={props.tariffFormState ?? { mode: 'closed' }}
    restorationRequest={props.restorationRequest}
    onCreateTariff={props.onCreateTariff ?? vi.fn()}
    getTariffEditHref={props.getTariffEditHref ?? ((key) => `#tariffs/edit/${encodeURIComponent(key)}`)}
    onEditTariff={props.onEditTariff ?? vi.fn()}
    onSwitchTariffPrices={props.onSwitchTariffPrices ?? vi.fn()}
    tariffLocationHydration={props.tariffLocationHydration ?? {
      providers: { status: 'ready' }, chargingPlans: { status: 'ready' }, onRetry: vi.fn(),
    }}
    onCloseForm={props.onCloseForm ?? vi.fn()}
    onSaveComplete={props.onSaveComplete ?? vi.fn()}
    onRestorationComplete={props.onRestorationComplete ?? vi.fn()}
    recoveryExclusion={props.recoveryExclusion}
    onModalStateChange={props.onModalStateChange}
  />,
);

const tariffListElement = (
  props: Partial<React.ComponentProps<typeof TariffList>> = {},
) => (
  <TariffList
    tariffFormState={props.tariffFormState ?? { mode: 'closed' }}
    restorationRequest={props.restorationRequest}
    onCreateTariff={props.onCreateTariff ?? vi.fn()}
    getTariffEditHref={props.getTariffEditHref ?? ((key) => `#tariffs/edit/${encodeURIComponent(key)}`)}
    onEditTariff={props.onEditTariff ?? vi.fn()}
    onSwitchTariffPrices={props.onSwitchTariffPrices ?? vi.fn()}
    tariffLocationHydration={props.tariffLocationHydration ?? {
      providers: { status: 'ready' }, chargingPlans: { status: 'ready' }, onRetry: vi.fn(),
    }}
    onCloseForm={props.onCloseForm ?? vi.fn()}
    onSaveComplete={props.onSaveComplete ?? vi.fn()}
    onRestorationComplete={props.onRestorationComplete ?? vi.fn()}
    recoveryExclusion={props.recoveryExclusion}
    onModalStateChange={props.onModalStateChange}
  />
);

function TariffListCreateHarness(): React.ReactElement {
  const [tariffFormState, setTariffFormState] = useState<{ mode: 'closed' } | { mode: 'create' }>({ mode: 'closed' });

  return (
    <TariffList
      tariffFormState={tariffFormState}
      onCreateTariff={() => setTariffFormState({ mode: 'create' })}
      getTariffEditHref={(key) => `#tariffs/edit/${encodeURIComponent(key)}`}
      onEditTariff={vi.fn()}
      onSwitchTariffPrices={vi.fn()}
      tariffLocationHydration={{ providers: { status: 'ready' }, chargingPlans: { status: 'ready' }, onRetry: vi.fn() }}
      onCloseForm={() => setTariffFormState({ mode: 'closed' })}
      onSaveComplete={vi.fn()}
      onRestorationComplete={vi.fn()}
    />
  );
}

async function openMenuAndChoose(label: string): Promise<void> {
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: /tariff actions for ionity lidl/i }));
  await user.click(screen.getByRole('button', { name: new RegExp(label, 'i') }));
}

/**
 * Test suite for grouped logical-tariff overview cards and unified edit workflows.
 *
 * Verifies grouped list rendering, app-owned create/edit mode, remaining menu
 * actions, and focused restoration after cancel/save.
 */
describe('TariffList', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    applyDeviceProfile('touch');
    mockedCreatePlanOverrides = {};
    mockedStagedProvider = undefined;
    replaceSubmitDuringAsyncOpen = false;
    useInitialValuesForCreateSubmission = false;
    latestInitialValues = undefined;
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue());
    vi.mocked(useUtcToday).mockReturnValue(utc('2026-08-16'));
    vi.stubGlobal('scrollTo', vi.fn());
    vi.mocked(useProviders).mockReturnValue({
      providers: [
        {
          id: 'p1',
          name: 'Ionity',
          user_id: 'user-1',
          created_at: utc('2026-01-01'),
          updated_at: utc('2026-01-01'),
        },
      ],
      isLoading: false,
    });
    vi.mocked(useAuth).mockReturnValue({
      user: {
        id: 'user-1',
        email: 'test@example.com',
        app_metadata: {},
        user_metadata: {},
        aud: 'authenticated',
        created_at: '2026-01-01T00:00:00.000Z',
      } as never,
      session: null,
      loading: false,
      signIn: vi.fn(),
      signOut: vi.fn(),
    });
  });

  it('renders one navigable card for all versions and displays the current price in its main anchor', () => {
    // Arrange: Expose one logical tariff with current and upcoming versions.
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue());

    // Act: Render the grouped tariff list.
    renderTariffList();

    // Assert: The list shows one grouped main anchor and the current price.
    expect(screen.queryByRole('link', { name: /^Edit /i })).not.toBeInTheDocument();
    const mainAnchor = screen.getByRole('link', { name: /open tariff ionity lidl/i });
    expect(mainAnchor).toContainElement(screen.getByRole('heading', { name: 'Ionity', level: 2 }));
    expect(mainAnchor).toHaveTextContent('0,29 €');
    expect(screen.getByText('0,29 €')).toBeInTheDocument();
  });

  it('uses the provider identity in the mobile action-sheet header while retaining the full accessible label', async () => {
    // Arrange: Render a combined provider and tariff label on the compact touch profile.
    vi.mocked(useProviders).mockReturnValue({
      providers: [{
        id: 'p1', name: 'EnBW', user_id: 'user-1', created_at: utc('2026-01-01'), updated_at: utc('2026-01-01'),
      }],
      isLoading: false,
    });
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      logicalTariffs: [buildLogicalTariff({ name: 'mobility+ ADAC Full' })],
    }));
    const user = userEvent.setup();

    renderTariffList();

    // Act: Open the compact action sheet for the combined logical tariff.
    await user.click(screen.getByRole('button', { name: 'Tariff actions for EnBW mobility+ ADAC Full' }));

    // Assert: Accessible naming stays complete while the visible identity is provider-only.
    expect(screen.getByRole('dialog', { name: 'Tariff actions for EnBW mobility+ ADAC Full' })).toBeInTheDocument();
    expect(within(screen.getByRole('dialog', { name: 'Tariff actions for EnBW mobility+ ADAC Full' }))
      .getByRole('heading', { name: 'EnBW', level: 2 })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'EnBW mobility+ ADAC Full', level: 2 })).not.toBeInTheDocument();
  });

  it('hides optional fee rows that have no current value', () => {
    // Arrange: Render a logical tariff whose current version only has per-kWh prices.
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      logicalTariffs: [
        buildLogicalTariff({
          currentVersion: buildPlan({
            id: 'current',
            provider_id: 'p1',
            name: 'Lidl',
            valid_from: utc('2026-01-01'),
            valid_to: utc('2026-08-15'),
            ac_price_per_kwh: 29,
            dc_price_per_kwh: 49,
            roaming_ac_price_per_kwh: 0,
            roaming_dc_price_per_kwh: 0,
            monthly_base_fee: 0,
            session_fee: 0,
          }),
        }),
      ],
    }));

    // Act: Render the tariff cards.
    renderTariffList();

    // Assert: Roaming zero values remain visible while zero-fee rows stay hidden.
    expect(screen.getByText('Roaming AC')).toBeInTheDocument();
    expect(screen.getByText('Roaming DC')).toBeInTheDocument();
    expect(screen.queryByText('Monthly Base Fee')).not.toBeInTheDocument();
    expect(screen.queryByText('Session Fee')).not.toBeInTheDocument();
  });

  it('keeps tariff identity and all six price labels with their corresponding amounts', () => {
    // Arrange
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      logicalTariffs: [buildLogicalTariff({
        currentVersion: buildPlan({
          ac_price_per_kwh: 41,
          dc_price_per_kwh: 58,
          roaming_ac_price_per_kwh: 64,
          roaming_dc_price_per_kwh: 79,
          monthly_base_fee: 123456789,
          session_fee: 349,
        }),
      })],
    }));

    // Act
    renderTariffList();

    // Assert
    const tariff = within(screen.getByRole('link', { name: 'Open tariff Ionity Lidl' }));
    expect(tariff.getByRole('heading', { name: 'Ionity' })).toBeInTheDocument();
    expect(tariff.getByText('Lidl')).toBeInTheDocument();
    for (const [label, value] of [
      ['Domestic AC', '0,41 €'],
      ['Domestic DC', '0,58 €'],
      ['Roaming AC', '0,64 €'],
      ['Roaming DC', '0,79 €'],
      ['Monthly Base Fee', '1.234.567,89 €'],
      ['Session Fee', '3,49 €'],
    ]) {
      expect(tariff.getByText(label).parentElement).toHaveTextContent(value);
    }
  });

  it('compares current and upcoming prices side by side under their dates', () => {
    // Arrange: One price stays, one changes, one is removed and one is added.
    const today = utc('2026-07-01');
    vi.mocked(useUtcToday).mockReturnValue(today);
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      logicalTariffs: buildLogicalTariffs([
        buildPlan({
          id: 'current', provider_id: 'p1', valid_to: utc('2026-07-06'),
          ac_price_per_kwh: 39, dc_price_per_kwh: 49, roaming_ac_price_per_kwh: 47, roaming_dc_price_per_kwh: undefined,
        }),
        buildPlan({
          id: 'next', provider_id: 'p1', valid_from: utc('2026-07-06'),
          ac_price_per_kwh: 39, dc_price_per_kwh: 58, roaming_ac_price_per_kwh: undefined, roaming_dc_price_per_kwh: 68,
        }),
      ], today),
    }));

    // Act: Render the tariff cards.
    renderTariffList();

    // Assert: Each price has one row, and a missing side reads as unavailable.
    const table = within(screen.getByRole('table'));
    expect(table.getAllByRole('columnheader').map((cell) => cell.textContent))
      .toEqual(['Price', 'Until 05 Jul', 'From 06 Jul']);
    expect(table.getAllByRole('row').slice(1).map((row) => [...row.children].map((cell) => cell.textContent)))
      .toEqual([
        ['Domestic AC', '0,39 €', '0,39 €'],
        ['Domestic DC', '0,49 €', '0,58 €'],
        ['Roaming AC', '0,47 €', 'Unavailable'],
        ['Roaming DC', 'Unavailable', '0,68 €'],
      ]);
    expect(screen.queryByText(/^Prices until/)).not.toBeInTheDocument();
  });

  it('describes the card link by its dates and prices', () => {
    // Arrange: The link's own name covers only the tariff identity.
    const today = utc('2026-10-01');
    vi.mocked(useUtcToday).mockReturnValue(today);
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      logicalTariffs: buildLogicalTariffs([
        buildPlan({ provider_id: 'p1', name: 'Lidl Plus', valid_to: utc('2027-01-01'), dc_price_per_kwh: 57 }),
      ], today),
    }));

    // Act: Render the tariff cards.
    renderTariffList();

    // Assert: Assistive technology still receives the date and prices.
    const link = screen.getByRole('link', { name: 'Open tariff Ionity Lidl Plus' });
    expect(link).toHaveAccessibleDescription(/Ends 31 Dec 2026.*Domestic DC.*0,57/);
  });

  it.each([
    {
      situation: 'other prices follow directly',
      plans: [
        buildPlan({ id: 'current', provider_id: 'p1', valid_to: utc('2027-01-01') }),
        buildPlan({ id: 'next', provider_id: 'p1', valid_from: utc('2027-01-01'), dc_price_per_kwh: 65 }),
      ],
      today: '2026-10-01',
      line: 'Prices until 31 Dec 2026',
    },
    {
      situation: 'nothing follows',
      plans: [buildPlan({ provider_id: 'p1', valid_to: utc('2027-01-01') })],
      today: '2026-10-01',
      line: 'Ends 31 Dec 2026',
    },
    {
      situation: 'it is the last day and nothing follows',
      plans: [buildPlan({ provider_id: 'p1', valid_to: utc('2027-01-01') })],
      today: '2026-12-31',
      line: 'Ends today',
    },
    {
      situation: 'the tariff has not started',
      plans: [buildPlan({ provider_id: 'p1', valid_from: utc('2027-01-10') })],
      today: '2026-10-01',
      line: 'Starts 10 Jan 2027',
    },
    {
      situation: 'new prices start within 7 days',
      plans: [
        buildPlan({ id: 'current', provider_id: 'p1', valid_to: utc('2027-01-01') }),
        buildPlan({ id: 'next', provider_id: 'p1', valid_from: utc('2027-01-01'), dc_price_per_kwh: 65 }),
      ],
      today: '2026-12-28',
      line: 'From 01 Jan',
    },
  ])('shows "$line" on the card when $situation', ({ plans, today, line }) => {
    // Arrange: Derive the card from stored versions on the supplied UTC day.
    vi.mocked(useUtcToday).mockReturnValue(utc(today));
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      logicalTariffs: buildLogicalTariffs(plans, utc(today)),
    }));

    // Act: Render the tariff cards.
    renderTariffList();

    // Assert: The card states the date without labelling a promotion.
    expect(screen.getByText(line, { exact: true })).toBeInTheDocument();
    expect(screen.queryByText(/promo until|update scheduled/i)).not.toBeInTheDocument();
  });

  it('dates and lists the first prices of a tariff that has not started', () => {
    // Arrange: A tariff with an end date starts months from now.
    const today = utc('2026-10-01');
    vi.mocked(useUtcToday).mockReturnValue(today);
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      logicalTariffs: buildLogicalTariffs([
        buildPlan({
          provider_id: 'p1', valid_from: utc('2027-01-10'), valid_to: utc('2027-03-01'), dc_price_per_kwh: 57,
        }),
      ], today),
    }));

    // Act: Render the tariff cards.
    renderTariffList();

    // Assert: One line leads with the start, and the prices need no "From" heading.
    expect(screen.getByText('Starts 10 Jan 2027 · Ends 28 Feb 2027', { exact: true })).toBeInTheDocument();
    expect(screen.getByText('Domestic DC').parentElement).toHaveTextContent('0,57 €');
    expect(screen.queryByText(/^From /)).not.toBeInTheDocument();
  });

  it('compares a later price change with the first prices of a tariff that has not started', () => {
    // Arrange: A tariff starts tomorrow and changes its DC price four days later.
    const today = utc('2026-07-01');
    vi.mocked(useUtcToday).mockReturnValue(today);
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      logicalTariffs: buildLogicalTariffs([
        buildPlan({
          id: 'first', provider_id: 'p1', valid_from: utc('2026-07-02'), valid_to: utc('2026-07-06'),
          dc_price_per_kwh: 57,
        }),
        buildPlan({ id: 'change', provider_id: 'p1', valid_from: utc('2026-07-06'), dc_price_per_kwh: 65 }),
      ], today),
    }));

    // Act: Render the tariff cards.
    renderTariffList();

    // Assert: The start stays above the comparison, which dates both prices.
    expect(screen.getByText('Starts 02 Jul 2026', { exact: true })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Until 05 Jul' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'From 06 Jul' })).toBeInTheDocument();
    expect(screen.getByRole('row', { name: /^Domestic DC 0,57 € 0,65 €$/ })).toBeInTheDocument();
  });

  it('keeps display identity deduplicated while preserving empty, distinct, and fallback identities', () => {
    // Arrange: Supply the card-name combinations that must not change persisted identity semantics.
    vi.mocked(useProviders).mockReturnValue({
      providers: [
        { id: 'p1', name: 'Lidl', user_id: 'user-1', created_at: utc('2026-01-01'), updated_at: utc('2026-01-01') },
        { id: 'p2', name: 'Empty Provider', user_id: 'user-1', created_at: utc('2026-01-01'), updated_at: utc('2026-01-01') },
        { id: 'p3', name: 'Distinct Provider', user_id: 'user-1', created_at: utc('2026-01-01'), updated_at: utc('2026-01-01') },
      ],
      isLoading: false,
    });
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      logicalTariffs: [
        buildLogicalTariff({ key: 'p1::lidl', providerId: 'p1', name: ' Lidl ' }),
        buildLogicalTariff({ key: 'p2::', providerId: 'p2', name: '' }),
        buildLogicalTariff({ key: 'p3::lidl-plus', providerId: 'p3', name: 'Lidl Plus' }),
        buildLogicalTariff({ key: 'missing-provider::fallback', providerId: 'missing-provider', name: 'Fallback tariff' }),
      ],
    }));

    // Act: Render the complete identity matrix.
    renderTariffList();

    // Assert: Equivalent display names collapse visually while empty, distinct, and missing-provider identities stay meaningful.
    expect(screen.queryByRole('link', { name: /^Edit /i })).not.toBeInTheDocument();
    const duplicateNameAnchor = screen.getByRole('link', { name: 'Open tariff Lidl' });
    expect(within(duplicateNameAnchor).getAllByText(/^Lidl$/)).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Open tariff Empty Provider' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open tariff Distinct Provider Lidl Plus' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open tariff missing-provider Fallback tariff' })).toBeInTheDocument();
  });

  it('opens app-owned edit mode from the main card anchor for pointer and Enter activation', async () => {
    // Arrange: Render TariffList with its closed main-card anchor and an app callback.
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue());
    const onEditTariff = vi.fn();
    const user = userEvent.setup();
    renderTariffList({ onEditTariff });

    // Act: Activate the card once by pointer and once through its native keyboard behavior.
    const mainAnchor = screen.getByRole('link', { name: /open tariff ionity lidl/i });
    await user.click(mainAnchor);
    mainAnchor.focus();
    await user.keyboard('{Enter}');

    // Assert: Both ordinary activations reach the app-owned editor with the logical key.
    expect(onEditTariff).toHaveBeenCalledTimes(2);
    expect(onEditTariff).toHaveBeenCalledWith('p1::lidl', expect.anything());
  });

  it('keeps overflow as a sibling of the main anchor and never activates card navigation', async () => {
    // Arrange: Render the navigable card and its exceptional-action trigger.
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue());
    const onEditTariff = vi.fn();
    const user = userEvent.setup();
    renderTariffList({ onEditTariff });

    // Act: Open the sibling overflow rather than activating the card itself.
    const mainAnchor = screen.getByRole('link', { name: /open tariff ionity lidl/i });
    const overflow = screen.getByRole('button', { name: /tariff actions for ionity lidl/i });
    await user.click(overflow);

    // Assert: The overflow remains outside the anchor and leaves editor navigation untouched.
    expect(mainAnchor).not.toContainElement(overflow);
    expect(onEditTariff).not.toHaveBeenCalled();
  });

  it('keeps the parent modal state open when another tariff action trigger mounts closed', async () => {
    // Arrange: Open tariff A, then simulate a live update that mounts tariff B's closed action trigger.
    const tariffA = buildLogicalTariff({ key: 'p1::lidl', providerId: 'p1', name: 'Lidl' });
    const tariffB = buildLogicalTariff({ key: 'p2::fast', providerId: 'p2', name: 'Fast' });
    const onModalStateChange = vi.fn();
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({ logicalTariffs: [tariffA] }));
    const user = userEvent.setup();
    const { rerender } = render(tariffListElement({ onModalStateChange }));

    await user.click(screen.getByRole('button', { name: /tariff actions for ionity lidl/i }));
    await waitFor(() => expect(onModalStateChange).toHaveBeenLastCalledWith({ isOpen: true, isPending: false }));
    onModalStateChange.mockClear();
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({ logicalTariffs: [tariffA, tariffB] }));

    // Act: Re-render with B while A's action overlay remains open.
    rerender(tariffListElement({ onModalStateChange }));

    // Assert: B reporting its own closed state cannot clear A's still-open overlay from the parent contract.
    expect(screen.getByRole('dialog', { name: 'Tariff actions for Ionity Lidl' })).toBeInTheDocument();
    expect(onModalStateChange).not.toHaveBeenCalledWith({ isOpen: false, isPending: false });
  });

  it.each(['Delete tariff', 'Retire tariff'])('hands the action sheet directly to %s', async (name) => {
    // Arrange: Start with the compact action sheet open.
    const user = userEvent.setup();
    const { container } = render(tariffListElement({}), { reactStrictMode: true });
    const trigger = screen.getByRole('button', { name: 'Tariff actions for Ionity Lidl' });
    await user.click(trigger);
    const sheet = screen.getByRole('dialog', { name: 'Tariff actions for Ionity Lidl' });
    const records: MutationRecord[] = [];
    const background = new MutationObserver(changes => records.push(...changes));
    background.observe(container, { attributes: true, attributeFilter: ['inert'] });
    background.observe(document.body, { attributes: true, attributeFilter: ['style'] });
    const pageFocus = vi.fn();
    container.addEventListener('focusin', pageFocus);

    // Act: Open the confirmation and observe focus and isolation through the swap.
    await user.click(within(sheet).getByRole('button', { name }));
    const confirmation = await screen.findByRole('dialog', { name: `${name}?` });
    records.push(...background.takeRecords());
    background.disconnect();
    container.removeEventListener('focusin', pageFocus);

    // Assert: Only the confirmation is active. The page is never unlocked or focused in between.
    expect(screen.getAllByRole('dialog')).toEqual([confirmation]);
    expect(within(confirmation).getByRole('button', { name: 'Keep tariff' })).toHaveFocus();
    expect(records).toHaveLength(0);
    expect(pageFocus).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
    expect(container).not.toHaveAttribute('inert');
    expect(document.body.style.overflow).toBe('');

    // The same trigger can open a fresh, interactive sheet after the confirmation.
    await user.click(trigger);
    const reopened = screen.getByRole('dialog', { name: 'Tariff actions for Ionity Lidl' });
    expect(reopened.closest('[inert]')).toBeNull();
    expect(within(reopened).getByRole('button', { name: 'Run temporary promotion' })).toHaveFocus();
  });

  it('restores focus to the exact duplicate-label tariff trigger that opened deletion confirmation', async () => {
    // Arrange: Give two logical tariffs colliding display labels but separate keys and trigger elements.
    const tariffA = buildLogicalTariff({ key: 'p1::lidl', providerId: 'p1', name: 'Lidl' });
    const tariffB = buildLogicalTariff({ key: 'p2::lidl', providerId: 'p2', name: 'Lidl' });
    vi.mocked(useProviders).mockReturnValue({
      providers: [
        { id: 'p1', name: 'Ionity', user_id: 'user-1', created_at: utc('2026-01-01'), updated_at: utc('2026-01-01') },
        { id: 'p2', name: 'Ionity', user_id: 'user-1', created_at: utc('2026-01-01'), updated_at: utc('2026-01-01') },
      ],
      isLoading: false,
    });
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({ logicalTariffs: [tariffA, tariffB] }));
    const user = userEvent.setup();
    renderTariffList();
    const triggers = screen.getAllByRole('button', { name: 'Tariff actions for Ionity Lidl' });

    // Act: Invoke deletion from the second, identically labelled trigger and cancel its confirmation.
    await user.click(triggers[1]);
    await user.click(screen.getByRole('button', { name: /^delete tariff$/i }));
    await user.click(within(await screen.findByRole('dialog', { name: 'Delete tariff?' }))
      .getByRole('button', { name: 'Keep tariff' }));

    // Assert: Restoration follows the initiating element identity, not the first matching display label.
    await waitFor(() => expect(triggers[1]).toHaveFocus());
  });

  describe.each([
    { order: 'before', listUpdatesFirst: true },
    { order: 'after', listUpdatesFirst: false },
  ])('when the list drops a deleted tariff $order the confirmation closes', ({ listUpdatesFirst }) => {
    it.each([
      { position: 'first', names: ['Lidl', 'Aldi', 'Kaufland'], target: 'Open tariff Ionity Aldi' },
      { position: 'middle', names: ['Aldi', 'Lidl', 'Kaufland'], target: 'Open tariff Ionity Kaufland' },
      { position: 'last', names: ['Aldi', 'Kaufland', 'Lidl'], target: 'Open tariff Ionity Kaufland' },
      { position: 'only', names: ['Lidl'], target: 'Add tariff' },
    ])('moves focus from the $position tariff to "$target" without scrolling', async ({ names, target }) => {
      // Arrange: Confirm the deletion of Lidl, which stays pending.
      const tariffs = names.map((name) => buildLogicalTariff({ key: `p1::${name.toLowerCase()}`, name }));
      let finishDeletion!: () => void;
      const changeTariff = vi.fn(() => new Promise<void>((resolve) => { finishDeletion = resolve; }));
      const showTariffs = (logicalTariffs: LogicalTariff[]) => {
        vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({ logicalTariffs, changeTariff }));
      };
      showTariffs(tariffs);
      const { rerender } = render(tariffListElement());
      await openMenuAndChoose('^delete tariff$');
      fireEvent.click(screen.getByRole('button', { name: 'Delete tariff' }));
      const updateList = () => {
        showTariffs(tariffs.filter(({ name }) => name !== 'Lidl'));
        rerender(tariffListElement());
      };
      const focus = vi.spyOn(HTMLElement.prototype, 'focus');
      onTestFinished(() => focus.mockRestore());

      // Act
      if (listUpdatesFirst) updateList();
      await act(async () => finishDeletion());
      if (!listUpdatesFirst) updateList();

      // Assert: jsdom cannot scroll, so check that the browser is told not to.
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      const destination = screen.getByRole(target === 'Add tariff' ? 'button' : 'link', { name: target });
      expect(destination).toHaveFocus();
      expect(focus.mock.contexts.at(-1)).toBe(destination);
      expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    });
  });

  it.each([
    { change: 'removes the tariff', names: ['Lidl', 'Aldi'], after: ['Aldi'], target: 'Open tariff Ionity Aldi' },
    { change: 'removes the only tariff', names: ['Lidl'], after: [], target: 'Add tariff' },
    { change: 'renames the tariff', names: ['Lidl'], after: ['Lidl Plus'], target: 'Open tariff Ionity Lidl Plus' },
  ])('places focus after canceling retirement when live data $change', async ({ names, after, target }) => {
    // Arrange: The list changes behind the open confirmation.
    const tariffs = (list: string[]) => list.map((name) => buildLogicalTariff({ key: `p1::${name.toLowerCase()}`, name }));
    const showTariffs = (list: string[]) => {
      vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({ logicalTariffs: tariffs(list) }));
    };
    showTariffs(names);
    const user = userEvent.setup();
    const { rerender } = render(tariffListElement());
    await user.click(screen.getByRole('button', { name: 'Tariff actions for Ionity Lidl' }));
    await user.click(screen.getByRole('button', { name: /^retire tariff$/i }));
    showTariffs(after);
    rerender(tariffListElement());

    // Act
    await user.click(within(screen.getByRole('dialog', { name: 'Retire tariff?' }))
      .getByRole('button', { name: 'Keep tariff' }));

    // Assert
    expect(screen.getByRole(target === 'Add tariff' ? 'button' : 'link', { name: target })).toHaveFocus();
  });

  it('returns focus to the actions of a tariff that was deleted and added again after canceling retirement', async () => {
    // Arrange: Delete Lidl, then let the list show it once more.
    const tariffs = ['Lidl', 'Aldi'].map((name) => buildLogicalTariff({ key: `p1::${name.toLowerCase()}`, name }));
    const showTariffs = (logicalTariffs: LogicalTariff[]) => {
      vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({ logicalTariffs }));
    };
    showTariffs(tariffs);
    const user = userEvent.setup();
    const { rerender } = render(tariffListElement());
    await openMenuAndChoose('^delete tariff$');
    await user.click(screen.getByRole('button', { name: 'Delete tariff' }));
    showTariffs(tariffs.slice(1));
    rerender(tariffListElement());
    showTariffs(tariffs);
    rerender(tariffListElement());
    const trigger = screen.getByRole('button', { name: 'Tariff actions for Ionity Lidl' });

    // Act
    await user.click(trigger);
    await user.click(screen.getByRole('button', { name: /^retire tariff$/i }));
    await user.click(screen.getByRole('button', { name: 'Keep tariff' }));

    // Assert
    expect(trigger).toHaveFocus();
  });

  it('keeps focus in the deletion confirmation when the tariff list refreshes, also while deleting', async () => {
    // Arrange: Choose the destructive action in an open confirmation. The deletion never finishes.
    const changeTariff = vi.fn(() => new Promise<void>(() => undefined));
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({ changeTariff }));
    const user = userEvent.setup();
    const { rerender } = render(tariffListElement());
    await openMenuAndChoose('delete tariff');
    const dialog = screen.getByRole('dialog', { name: 'Delete tariff?' });
    const confirm = within(dialog).getByRole('button', { name: 'Delete tariff' });
    await user.tab();
    expect(confirm).toHaveFocus();
    const refresh = () => {
      vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({ changeTariff }));
      rerender(tariffListElement());
    };

    // Act: A background sync delivers new tariff data.
    refresh();

    // Assert: The choice of the driver stands.
    expect(confirm).toHaveFocus();

    // Act: Start the deletion, during which the data refreshes again.
    await user.keyboard('{Enter}');
    expect(changeTariff).toHaveBeenCalledTimes(1);
    refresh();

    // Assert: Focus does not reach the page behind the dialog.
    await waitFor(() => expect(dialog).toHaveFocus());
  });

  it('renders the current tariff main anchor as an app-owned location and only intercepts ordinary activation', async () => {
    // Arrange: Supply the app-owned encoded destination and activation callback.
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue());
    const onEditTariff = vi.fn();
    const user = userEvent.setup();
    renderTariffList({ onEditTariff, getTariffEditHref: (logicalTariffKey) => `#tariffs/edit/${encodeURIComponent(logicalTariffKey)}` });

    // Act: Use an ordinary primary click, then a modified click on the same concrete destination.
    const mainAnchor = screen.getByRole('link', { name: /open tariff ionity lidl/i });
    await user.click(mainAnchor);
    fireEvent.click(mainAnchor, { ctrlKey: true });

    // Assert: The anchor is loadable and the app callback owns only ordinary in-app navigation.
    expect(mainAnchor).toHaveAttribute('href', '#tariffs/edit/p1%3A%3Alidl');
    expect(onEditTariff).toHaveBeenCalledTimes(2);
    expect(onEditTariff).toHaveBeenCalledWith('p1::lidl', expect.anything());
  });

  it('hides the list while app-owned edit form is visible', () => {
    // Arrange: Render TariffList with the edit form open.
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue());
    renderTariffList({ tariffFormState: { mode: 'edit', logicalTariffKey: 'p1::lidl', target: { kind: 'default' } } });

    // Assert: The editor shows the current prices and the tariff card is not visible.
    expect(screen.getByText('Tariff Editor:current:baseline:Ionity · Lidl')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /open tariff ionity lidl/i })).not.toBeInTheDocument();
  });

  it('provides one responsive Add tariff action on the list and none while its focused form is open', () => {
    // Arrange: Render the normal Tariffs list before any focused form is visible.
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue());
    const onCreateTariff = vi.fn();
    const { rerender } = renderTariffList({ onCreateTariff });

    // Assert: One action remains accessible at compact and regular widths without duplicating the create control.
    const addTariffActions = screen.getAllByRole('button', { name: 'Add tariff' });
    expect(addTariffActions).toHaveLength(1);
    expect(addTariffActions[0]).toHaveAttribute('aria-label', 'Add tariff');
    expect(addTariffActions[0]).toHaveClass('min-h-[44px]', 'min-w-[44px]');
    expect(screen.getByText('Add tariff')).toHaveClass('hidden', 'md:inline');
    expect(addTariffActions[0].querySelector('svg')).toHaveAttribute('aria-hidden', 'true');

    // Act: Use the shared page action.
    fireEvent.click(addTariffActions[0]);

    // Assert: The action still opens the create flow exactly once.
    expect(onCreateTariff).toHaveBeenCalledTimes(1);

    // Act: Open the app-owned focused create form.
    rerender(tariffListElement({ tariffFormState: { mode: 'create' } }));

    // Assert: The form owns the focused surface, so no list create action remains available.
    expect(screen.queryByRole('button', { name: 'Add tariff' })).not.toBeInTheDocument();
  });

  it('keeps current, scheduled, and ending-today tariffs in the main overview while retired tariffs are collapsed', async () => {
    // Arrange: Supply one logical tariff for each lifecycle state.
    const current = buildPlan({ id: 'current', name: 'Current Tariff', valid_from: utc('2026-01-01') });
    const scheduled = buildPlan({ id: 'scheduled', name: 'Scheduled Tariff', valid_from: utc('2026-09-01') });
    const endingToday = buildPlan({
      id: 'ending-today',
      name: 'Ending Today Tariff',
      valid_from: utc('2026-01-01'),
      valid_to: utc('2026-08-17'),
    });
    const retired = buildPlan({
      id: 'retired',
      name: 'Retired Tariff',
      valid_from: utc('2026-01-01'),
      valid_to: utc('2026-08-16'),
    });
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      logicalTariffs: [
        buildLogicalTariff({
          key: 'p1::current-tariff', name: 'Current Tariff', versions: [current], currentVersion: current,
          nextVersion: null, upcomingVisibility: { kind: 'none' },
          lifecycle: { kind: 'current', finalEffectiveVersion: current, finalActiveDate: null },
        }),
        buildLogicalTariff({
          key: 'p1::scheduled-tariff', name: 'Scheduled Tariff', versions: [scheduled], currentVersion: null,
          nextVersion: scheduled, upcomingVisibility: { kind: 'none' },
          lifecycle: { kind: 'scheduled', finalEffectiveVersion: scheduled, finalActiveDate: null },
        }),
        buildLogicalTariff({
          key: 'p1::ending-today-tariff', name: 'Ending Today Tariff', versions: [endingToday],
          currentVersion: endingToday, nextVersion: null, upcomingVisibility: { kind: 'none' },
          lifecycle: { kind: 'ending_today', finalEffectiveVersion: endingToday, finalActiveDate: '2026-08-16' },
        }),
        buildLogicalTariff({
          key: 'p1::retired-tariff', name: 'Retired Tariff', versions: [retired], currentVersion: null,
          nextVersion: null, upcomingVisibility: { kind: 'none' },
          lifecycle: { kind: 'retired', finalEffectiveVersion: retired, finalActiveDate: '2026-08-15' },
        }),
      ],
    }));
    const user = userEvent.setup();

    // Act: Render the overview, then expand the retired disclosure deliberately.
    renderTariffList();
    const disclosure = screen.getByRole('button', { name: /retired tariffs \(1\)/i });

    // Assert: Only the active timeline states appear before the collapsed disclosure is opened.
    expect(screen.getByText('Current Tariff')).toBeInTheDocument();
    expect(screen.getByText('Scheduled Tariff')).toBeInTheDocument();
    expect(screen.getByText('Ending Today Tariff')).toBeInTheDocument();
    expect(screen.queryByText('Retired Tariff')).not.toBeInTheDocument();
    expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    await user.click(disclosure);
    expect(disclosure).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('region', { name: /retired tariffs/i })).toHaveTextContent('Retired Tariff');
  });

  it('renders final retired pricing and only offers a new-tariff action', async () => {
    // Arrange: Supply one fully retired tariff whose final version has recurring and energy prices.
    const finalVersion = buildPlan({
      id: 'retired-final',
      name: 'Retired Tariff',
      valid_from: utc('2026-01-01'),
      valid_to: utc('2026-08-16'),
      ac_price_per_kwh: 47,
      monthly_base_fee: 599,
    });
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      logicalTariffs: [buildLogicalTariff({
        key: 'p1::retired-tariff', name: 'Retired Tariff', versions: [finalVersion], currentVersion: null,
        nextVersion: null, upcomingVisibility: { kind: 'none' },
        lifecycle: { kind: 'retired', finalEffectiveVersion: finalVersion, finalActiveDate: '2026-08-15' },
      })],
    }));
    const user = userEvent.setup();

    // Act: Reveal the retired-card details.
    renderTariffList();
    await user.click(screen.getByRole('button', { name: /retired tariffs \(1\)/i }));
    const retiredRegion = screen.getByRole('region', { name: /retired tariffs/i });

    // Assert: The card retains only historical summary and safe recreation affordances.
    expect(retiredRegion).toHaveTextContent('Ionity');
    expect(retiredRegion).toHaveTextContent('Retired Tariff');
    expect(retiredRegion).toHaveTextContent('Last day: 15 Aug 2026');
    expect(retiredRegion).toHaveTextContent('0,47 €');
    expect(retiredRegion).toHaveTextContent('5,99 €');
    expect(within(retiredRegion).getByRole('button', { name: /create new from retired/i })).toBeInTheDocument();
    expect(within(retiredRegion).queryByRole('link')).not.toBeInTheDocument();
    expect(within(retiredRegion).queryByRole('button', { name: /edit/i })).not.toBeInTheDocument();
    expect(within(retiredRegion).queryByRole('button', { name: /tariff actions/i })).not.toBeInTheDocument();
    expect(within(retiredRegion).queryByRole('button', {
      name: /^(run temporary promotion|retire tariff|delete tariff)$/i,
    })).not.toBeInTheDocument();
  });

  it('offers Retire only for timelines with a version applicable today', async () => {
    // Arrange: Supply current, scheduled, ending-today, and retired logical timelines.
    const current = buildPlan({ id: 'current', name: 'Current Tariff', valid_from: utc('2026-01-01') });
    const scheduled = buildPlan({ id: 'scheduled', name: 'Scheduled Tariff', valid_from: utc('2026-09-01') });
    const endingToday = buildPlan({
      id: 'ending-today', name: 'Ending Today Tariff', valid_from: utc('2026-01-01'), valid_to: utc('2026-08-17'),
    });
    const retired = buildPlan({
      id: 'retired', name: 'Retired Tariff', valid_from: utc('2026-01-01'), valid_to: utc('2026-08-16'),
    });
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      logicalTariffs: [
        buildLogicalTariff({ key: 'p1::current-tariff', name: 'Current Tariff', versions: [current], currentVersion: current,
          nextVersion: null, upcomingVisibility: { kind: 'none' }, lifecycle: { kind: 'current', finalEffectiveVersion: current, finalActiveDate: null } }),
        buildLogicalTariff({ key: 'p1::scheduled-tariff', name: 'Scheduled Tariff', versions: [scheduled], currentVersion: null,
          nextVersion: scheduled, upcomingVisibility: { kind: 'none' }, lifecycle: { kind: 'scheduled', finalEffectiveVersion: scheduled, finalActiveDate: null } }),
        buildLogicalTariff({ key: 'p1::ending-today-tariff', name: 'Ending Today Tariff', versions: [endingToday], currentVersion: endingToday,
          nextVersion: null, upcomingVisibility: { kind: 'none' }, dateLabels: ['Ends today'], lifecycle: { kind: 'ending_today', finalEffectiveVersion: endingToday, finalActiveDate: '2026-08-16' } }),
        buildLogicalTariff({ key: 'p1::retired-tariff', name: 'Retired Tariff', versions: [retired], currentVersion: null,
          nextVersion: null, upcomingVisibility: { kind: 'none' }, lifecycle: { kind: 'retired', finalEffectiveVersion: retired, finalActiveDate: '2026-08-15' } }),
      ],
    }));
    const user = userEvent.setup();

    // Act: Open each main-overview overflow menu.
    renderTariffList();
    await user.click(screen.getByRole('button', { name: /tariff actions for ionity scheduled tariff/i }));
    expect(screen.queryByRole('button', { name: /^retire tariff$/i })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /tariff actions for ionity scheduled tariff/i }));
    await user.click(screen.getByRole('button', { name: /tariff actions for ionity current tariff/i }));

    // Assert: Retire appears for a current tariff but not for an ending-today version.
    expect(screen.getByRole('button', { name: /^retire tariff$/i })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /tariff actions for ionity current tariff/i }));
    await user.click(screen.getByRole('button', { name: /tariff actions for ionity ending today tariff/i }));
    expect(screen.getByText('Ends today')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^retire tariff$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /tariff actions for ionity retired tariff/i })).not.toBeInTheDocument();
  });

  it('confirms retirement with the authenticated UTC date and complete immutable version snapshot', async () => {
    // Arrange: Capture today's UTC date and provide past, current, and future non-deleted timeline versions.
    const historical = buildPlan({
      id: 'historical', name: 'Lidl', valid_from: utc('2026-01-01'), valid_to: utc('2026-07-01'), updated_at: utc('2026-06-30'),
    });
    const current = buildPlan({
      id: 'current', name: 'Lidl', valid_from: utc('2026-07-01'), valid_to: utc('2026-09-01'), updated_at: utc('2026-08-01'),
    });
    const scheduled = buildPlan({
      id: 'scheduled', name: 'Lidl', valid_from: utc('2026-09-01'), valid_to: null, updated_at: utc('2026-08-02'),
    });
    const changeTariff = vi.fn().mockResolvedValue(undefined);
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      logicalTariffs: [buildLogicalTariff({
        versions: [historical, current, scheduled], currentVersion: current, nextVersion: scheduled,
        upcomingVisibility: { kind: 'none' }, lifecycle: { kind: 'current', finalEffectiveVersion: scheduled, finalActiveDate: null },
      })],
      changeTariff,
    }));
    const user = userEvent.setup();

    // Act: Start retirement from the active-card overflow and accept the confirmation.
    renderTariffList();
    await user.click(screen.getByRole('button', { name: /tariff actions for ionity lidl/i }));
    await user.click(screen.getByRole('button', { name: /^retire tariff$/i }));
    expect(screen.getByRole('dialog', { name: 'Retire tariff?' }))
      .toHaveAccessibleDescription(/Upcoming prices from 01 Sept 2026 will be dropped/);
    await user.click(within(screen.getByRole('dialog', { name: 'Retire tariff?' }))
      .getByRole('button', { name: /^retire tariff$/i }));

    // Assert: The domain call receives only owner, identity, UTC date, and immutable version fields.
    expect(changeTariff).toHaveBeenCalledWith({
      kind: 'retire',
      tariff: {
        userId: 'user-1',
        providerId: 'p1',
        name: 'Lidl',
        openedVersions: [
          { id: 'historical', updated_at: utc('2026-06-30'), valid_from: utc('2026-01-01'), valid_to: utc('2026-07-01') },
          { id: 'current', updated_at: utc('2026-08-01'), valid_from: utc('2026-07-01'), valid_to: utc('2026-09-01') },
          { id: 'scheduled', updated_at: utc('2026-08-02'), valid_from: utc('2026-09-01'), valid_to: null },
        ],
      },
      lastDay: utc('2026-08-16'),
    });
  });

  it('submits the version snapshot captured when retirement confirmation opens after a live timeline refresh', async () => {
    // Arrange: Open retirement with a complete timeline whose current version has the original revision timestamp.
    const historical = buildPlan({
      id: 'historical', name: 'Lidl', valid_from: utc('2026-01-01'), valid_to: utc('2026-07-01'), updated_at: utc('2026-06-30'),
    });
    const current = buildPlan({
      id: 'current', name: 'Lidl', valid_from: utc('2026-07-01'), valid_to: utc('2026-09-01'), updated_at: utc('2026-08-01'),
    });
    const scheduled = buildPlan({
      id: 'scheduled', name: 'Lidl', valid_from: utc('2026-09-01'), valid_to: null, updated_at: utc('2026-08-02'),
    });
    const originalLogicalTariff = buildLogicalTariff({
      versions: [historical, current, scheduled], currentVersion: current, nextVersion: scheduled,
      upcomingVisibility: { kind: 'none' }, lifecycle: { kind: 'current', finalEffectiveVersion: scheduled, finalActiveDate: null },
    });
    const refreshedCurrent = { ...current, updated_at: utc('2026-08-16') };
    const refreshedLogicalTariff = buildLogicalTariff({
      versions: [historical, refreshedCurrent, scheduled], currentVersion: refreshedCurrent, nextVersion: scheduled,
      upcomingVisibility: { kind: 'none' }, lifecycle: { kind: 'current', finalEffectiveVersion: scheduled, finalActiveDate: null },
    });
    const changeTariff = vi.fn().mockResolvedValue(undefined);
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      logicalTariffs: [originalLogicalTariff],
      changeTariff,
    }));
    const user = userEvent.setup();
    const { rerender } = render(tariffListElement());

    // Act: Open confirmation, receive a live-query revision before accepting it, then confirm.
    await user.click(screen.getByRole('button', { name: /tariff actions for ionity lidl/i }));
    await user.click(screen.getByRole('button', { name: /^retire tariff$/i }));
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      logicalTariffs: [refreshedLogicalTariff],
      changeTariff,
    }));
    rerender(tariffListElement());
    await user.click(within(screen.getByRole('dialog', { name: 'Retire tariff?' }))
      .getByRole('button', { name: /^retire tariff$/i }));

    // Assert: The service compares against the exact snapshot the user reviewed, not the refreshed timeline.
    expect(changeTariff).toHaveBeenCalledWith(expect.objectContaining({
      tariff: expect.objectContaining({
        openedVersions: [
          { id: 'historical', updated_at: utc('2026-06-30'), valid_from: utc('2026-01-01'), valid_to: utc('2026-07-01') },
          { id: 'current', updated_at: utc('2026-08-01'), valid_from: utc('2026-07-01'), valid_to: utc('2026-09-01') },
          { id: 'scheduled', updated_at: utc('2026-08-02'), valid_from: utc('2026-09-01'), valid_to: null },
        ],
      }),
    }));
  });

  it('keeps a failed retirement confirmation open and prevents duplicate writes while pending', async () => {
    // Arrange: Hold the first service call pending so repeat confirmation is possible to attempt.
    let rejectRetirement: (error: Error) => void = () => undefined;
    const current = buildPlan({ id: 'current', name: 'Lidl', valid_from: utc('2026-01-01') });
    const changeTariff = vi.fn(() => new Promise<void>((_, reject) => {
      rejectRetirement = reject;
    }));
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      logicalTariffs: [buildLogicalTariff({
        versions: [current], currentVersion: current, nextVersion: null, upcomingVisibility: { kind: 'none' },
        lifecycle: { kind: 'current', finalEffectiveVersion: current, finalActiveDate: null },
      })],
      changeTariff,
    }));
    const user = userEvent.setup();

    // Act: Confirm once, attempt a second confirmation while pending, then reject the first request.
    renderTariffList();
    await user.click(screen.getByRole('button', { name: /tariff actions for ionity lidl/i }));
    await user.click(screen.getByRole('button', { name: /^retire tariff$/i }));
    const dialog = screen.getByRole('dialog', { name: 'Retire tariff?' });
    const confirm = within(dialog).getByRole('button', { name: /^retire tariff$/i });
    await user.click(confirm);
    await user.click(confirm);
    await act(async () => rejectRetirement(new Error('Retirement rejected')));

    // Assert: The pending button blocks duplicates and failure remains recoverable in the dialog.
    expect(changeTariff).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole('alert')).toHaveTextContent('Retirement rejected');
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(dialog).toBeInTheDocument();
  });

  it('restores the active-card action after cancellation and success while ending-today remains in the main overview', async () => {
    // Arrange: Start with a current tariff and a resolving retirement operation.
    const current = buildPlan({ id: 'current', name: 'Lidl', valid_from: utc('2026-01-01') });
    const endingToday = buildPlan({
      id: 'current', name: 'Lidl', valid_from: utc('2026-01-01'), valid_to: utc('2026-08-17'),
    });
    const changeTariff = vi.fn().mockResolvedValue(undefined);
    const currentLogicalTariff = buildLogicalTariff({
      versions: [current], currentVersion: current, nextVersion: null, upcomingVisibility: { kind: 'none' },
      lifecycle: { kind: 'current', finalEffectiveVersion: current, finalActiveDate: null },
    });
    const endingTodayLogicalTariff = buildLogicalTariff({
      versions: [endingToday], currentVersion: endingToday, nextVersion: null, upcomingVisibility: { kind: 'none' },
      dateLabels: ['Ends today'],
      lifecycle: { kind: 'ending_today', finalEffectiveVersion: endingToday, finalActiveDate: '2026-08-16' },
    });
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({ logicalTariffs: [currentLogicalTariff], changeTariff }));
    const user = userEvent.setup();
    const { rerender } = render(tariffListElement());
    const actionTrigger = screen.getByRole('button', { name: /tariff actions for ionity lidl/i });

    // Act: Cancel once, then confirm a second attempt and simulate the live-query lifecycle refresh.
    await user.click(actionTrigger);
    await user.click(screen.getByRole('button', { name: /^retire tariff$/i }));
    expect(screen.queryByText(/upcoming prices from/i)).not.toBeInTheDocument();
    await user.click(within(screen.getByRole('dialog', { name: 'Retire tariff?' }))
      .getByRole('button', { name: 'Keep tariff' }));
    expect(actionTrigger).toHaveFocus();
    await user.click(actionTrigger);
    await user.click(screen.getByRole('button', { name: /^retire tariff$/i }));
    await user.click(within(screen.getByRole('dialog', { name: 'Retire tariff?' }))
      .getByRole('button', { name: /^retire tariff$/i }));
    await waitFor(() => expect(changeTariff).toHaveBeenCalledTimes(1));
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({ logicalTariffs: [endingTodayLogicalTariff], changeTariff }));
    rerender(tariffListElement());

    // Assert: Focus returns to the originating action and same-day retirement stays visible until UTC rollover.
    expect(actionTrigger).toHaveFocus();
    expect(screen.getByText('Ends today')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retired tariffs/i })).not.toBeInTheDocument();
  });

  it('keeps promotion and delete available from the overflow menu', async () => {
    // Arrange: Render a closed list state with one logical tariff.
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue());
    renderTariffList();

    // Act: Open the action menu.
    await openMenuAndChoose('Run temporary promotion');

    // Assert: Promotion stays available and the old actions are gone.
    expect(screen.getByText('Temporary Promotion Form')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /edit details/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /change price permanently/i })).not.toBeInTheDocument();
  });

  it('restores list position and focus to the main anchor after cancel', async () => {
    // Arrange: Render a closed list with a restoration request from the app shell.
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue());
    const onRestorationComplete = vi.fn();
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    onTestFinished(() => focus.mockRestore());
    renderTariffList({
      restorationRequest: { scrollY: 640, focusTariffKey: 'p1::lidl' },
      onRestorationComplete,
    });

    // Assert: The list scroll restore is applied and completion is acknowledged.
    await waitFor(() => {
      expect(window.scrollTo).toHaveBeenCalledWith({ top: 640, behavior: 'auto' });
      expect(screen.getByRole('link', { name: /open tariff ionity lidl/i })).toHaveFocus();
      expect(onRestorationComplete).toHaveBeenCalled();
    });
    // Focus must not scroll an offscreen card back into view.
    expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
  });

  it('lets focus scroll a saved tariff into view', async () => {
    // Arrange
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    onTestFinished(() => focus.mockRestore());

    // Act
    renderTariffList({ restorationRequest: { scrollY: 640, focusTariffKey: 'p1::lidl', revealFocus: true } });

    // Assert: Saving can move the card, so the list position alone may not show it.
    await waitFor(() => expect(screen.getByRole('link', { name: /open tariff ionity lidl/i })).toHaveFocus());
    expect(window.scrollTo).toHaveBeenCalledWith({ top: 640, behavior: 'auto' });
    expect(focus.mock.calls).toEqual([[{ preventScroll: false }]]);
  });

  it('keeps a position-only restoration pending until the list has loaded', () => {
    // Arrange: After a reload the page is still too short to scroll.
    const onRestorationComplete = vi.fn();
    const props = { restorationRequest: { scrollY: 640 }, onRestorationComplete };
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({ isLoading: true, logicalTariffs: [] }));
    const { rerender } = renderTariffList(props);
    expect(window.scrollTo).not.toHaveBeenCalled();
    expect(onRestorationComplete).not.toHaveBeenCalled();

    // Act
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue());
    rerender(tariffListElement(props));

    // Assert
    expect(window.scrollTo).toHaveBeenCalledWith({ top: 640, behavior: 'auto' });
    expect(onRestorationComplete).toHaveBeenCalledTimes(1);
  });

  it('returns ordinary create cancellation intent to the shell', async () => {
    // Arrange: Render a shell-owned ordinary create form.
    const onCloseForm = vi.fn();
    const user = userEvent.setup();
    renderTariffList({ tariffFormState: { mode: 'create' }, onCloseForm });

    // Act: Cancel the ordinary create form.
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    // Assert: The shell receives an explicit create-cancel intent.
    expect(onCloseForm).toHaveBeenCalledWith('create-cancel');
  });

  it('focuses the named Tariffs list fallback when the Add action is no longer connected', async () => {
    // Arrange: Remove the rendered action node to simulate a trigger that disappeared before restoration.
    const onRestorationComplete = vi.fn();
    const { rerender } = renderTariffList();
    screen.getByRole('button', { name: /add tariff/i }).remove();

    // Act: Request restoration to the now disconnected Add action.
    rerender(tariffListElement({
      restorationRequest: { scrollY: 0, focusAction: 'add-tariff' },
      onRestorationComplete,
    }));

    // Assert: Focus lands on the stable named list region and restoration completes.
    await waitFor(() => {
      expect(screen.getByRole('region', { name: 'Tariffs list' })).toHaveFocus();
      expect(onRestorationComplete).toHaveBeenCalledTimes(1);
    });
  });

  it('waits to complete renamed-save focus restoration until the main anchor appears', async () => {
    // Arrange: Start with a post-save restoration request before the renamed card is present.
    const onRestorationComplete = vi.fn();
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({ logicalTariffs: [] }));
    const restoredTariff = buildLogicalTariff({
      key: 'p1::renamed-tariff',
      name: 'Renamed Tariff',
      versions: [
        buildPlan({
          id: 'renamed',
          provider_id: 'p1',
          name: 'Renamed Tariff',
          valid_from: utc('2026-01-01'),
          ac_price_per_kwh: 31,
        }),
      ],
      currentVersion: buildPlan({
        id: 'renamed',
        provider_id: 'p1',
        name: 'Renamed Tariff',
        valid_from: utc('2026-01-01'),
        ac_price_per_kwh: 31,
      }),
      nextVersion: null,
      upcomingVisibility: { kind: 'none' },
    });
    const { rerender } = render(tariffListElement({
      restorationRequest: { scrollY: 640, focusTariffKey: 'p1::renamed-tariff' },
      onRestorationComplete,
    }));

    // Act: Simulate the live query refresh that adds the renamed card after save.
    expect(onRestorationComplete).not.toHaveBeenCalled();
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({ logicalTariffs: [restoredTariff] }));
    rerender(tariffListElement({
      restorationRequest: { scrollY: 640, focusTariffKey: 'p1::renamed-tariff' },
      onRestorationComplete,
    }));

    // Assert: Completion is acknowledged only after focus lands on the refreshed card.
    await waitFor(() => {
      expect(screen.getByRole('link', { name: /open tariff ionity renamed tariff/i })).toHaveFocus();
      expect(onRestorationComplete).toHaveBeenCalledTimes(1);
    });
  });

  it('shows a recoverable message when the requested edit target is missing', async () => {
    // Arrange: Render edit mode for a logical tariff key that is no longer loaded.
    const onCloseForm = vi.fn();
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({ logicalTariffs: [] }));
    renderTariffList({
      tariffFormState: { mode: 'edit', logicalTariffKey: 'p1::missing', target: { kind: 'default' } },
      onCloseForm,
    });

    // Act: Return to the list from the missing-target fallback.
    await userEvent.setup().click(screen.getByRole('button', { name: /back to tariffs/i }));

    // Assert: The blank-state trap is replaced by a visible fallback and cancel path.
    expect(screen.getByText(/tariff is no longer available/i)).toBeInTheDocument();
    expect(onCloseForm).toHaveBeenCalledTimes(1);
  });

  it('keeps an absent edit target pending while either local hydration gate is loading', () => {
    // Arrange: Resolve an absent target while the provider cache is not settled.
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({ logicalTariffs: [] }));
    renderTariffList({
      tariffFormState: { mode: 'edit', logicalTariffKey: 'p1::missing', target: { kind: 'default' } },
      tariffLocationHydration: {
          providers: { status: 'loading' },
          chargingPlans: { status: 'ready' },
          onRetry: vi.fn(),
      },
    });

    // Assert: A negative local snapshot does not become a conclusive missing-target result before both gates settle.
    expect(screen.getByText(/checking tariff availability/i)).toBeInTheDocument();
    expect(screen.queryByText(/tariff is no longer available/i)).not.toBeInTheDocument();
  });

  it('exposes an absent target after hydration failure as retryable unavailable state', async () => {
    // Arrange: Resolve an absent target after a provider hydration failure.
    const onRetry = vi.fn();
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({ logicalTariffs: [] }));
    renderTariffList({
      tariffFormState: { mode: 'edit', logicalTariffKey: 'p1::missing', target: { kind: 'default' } },
      tariffLocationHydration: {
        providers: { status: 'failed', failureKind: 'network' },
        chargingPlans: { status: 'ready' },
        onRetry,
      },
    });

    // Act: Request another local hydration attempt from the unavailable surface.
    await userEvent.setup().click(screen.getByRole('button', { name: /retry tariff availability/i }));

    // Assert: Failure does not claim deletion and remains recoverable.
    expect(screen.getByText(/tariff availability is temporarily unavailable/i)).toBeInTheDocument();
    expect(screen.queryByText(/tariff is no longer available/i)).not.toBeInTheDocument();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('invalidates an open editor when its live logical tariff becomes retired', () => {
    // Arrange: Open an available current tariff in the shell-owned editor.
    const currentTariff = buildLogicalTariff();
    const retiredTariff = buildLogicalTariff({
      lifecycle: {
        kind: 'retired',
        finalEffectiveVersion: currentTariff.currentVersion,
        finalActiveDate: '2026-08-16',
      },
    });
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({ logicalTariffs: [currentTariff] }));
    const { rerender } = render(tariffListElement({
      tariffFormState: { mode: 'edit', logicalTariffKey: 'p1::lidl', target: { kind: 'default' } },
    }));
    expect(screen.getByText('Tariff Editor:current:baseline:Ionity · Lidl')).toBeInTheDocument();

    // Act: Simulate the live-query lifecycle update after retirement.
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({ logicalTariffs: [retiredTariff] }));
    rerender(tariffListElement({
      tariffFormState: { mode: 'edit', logicalTariffKey: 'p1::lidl', target: { kind: 'default' } },
    }));

    // Assert: A retired target loses its writable form immediately.
    expect(screen.queryByText(/tariff editor/i)).not.toBeInTheDocument();
    expect(screen.getByText(/tariff is no longer available/i)).toBeInTheDocument();
  });

  it('opens ordinary creation from a retired tariff with only final-effective clone defaults', async () => {
    // Arrange: Provide a retired timeline whose final effective version has a normalized display name and sparse prices.
    const historical = buildPlan({
      id: 'retired-history',
      name: 'Old Tariff',
      valid_from: utc('2025-01-01'),
      valid_to: utc('2025-06-01'),
      ac_price_per_kwh: 31,
      dc_price_per_kwh: 41,
    });
    const finalVersion = buildPlan({
      id: 'retired-final',
      name: '  Retired Tariff  ',
      valid_from: utc('2025-06-01'),
      valid_to: utc('2026-08-16'),
      ac_price_per_kwh: 47,
      roaming_dc_price_per_kwh: 89,
      monthly_base_fee: 599,
      session_fee: 99,
      affiliation: 'Family',
      notes: 'Grandfathered plan',
      created_at: utc('2025-06-01'),
      updated_at: utc('2026-08-16'),
    });
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      logicalTariffs: [buildLogicalTariff({
        name: 'Retired Tariff',
        versions: [historical, finalVersion],
        currentVersion: null,
        nextVersion: null,
        upcomingVisibility: { kind: 'none' },
        lifecycle: { kind: 'retired', finalEffectiveVersion: finalVersion, finalActiveDate: '2026-08-15' },
      })],
    }));
    const user = userEvent.setup();

    // Act: Expand retired tariffs and start a new ordinary create flow from the retired card.
    render(<TariffListCreateHarness />);
    await user.click(screen.getByRole('button', { name: /retired tariffs \(1\)/i }));
    await user.click(screen.getByRole('button', { name: /create new from retired/i }));

    // Assert: Only safe display and pricing fields are passed to the ordinary create form.
    expect(latestInitialValues).toEqual({
      provider_id: 'p1',
      name: 'Retired Tariff',
      ac_price_per_kwh: 47,
      roaming_dc_price_per_kwh: 89,
      monthly_base_fee: 599,
      session_fee: 99,
      affiliation: 'Family',
      notes: 'Grandfathered plan',
    });
  });

  it('clears retired clone defaults on cancel and keeps generic create flows clean', async () => {
    // Arrange: Render a retired card inside a stateful shell that opens and closes the ordinary create form.
    const finalVersion = buildPlan({
      id: 'retired-final', name: 'Retired Tariff', valid_from: utc('2025-01-01'), valid_to: utc('2026-08-16'),
      ac_price_per_kwh: 47,
    });
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      logicalTariffs: [buildLogicalTariff({
        name: 'Retired Tariff', versions: [finalVersion], currentVersion: null, nextVersion: null,
        upcomingVisibility: { kind: 'none' },
        lifecycle: { kind: 'retired', finalEffectiveVersion: finalVersion, finalActiveDate: '2026-08-15' },
      })],
    }));
    const user = userEvent.setup();
    const { unmount } = render(<TariffListCreateHarness />);
    await user.click(screen.getByRole('button', { name: /retired tariffs \(1\)/i }));
    const createFromRetired = screen.getByRole('button', { name: /create new from retired/i });

    // Act: Cancel the clone, then open the regular desktop create action.
    await user.click(createFromRetired);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    // Assert: The retired disclosure remains available, focus returns, and subsequent generic creation has no clone defaults.
    expect(screen.getByRole('region', { name: /retired tariffs/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /create new from retired/i })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: /add tariff/i }));
    expect(latestInitialValues).toBeUndefined();

    // Act: Simulate an externally opened mobile create state after leaving the clone workflow.
    unmount();
    renderTariffList({ tariffFormState: { mode: 'create' } });

    // Assert: Shell-owned creation is clean too.
    expect(latestInitialValues).toBeUndefined();
  });

  it('keeps cloned paid-tariff saves on the ordinary create and forward-switch paths', async () => {
    // Arrange: Clone a retired paid tariff into a later standalone row that overlaps one active paid incumbent.
    const retiredFinalVersion = buildPlan({
      id: 'retired-final',
      name: 'Retired Tariff',
      valid_from: utc('2025-01-01'),
      valid_to: utc('2026-08-16'),
      ac_price_per_kwh: 47,
      monthly_base_fee: 499,
    });
    const retiredSnapshot = { ...retiredFinalVersion };
    const candidate = buildPlan({
      id: 'cloned-created-plan',
      user_id: 'user-1',
      provider_id: 'p1',
      name: 'Retired Tariff',
      valid_from: utc('2026-10-01'),
      monthly_base_fee: 499,
      ac_price_per_kwh: 47,
    });
    const incumbent = buildPlan({
      id: 'active-paid',
      user_id: 'user-1',
      provider_id: 'p1',
      name: 'Active Paid Tariff',
      valid_from: utc('2026-08-16'),
      monthly_base_fee: 299,
    });
    const changeTariff = vi.fn()
      .mockRejectedValueOnce(addConflict(candidate, [incumbent]))
      .mockResolvedValue(undefined);
    useInitialValuesForCreateSubmission = true;
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      logicalTariffs: [buildLogicalTariff({
        name: 'Retired Tariff', versions: [retiredFinalVersion], currentVersion: null, nextVersion: null,
        upcomingVisibility: { kind: 'none' },
        lifecycle: { kind: 'retired', finalEffectiveVersion: retiredFinalVersion, finalActiveDate: '2026-08-15' },
      }), ...buildLogicalTariffs([incumbent], utc('2026-08-16'))],
      changeTariff,
    }));
    const user = userEvent.setup();

    // Act: Open the clone, submit its new row, then accept the existing paid-tariff forward switch confirmation.
    render(<TariffListCreateHarness />);
    await user.click(screen.getByRole('button', { name: /retired tariffs \(1\)/i }));
    await user.click(screen.getByRole('button', { name: /create new from retired/i }));
    expect(latestInitialValues).toEqual(expect.objectContaining({
      provider_id: 'p1', name: 'Retired Tariff', ac_price_per_kwh: 47, monthly_base_fee: 499,
    }));
    await user.click(screen.getByRole('button', { name: 'Submit' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Switch tariff' }));

    // Assert: The clone is a new ordinary row, historical versions remain unchanged, and existing paid handling is reused.
    await waitFor(() => {
      expect(changeTariff.mock.calls).toEqual([
        [{ kind: 'add', plan: candidate }],
        [{ kind: 'switch-paid', incumbentVersionId: incumbent.id, tariff: openedIncumbent(incumbent), plan: candidate }],
      ]);
    });
    expect(candidate.id).not.toBe(retiredFinalVersion.id);
    expect(candidate.valid_from.getTime()).toBeGreaterThan(retiredFinalVersion.valid_to?.getTime() ?? 0);
    expect(retiredFinalVersion).toEqual(retiredSnapshot);
  });

  it('adds a tariff to an existing provider without creating one', async () => {
    // Arrange: Submit a create form that keeps the selected existing provider.
    const changeTariff = vi.fn().mockResolvedValue(undefined);
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      changeTariff,
    }));
    renderTariffList({ tariffFormState: { mode: 'create' } });

    // Act: Submit the mocked create form without a staged provider.
    await userEvent.setup().click(screen.getByRole('button', { name: 'Submit' }));

    // Assert: The regular plan write is the only create operation invoked.
    await waitFor(() => {
      expect(changeTariff.mock.calls).toEqual([
        [{ kind: 'add', plan: expect.objectContaining({ provider_id: 'p1', user_id: 'user-1' }) }],
      ]);
    });
  });

  it('adds a staged provider and its first tariff in one change', async () => {
    // Arrange: Stage a new provider whose id is already assigned to the submitted tariff.
    const changeTariff = vi.fn<(change: TariffChange) => Promise<void>>().mockResolvedValue(undefined);
    const onSaveComplete = vi.fn();
    mockedStagedProvider = { id: 'staged-provider-1', name: 'New CPO' };
    mockedCreatePlanOverrides = {
      provider_id: 'staged-provider-1',
      name: 'First Tariff',
    };
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      changeTariff,
    }));
    renderTariffList({ tariffFormState: { mode: 'create' }, onSaveComplete });

    // Act: Submit the staged-provider form.
    await userEvent.setup().click(screen.getByRole('button', { name: 'Submit' }));

    // Assert: Both records receive the authenticated owner and preserve their shared provider id.
    await waitFor(() => {
      expect(changeTariff).toHaveBeenCalledWith({
        kind: 'add',
        newProvider: expect.objectContaining({
          id: 'staged-provider-1',
          name: 'New CPO',
          user_id: 'user-1',
        }),
        plan: expect.objectContaining({
          provider_id: 'staged-provider-1',
          name: 'First Tariff',
          user_id: 'user-1',
        }),
      });
    });
    expect(changeTariff).toHaveBeenCalledTimes(1);
    const [change] = changeTariff.mock.calls[0]!;
    const newProvider = change.kind === 'add' ? change.newProvider : undefined;
    expect(newProvider?.created_at).toBeInstanceOf(Date);
    expect(newProvider?.updated_at).toBe(newProvider?.created_at);
    expect(onSaveComplete).toHaveBeenCalledWith('staged-provider-1::first tariff');
  });

  it('rejects staged provider creation after authentication is lost without local mutation callbacks', async () => {
    // Arrange: Simulate a stale form submit after the authenticated user has signed out.
    const changeTariff = vi.fn().mockResolvedValue(undefined);
    mockedStagedProvider = { id: 'staged-provider-1', name: 'New CPO' };
    mockedCreatePlanOverrides = {
      user_id: 'stale-submission-user',
      provider_id: 'staged-provider-1',
      name: 'First Tariff',
    };
    vi.mocked(useAuth).mockReturnValue({
      user: null,
      session: null,
      loading: false,
      signIn: vi.fn(),
      signOut: vi.fn(),
    });
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      changeTariff,
    }));
    renderTariffList({ tariffFormState: { mode: 'create' } });

    // Act: Submit the stale staged-provider form.
    await userEvent.setup().click(screen.getByRole('button', { name: 'Submit' }));

    // Assert: The submission is rejected before either local persistence operation starts.
    expect(await screen.findByRole('alert')).toHaveTextContent('You must be signed in to save a tariff.');
    expect(changeTariff).not.toHaveBeenCalled();
  });

  it('renders a duplicate staged-provider error in the still-mounted create form', async () => {
    // Arrange: Make the combined create operation reject with the domain duplicate-name error.
    const conflictingProvider: Provider = {
      id: 'existing-provider',
      name: 'New CPO',
      user_id: 'user-1',
      created_at: utc('2026-01-01'),
      updated_at: utc('2026-01-01'),
    };
    const changeTariff = vi.fn()
      .mockRejectedValue(new DuplicateProviderNameError(conflictingProvider));
    mockedStagedProvider = { id: 'staged-provider-1', name: 'New CPO' };
    mockedCreatePlanOverrides = {
      provider_id: 'staged-provider-1',
      name: 'First Tariff',
    };
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      changeTariff,
    }));
    renderTariffList({ tariffFormState: { mode: 'create' } });

    // Act: Submit the staged-provider form.
    await userEvent.setup().click(screen.getByRole('button', { name: 'Submit' }));

    // Assert: The typed domain error reaches the mounted form without a second attempt.
    expect(await screen.findByRole('alert')).toHaveTextContent('Provider name already exists');
    expect(screen.getByText(/tariff form/i)).toBeInTheDocument();
    expect(changeTariff).toHaveBeenCalledTimes(1);
  });

  it('offers a confirmation when create overlaps exactly one earlier paid tariff', async () => {
    // Arrange: Reject the create write with one earlier paid incumbent.
    const candidate = buildPlan({
      id: 'created-plan',
      user_id: 'user-1',
      provider_id: 'p1',
      name: 'Created Tariff',
      valid_from: utc('2026-08-15'),
      monthly_base_fee: 499,
      ac_price_per_kwh: 35,
    });
    const incumbent = buildPlan({
      id: 'incumbent-plan',
      user_id: 'user-1',
      provider_id: 'p1',
      name: 'Current Tariff',
      valid_from: utc('2026-01-01'),
      valid_to: null,
      monthly_base_fee: 299,
      ac_price_per_kwh: 29,
    });
    const changeTariff = vi.fn().mockRejectedValue(addConflict(candidate, [incumbent]));
    const onSaveComplete = vi.fn();
    mockedCreatePlanOverrides = candidate;
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({ changeTariff }));
    renderTariffList({ tariffFormState: { mode: 'create' }, onSaveComplete });

    // Act: Submit the candidate form.
    await userEvent.setup().click(screen.getByRole('button', { name: 'Submit' })).catch(() => undefined);

    // Assert: The candidate remains pending in an accessible confirmation and save completion is deferred.
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(/Ionity/i);
    expect(dialog).toHaveTextContent(/Current Tariff/i);
    expect(dialog).toHaveTextContent(/2026-08-15|15 Aug 2026|15\.08\.2026/i);
    expect(onSaveComplete).not.toHaveBeenCalled();
  });

  it('restores focus to the replacement create submit control after asynchronously opening and cancelling confirmation', async () => {
    // Arrange: Reject the create write with one earlier paid incumbent.
    const candidate = buildPlan({
      id: 'created-plan',
      user_id: 'user-1',
      provider_id: 'p1',
      name: 'Created Tariff',
      valid_from: utc('2026-08-15'),
      monthly_base_fee: 499,
      ac_price_per_kwh: 35,
    });
    const incumbent = buildPlan({
      id: 'incumbent-plan',
      user_id: 'user-1',
      provider_id: 'p1',
      name: 'Current Tariff',
      valid_from: utc('2026-01-01'),
      valid_to: null,
      monthly_base_fee: 299,
      ac_price_per_kwh: 29,
    });
    mockedCreatePlanOverrides = candidate;
    replaceSubmitDuringAsyncOpen = true;
    const overlapError = addConflict(candidate, [incumbent]);
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      changeTariff: vi.fn<() => Promise<void>>(() => new Promise<void>((_, reject) => {
        setTimeout(() => reject(overlapError), 0);
      })),
    }));
    renderTariffList({ tariffFormState: { mode: 'create' } });
    const user = userEvent.setup();

    // Act: Submit, let the pending form replace its submit element, then cancel via Escape.
    const initialSubmit = screen.getByRole('button', { name: 'Submit' });
    await user.click(initialSubmit);
    await screen.findByRole('dialog');
    const replacementSubmit = screen.getByRole('button', { name: 'Submit' });
    expect(initialSubmit).not.toBeInTheDocument();
    expect(replacementSubmit).not.toBe(initialSubmit);
    await user.keyboard('{Escape}');

    // Assert: Cancelling restores focus to the connected replacement submit control.
    expect(replacementSubmit).toHaveFocus();
  });

  it('cancels the paid-tariff confirmation without writing or closing the create form', async () => {
    // Arrange: Prepare a single-incumbent overlap and keep the create form mounted.
    const candidate = buildPlan({
      id: 'created-plan', user_id: 'user-1', provider_id: 'p1', name: 'Created Tariff',
      valid_from: utc('2026-08-15'), monthly_base_fee: 499, ac_price_per_kwh: 35,
    });
    const incumbent = buildPlan({
      id: 'incumbent-plan', user_id: 'user-1', provider_id: 'p1', name: 'Current Tariff',
      valid_from: utc('2026-01-01'), monthly_base_fee: 299, ac_price_per_kwh: 29,
    });
    const changeTariff = vi.fn().mockRejectedValue(addConflict(candidate, [incumbent]));
    mockedCreatePlanOverrides = candidate;
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({ changeTariff }));
    renderTariffList({ tariffFormState: { mode: 'create' } });
    await userEvent.setup().click(screen.getByRole('button', { name: 'Submit' })).catch(() => undefined);

    // Act: Cancel only the confirmation.
    const dialog = await screen.findByRole('dialog');
    await userEvent.setup().click(within(dialog).getByRole('button', { name: /cancel/i }));

    // Assert: The form remains available and no additional write occurs.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText(/tariff form/i)).toBeInTheDocument();
    expect(changeTariff).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: 'Delete tariff?', action: 'delete tariff' },
    { name: 'Retire tariff?', action: 'retire tariff' },
    { name: 'Switch tariff?', action: null },
  ])('closes "$name" without moving focus on the page when conflict recovery takes over', async ({ name, action }) => {
    // Arrange: Open the confirmation and watch the control that gets focus after an ordinary close.
    const candidate = buildPlan({
      id: 'created-plan', provider_id: 'p1', name: 'Created Tariff', valid_from: utc('2026-08-15'), monthly_base_fee: 499,
    });
    const incumbent = buildPlan({ id: 'incumbent-plan', provider_id: 'p1', name: 'Current Tariff', monthly_base_fee: 299 });
    mockedCreatePlanOverrides = candidate;
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      changeTariff: vi.fn().mockRejectedValue(addConflict(candidate, [incumbent])),
    }));
    const props = { tariffFormState: { mode: action ? 'closed' as const : 'create' as const } };
    const { rerender } = render(tariffListElement(props));
    const origin = screen.getByRole('button', { name: action ? 'Tariff actions for Ionity Lidl' : 'Submit' });
    if (action) {
      await openMenuAndChoose(`^${action}$`);
    } else {
      await userEvent.setup().click(origin);
    }
    expect(await screen.findByRole('dialog', { name })).toBeInTheDocument();
    const focus = vi.spyOn(origin, 'focus');

    // Act: Conflict recovery needs the screen.
    rerender(tariffListElement({ ...props, recoveryExclusion: true }));

    // Assert: The confirmation is gone, and focus is left to the recovery dialog.
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(focus).not.toHaveBeenCalled();
  });

  it('closes the promotion form when conflict recovery takes over', async () => {
    // Arrange: Open the form from the tariff card.
    const { rerender } = render(tariffListElement());
    await openMenuAndChoose('run temporary promotion');
    expect(screen.getByText('Temporary Promotion Form')).toBeInTheDocument();

    // Act: Conflict recovery needs the screen.
    rerender(tariffListElement({ recoveryExclusion: true }));

    // Assert: The form is gone.
    await waitFor(() => expect(screen.queryByText('Temporary Promotion Form')).not.toBeInTheDocument());
  });

  it('confirms a paid-tariff switch through the hook before completing the save', async () => {
    // Arrange: Reject create, then resolve the explicit switch operation.
    const candidate = buildPlan({
      id: 'created-plan', user_id: 'user-1', provider_id: 'p1', name: 'Created Tariff',
      valid_from: utc('2026-08-15'), monthly_base_fee: 499, ac_price_per_kwh: 35,
    });
    const incumbent = buildPlan({
      id: 'incumbent-plan', user_id: 'user-1', provider_id: 'p1', name: 'Current Tariff',
      valid_from: utc('2026-01-01'), monthly_base_fee: 299, ac_price_per_kwh: 29,
    });
    const changeTariff = vi.fn()
      .mockRejectedValueOnce(addConflict(candidate, [incumbent]))
      .mockResolvedValue(undefined);
    const onSaveComplete = vi.fn();
    mockedCreatePlanOverrides = candidate;
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      logicalTariffs: buildLogicalTariffs([incumbent], utc('2026-08-16')), changeTariff,
    }));
    renderTariffList({ tariffFormState: { mode: 'create' }, onSaveComplete });
    await userEvent.setup().click(screen.getByRole('button', { name: 'Submit' })).catch(() => undefined);

    // Act: Confirm the replacement.
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAccessibleDescription(/Current Tariff then moves to Retired tariffs/);
    await userEvent.setup().click(within(dialog).getByRole('button', { name: 'Switch tariff' }));

    // Assert: The refused create is followed by a switch that names the opened incumbent, then completion fires.
    await waitFor(() => {
      expect(changeTariff.mock.calls).toEqual([
        [{ kind: 'add', plan: candidate }],
        [{ kind: 'switch-paid', incumbentVersionId: incumbent.id, tariff: openedIncumbent(incumbent), plan: candidate }],
      ]);
      expect(onSaveComplete).toHaveBeenCalledWith('p1::created tariff');
    });
  });

  it('does not announce retirement for an incumbent that has later prices', async () => {
    // Arrange: The incumbent's prices that overlap are followed by others without a base fee.
    const candidate = buildPlan({
      id: 'created-plan', provider_id: 'p1', name: 'Created Tariff',
      valid_from: utc('2026-08-15'), valid_to: utc('2026-10-01'), monthly_base_fee: 499,
    });
    const incumbent = buildPlan({
      id: 'incumbent-plan', provider_id: 'p1', name: 'Current Tariff',
      valid_from: utc('2026-01-01'), valid_to: utc('2026-10-01'), monthly_base_fee: 299,
    });
    const later = buildPlan({
      id: 'later-plan', provider_id: 'p1', name: 'Current Tariff', valid_from: utc('2026-10-01'), monthly_base_fee: 0,
    });
    mockedCreatePlanOverrides = candidate;
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      logicalTariffs: [],
      changeTariff: vi.fn().mockRejectedValue(addConflict(candidate, [incumbent, later])),
    }));
    renderTariffList({ tariffFormState: { mode: 'create' } });

    // Act: Submit the candidate.
    await userEvent.setup().click(screen.getByRole('button', { name: 'Submit' }));

    // Assert: The switch is offered without saying that the incumbent retires.
    expect(await screen.findByRole('dialog', { name: 'Switch tariff?' })).not.toHaveTextContent('Retired tariffs');
  });

  it('leaves focus to the list after a successful paid-tariff switch', async () => {
    // Arrange: The app closes the form when the switch is saved.
    const candidate = buildPlan({
      id: 'created-plan', provider_id: 'p1', name: 'Created Tariff', valid_from: utc('2026-08-15'), monthly_base_fee: 499,
    });
    const incumbent = buildPlan({ id: 'incumbent-plan', provider_id: 'p1', name: 'Current Tariff', monthly_base_fee: 299 });
    mockedCreatePlanOverrides = candidate;
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      changeTariff: vi.fn().mockRejectedValueOnce(addConflict(candidate, [incumbent])).mockResolvedValue(undefined),
    }));
    function App() {
      const [mode, setMode] = useState<'create' | 'closed'>('create');
      return tariffListElement({ tariffFormState: { mode }, onSaveComplete: () => setMode('closed') });
    }
    const user = userEvent.setup();
    render(<App />);
    const submit = screen.getByRole('button', { name: 'Submit' });
    await user.click(submit);
    const confirm = await screen.findByRole('button', { name: 'Switch tariff' });
    const focus = vi.spyOn(submit, 'focus');

    // Act: Confirm the switch.
    await user.click(confirm);

    // Assert: The dialog and the form are gone, and the old submit button did not take focus.
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(submit).not.toBeInTheDocument();
    expect(focus).not.toHaveBeenCalled();
  });

  it('keeps confirmation visible when the paid-tariff switch fails', async () => {
    // Arrange: Make the explicit switch operation fail after confirmation.
    const candidate = buildPlan({
      id: 'created-plan', user_id: 'user-1', provider_id: 'p1', name: 'Created Tariff',
      valid_from: utc('2026-08-15'), monthly_base_fee: 499, ac_price_per_kwh: 35,
    });
    const incumbent = buildPlan({
      id: 'incumbent-plan', user_id: 'user-1', provider_id: 'p1', name: 'Current Tariff',
      valid_from: utc('2026-01-01'), monthly_base_fee: 299, ac_price_per_kwh: 29,
    });
    const changeTariff = vi.fn()
      .mockRejectedValueOnce(addConflict(candidate, [incumbent]))
      .mockRejectedValueOnce(new Error('switch failed'))
      .mockResolvedValueOnce(undefined);
    mockedCreatePlanOverrides = candidate;
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      changeTariff,
    }));
    renderTariffList({ tariffFormState: { mode: 'create' } });
    await userEvent.setup().click(screen.getByRole('button', { name: 'Submit' })).catch(() => undefined);

    // Act: Confirm the switch, which rejects.
    const dialog = await screen.findByRole('dialog');
    await userEvent.setup().click(within(dialog).getByRole('button', { name: 'Switch tariff' })).catch(() => undefined);

    // Assert: Failure is recoverable and confirmation remains open.
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/switch failed|could not switch/i);

    // Act and Assert: Retrying uses the same proposal, without another add.
    await userEvent.setup().click(within(dialog).getByRole('button', { name: 'Switch tariff' }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(changeTariff.mock.calls[2]).toEqual(changeTariff.mock.calls[1]);
  });

  it('does not offer confirmation for ambiguous paid-tariff conflicts', async () => {
    // Arrange: Reject with multiple overlapping paid incumbents.
    const candidate = buildPlan({
      id: 'created-plan', user_id: 'user-1', provider_id: 'p1', name: 'Created Tariff',
      valid_from: utc('2026-08-15'), monthly_base_fee: 499, ac_price_per_kwh: 35,
    });
    const conflicts = [
      buildPlan({ id: 'incumbent-a', user_id: 'user-1', provider_id: 'p1', name: 'Current A', monthly_base_fee: 299 }),
      buildPlan({ id: 'incumbent-b', user_id: 'user-1', provider_id: 'p1', name: 'Current B', monthly_base_fee: 399 }),
    ];
    mockedCreatePlanOverrides = candidate;
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({
      changeTariff: vi.fn().mockRejectedValue(addConflict(candidate, conflicts)),
    }));
    renderTariffList({ tariffFormState: { mode: 'create' } });

    // Act: Submit the candidate.
    await userEvent.setup().click(screen.getByRole('button', { name: 'Submit' })).catch(() => undefined);

    // Assert: No unsafe switch affordance is shown; the refusal is surfaced in the form as is.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent('“Current A” already has a monthly base fee');
  });

  it.each(['loading', 'failed'] as const)('treats a locally retired target as conclusively unavailable while hydration is %s', (status) => {
    const retired = buildLogicalTariff({ lifecycle: { kind: 'retired', finalEffectiveVersion: null, finalActiveDate: '2026-08-16' } });
    const hydration = status === 'failed'
      ? { status, failureKind: 'network' as const }
      : { status };
    vi.mocked(useChargingPlans).mockReturnValue(buildHookValue({ logicalTariffs: [retired] }));
    renderTariffList({
      tariffFormState: { mode: 'edit', logicalTariffKey: 'p1::lidl', target: { kind: 'default' } },
      tariffLocationHydration: { providers: hydration, chargingPlans: hydration, onRetry: vi.fn() },
    });
    expect(screen.getByText(/tariff is no longer available/i)).toBeInTheDocument();
    expect(screen.queryByText(/temporarily unavailable/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/tariff editor/i)).not.toBeInTheDocument();
  });
});
