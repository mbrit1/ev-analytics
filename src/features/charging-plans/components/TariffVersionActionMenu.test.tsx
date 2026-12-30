import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyDeviceProfile } from '../../../test/deviceProfile';
import * as SharedUi from '../../../shared/ui';
import * as tariffActionMenuModule from './TariffVersionActionMenu';

const { TariffVersionActionMenu } = tariffActionMenuModule;

type TariffActionDescriptor = {
  id: string;
  group: 'primary' | 'separated' | 'danger';
  label: string;
};

type TariffActionPresentation = 'sheet' | 'menu';

type TariffActionModuleContract = {
  getTariffActionDescriptors?: (input: {
    canRetire: boolean;
    scheduledEdits?: readonly { versionId: string; startLabel: string }[];
  }) => readonly TariffActionDescriptor[];
  selectTariffActionPresentation?: (input: {
    width: number;
    pointer: 'fine' | 'coarse' | 'unavailable' | 'ambiguous';
    hover: 'hover' | 'none' | 'unavailable' | 'ambiguous';
  }) => TariffActionPresentation;
};

const tariffActionContract = tariffActionMenuModule as TariffActionModuleContract;

/**
 * Test suite for the tariff version action menu.
 *
 * Verifies required menu labels, action callbacks, and governed control sizing.
 */
