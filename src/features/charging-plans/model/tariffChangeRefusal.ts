/** Why a tariff change was refused. */
export type TariffChangeRefusalReason =
  | 'changed'
  | 'retired'
  | 'overlap'
  | 'paid-overlap'
  | 'gap'
  | 'dates'
  | 'prices';

/** A tariff change that was not saved. The message is written for the user and can be shown as is. */
export class TariffChangeRefusedError extends Error {
  public readonly reason: TariffChangeRefusalReason;

  constructor(reason: TariffChangeRefusalReason, message: string) {
    super(message);
    this.name = 'TariffChangeRefusedError';
    this.reason = reason;
  }
}
