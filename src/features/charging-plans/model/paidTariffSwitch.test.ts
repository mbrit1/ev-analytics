import { describe, expect, it } from 'vitest';
import type { ChargingPlan } from '../../../infra/db';
import { evaluatePaidTariffSwitch } from './paidTariffSwitch';

const day = (date: string) => new Date(`2027-${date}T00:00:00Z`);
const plus: ChargingPlan = {
  id: 'early', user_id: 'driver', provider_id: 'provider', name: 'Plus',
  valid_from: day('01-01'), valid_to: null, monthly_base_fee: 499, session_fee: 0,
  created_at: day('01-01'), updated_at: day('01-01'),
};
const pro = { ...plus, id: 'new', name: 'Pro', valid_from: day('03-01') };
const march = { ...plus, valid_to: day('04-01') };
const later = { ...plus, id: 'later', name: ' PLUS ', valid_from: day('04-01') };
const free = { ...later, monthly_base_fee: 0, ac_price_per_kwh: 35 };
const max = { ...later, id: 'other', name: 'Max' };

/** A paid switch shortens one version, but retirement depends on its whole tariff. */
describe('paid tariff switch eligibility', () => {
  it.each([
    ['no tariffs', pro, []],
    ['an empty paid interval', pro, [{ ...later, valid_to: later.valid_from }]],
    ['no fee on the new tariff', { ...pro, monthly_base_fee: 0 }, [plus]],
    ['no existing fee', pro, [free]],
    ['adjacent prices', { ...pro, valid_from: day('04-01') }, [march]],
    ['irrelevant rows', pro, [{ ...plus, user_id: 'foreign' }, { ...plus, provider_id: 'other' }, { ...plus, deleted_at: day('02-01') }]],
  ] as const)('allows an ordinary add with %s', (_case, candidate, versions) => {
    // Arrange and Act
    const decision = evaluatePaidTariffSwitch(candidate, versions, day('04-01'));

    // Assert
    expect(decision.kind).toBe('none');
  });

  it.each([
    ['an open end', pro, [plus], '02-01', ['early']],
    ['a finite replacement', { ...pro, valid_to: day('03-15') }, [plus], '02-01', ['early']],
    ['the last active day', pro, [march], '03-31', ['early']],
    ['a scheduled tariff', pro, [{ ...plus, valid_from: day('02-01') }], '01-01', ['early']],
    ['another free tariff', pro, [plus, { ...free, name: 'Free' }], '03-01', ['early']],
    ['later free prices now in effect', pro, [free, march], '05-01', ['early', 'later']],
    ['later paid prices outside the replacement', { ...pro, valid_to: day('04-01') }, [later, march], '02-01', ['early', 'later']],
  ] as const)('identifies the exact version and its timeline with %s', (_case, candidate, versions, today, ids) => {
    // Arrange and Act
    const decision = evaluatePaidTariffSwitch(candidate, versions, day(today));

    // Assert
    expect(decision).toMatchObject({
      kind: 'eligible', incumbent: { id: 'early' },
      versions: ids.map((id) => ({ id })),
    });
  });

  it.each([
    ['same start', [{ ...plus, valid_from: pro.valid_from }], 'not-earlier'],
    ['later start', [later], 'not-earlier'],
    ['different tariffs', [march, max], 'multiple'],
    ['successive prices', [march, later], 'multiple'],
    ['same tariff', [{ ...plus, name: '  pRO ' }], 'same-tariff'],
  ] as const)('refuses a switch with %s', (_case, versions, reason) => {
    // Arrange and Act
    const decision = evaluatePaidTariffSwitch(pro, versions, day('02-01'));

    // Assert
    expect(decision).toMatchObject({ kind: 'ineligible', reason, conflicts: versions });
  });

  it.each([
    ['yesterday', [{ ...march, valid_to: day('06-01') }], 'Plus', '2027-05-31'],
    ['before another retired tariff', [march, { ...max, valid_to: day('06-01') }], 'Max', '2027-05-31'],
    ['before a current tariff', [march, max], 'Plus', '2027-03-31'],
    ['before an empty future period', [march, { ...free, valid_from: day('07-01'), valid_to: day('07-01') }], 'Plus', '2027-03-31'],
    ['after a shorter overlapping free period', [
      march, { ...free, valid_from: day('02-01'), valid_to: day('02-28') },
    ], 'Plus', '2027-03-31'],
    ['after free prices', [march, { ...free, valid_to: day('06-01') }], 'Plus', '2027-05-31'],
  ] as const)('reports the final day when paid prices ended %s', (_case, versions, name, finalActiveDate) => {
    // Arrange and Act
    const decision = evaluatePaidTariffSwitch(pro, versions, day('06-01'));

    // Assert
    expect(decision).toMatchObject({ kind: 'retired', name, finalActiveDate });
  });
});