describe('TariffVersionActionMenu', () => {
  beforeEach(() => applyDeviceProfile('touch'));

  it('keeps tariff overlay policy inside charging-plans without a shared or app-owned overlay API', () => {
    // Arrange: Read the app composition boundary and the shared UI public surface.
    const appSource = readFileSync(resolve(process.cwd(), 'src/app/App.tsx'), 'utf8');

    // Act: Inspect only the feature contract names and overlay modules governed by ADR 011.
    const sharedExports = SharedUi as Record<string, unknown>;

    // Assert: App does not own tariff availability/presentation and shared UI exposes no tariff overlay API.
    expect(appSource).not.toMatch(/getTariffActionDescriptors|selectTariffActionPresentation/);
    expect(appSource).not.toMatch(/TariffAction(?:Sheet|Popover)|tariffActionPlacement/);
    expect(sharedExports).not.toHaveProperty('TariffActionSheet');
    expect(sharedExports).not.toHaveProperty('TariffActionPopover');
    expect(sharedExports).not.toHaveProperty('calculateTariffActionPlacement');
  });

  it('derives the ordered, grouped exceptional actions from one feature-owned availability definition', () => {
    // Arrange: Request actions for a tariff that remains eligible for retirement.
    const getTariffActionDescriptors = tariffActionContract.getTariffActionDescriptors;

    // Act: Resolve the feature's public availability result.
    expect(getTariffActionDescriptors).toBeTypeOf('function');
    const actions = getTariffActionDescriptors!({ canRetire: true });

    // Assert: Promotion leads, Retire is separate when eligible, and Delete remains isolated.
    expect(actions).toEqual([
      { id: 'promotion', group: 'primary', label: 'Run temporary promotion' },
      { id: 'retire', group: 'separated', label: 'Retire tariff' },
      { id: 'delete', group: 'danger', label: 'Delete tariff' },
    ]);
    expect(actions.map((action) => action.id)).not.toContain('edit');
    expect(actions.map((action) => action.id)).not.toContain('add');
  });

  it('omits only the ineligible Retire action while preserving the promotion-first and separately destructive model', () => {
    // Arrange: Request actions for a tariff whose retirement is not eligible.
    const getTariffActionDescriptors = tariffActionContract.getTariffActionDescriptors;

    // Act: Resolve the feature's public availability result.
    expect(getTariffActionDescriptors).toBeTypeOf('function');
    const actions = getTariffActionDescriptors!({ canRetire: false });

    // Assert: The remaining actions retain their deliberate order and grouping.
    expect(actions).toEqual([
      { id: 'promotion', group: 'primary', label: 'Run temporary promotion' },
      { id: 'delete', group: 'danger', label: 'Delete tariff' },
    ]);
  });

  it.each([
    [{ width: 767, pointer: 'fine', hover: 'hover' }, 'sheet'],
    [{ width: 768, pointer: 'fine', hover: 'hover' }, 'menu'],
    [{ width: 1024, pointer: 'coarse', hover: 'hover' }, 'sheet'],
    [{ width: 1024, pointer: 'fine', hover: 'none' }, 'sheet'],
    [{ width: 1024, pointer: 'unavailable', hover: 'unavailable' }, 'sheet'],
    [{ width: 1024, pointer: 'ambiguous', hover: 'ambiguous' }, 'sheet'],
  ] as const)('selects the %s presentation for a capability snapshot', (capabilities, expectedPresentation) => {
    // Arrange: Provide the complete input capability snapshot at the md boundary.
    const selectTariffActionPresentation = tariffActionContract.selectTariffActionPresentation;

    // Act: Ask feature-owned policy to select exactly one action presentation.
    expect(selectTariffActionPresentation).toBeTypeOf('function');
    const presentation = selectTariffActionPresentation!(capabilities);

    // Assert: Only fine-pointer hover input at 768px or wider receives the menu.
    expect(presentation).toBe(expectedPresentation);
  });

  it.each([
    ['touch', 'dialog', 'button'],
    ['desktop', 'menu', 'menuitem'],
    ['unavailable', 'dialog', 'button'],
  ] as const)('renders reachable actions for the %s profile as a %s', async (profile, surfaceRole, actionRole) => {
    // Arrange: Render the menu on the requested device profile.
    applyDeviceProfile(profile);
    const onPromotion = vi.fn();
    const user = userEvent.setup();
    render(
      <TariffVersionActionMenu
        label="Ionity Lidl"
        displayIdentity="Ionity"
        onRetire={vi.fn()}
        onPromotion={onPromotion}
        onDelete={vi.fn()}
      />,
    );
    const trigger = screen.getByRole('button', { name: 'Tariff actions for Ionity Lidl' });

    // Act: Open the surface and choose the promotion action.
    expect(trigger).toHaveAttribute('aria-haspopup', surfaceRole);
    await user.click(trigger);
    const surface = screen.getByRole(surfaceRole, { name: 'Tariff actions for Ionity Lidl' });
    for (const name of ['Run temporary promotion', 'Retire tariff', 'Delete tariff']) {
      expect(within(surface).getByRole(actionRole, { name })).toBeInTheDocument();
    }
    await user.click(within(surface).getByRole(actionRole, { name: 'Run temporary promotion' }));

    // Assert: The chosen action is dispatched once.
    expect(onPromotion).toHaveBeenCalledTimes(1);
  });

  it('renders Retire alongside the unchanged promotion and delete actions', async () => {
    // Arrange: Render the menu with a callback for every active-tariff action.
    const onRetire = vi.fn();
    const onPromotion = vi.fn();
    const onDelete = vi.fn();
    const user = userEvent.setup();

    render(
      <TariffVersionActionMenu
        label="Ionity Lidl"
        displayIdentity="Ionity"
        onRetire={onRetire}
        onPromotion={onPromotion}
        onDelete={onDelete}
      />,
    );

    // Act: Open the menu and trigger each action.
    await user.click(screen.getByRole('button', { name: /tariff actions for ionity lidl/i }));
    await user.click(screen.getByRole('button', { name: /retire tariff/i }));
    await user.click(screen.getByRole('button', { name: /tariff actions for ionity lidl/i }));
    await user.click(screen.getByRole('button', { name: /run temporary promotion/i }));
    await user.click(screen.getByRole('button', { name: /tariff actions for ionity lidl/i }));
    await user.click(screen.getByRole('button', { name: /delete tariff/i }));

    // Assert: Retire is reachable without changing the established actions.
    expect(onRetire).toHaveBeenCalledTimes(1);
    expect(onPromotion).toHaveBeenCalledTimes(1);
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: /edit details/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /change price permanently/i })).not.toBeInTheDocument();
  });

  it('uses governed surface tokens and 44px minimum controls', () => {
    // Arrange: Render the action menu without interacting.
    render(
      <TariffVersionActionMenu
        label="Ionity Lidl"
        displayIdentity="Ionity"
        onRetire={vi.fn()}
        onPromotion={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    // Act: Inspect the trigger classes.
    const trigger = screen.getByRole('button', { name: /tariff actions for ionity lidl/i });

    // Assert: The trigger stays quiet by default while preserving the touch target and adaptive states.
    expect(trigger.className).toContain('bg-transparent');
    expect(trigger.className).toContain('border-transparent');
    expect(trigger.className).toContain('text-secondary');
    expect(trigger.className).toContain('min-h-[44px]');
    expect(trigger.className).toContain('min-w-[44px]');
    expect(trigger.className).toContain('[@media(min-width:768px)_and_(hover:hover)_and_(pointer:fine)]:hover:bg-secondary/5');
    expect(trigger.className).toContain('[@media(min-width:768px)_and_(hover:hover)_and_(pointer:fine)]:hover:text-primary');
    expect(trigger.className).toContain('focus-visible:ring-accent');
    expect(trigger.className).not.toContain('bg-surface');
  });

  it('closes when focus or pointer interaction moves outside the menu', async () => {
    // Arrange: Render the action menu next to another focusable page control.
    const user = userEvent.setup();
    render(
      <div>
        <TariffVersionActionMenu
          label="Ionity Lidl"
          displayIdentity="Ionity"
          onRetire={vi.fn()}
          onPromotion={vi.fn()}
          onDelete={vi.fn()}
        />
        <button type="button">Outside control</button>
      </div>
    );

    // Act: Open the menu, move focus outside, reopen it, then click elsewhere on the page.
    await user.click(screen.getByRole('button', { name: /tariff actions for ionity lidl/i }));
    expect(screen.getByRole('button', { name: /run temporary promotion/i })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /outside control/i }));
    await user.click(screen.getByRole('button', { name: /tariff actions for ionity lidl/i }));
    expect(screen.getByRole('button', { name: /delete tariff/i })).toBeInTheDocument();
    await user.click(document.body);

    // Assert: The menu surface is dismissed after outside focus and outside pointer interaction.
    expect(screen.queryByRole('button', { name: /run temporary promotion/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /delete tariff/i })).not.toBeInTheDocument();
  });
});
