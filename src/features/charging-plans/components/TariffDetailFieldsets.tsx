import type { FieldErrors, Path, UseFormRegister } from 'react-hook-form';
import { ThinInput } from '../../../shared/ui';
import type { TariffDetailFormFields } from './tariffDetails';

type DetailField = { name: keyof TariffDetailFormFields; label: string };

const PRICE_SECTIONS: { id: string; title: string; fields: DetailField[] }[] = [
  {
    id: 'charging-prices',
    title: 'Charging Prices',
    fields: [{ name: 'ac_price', label: 'AC Price' }, { name: 'dc_price', label: 'DC Price' }],
  },
  {
    id: 'roaming-prices',
    title: 'Roaming Prices',
    fields: [{ name: 'roaming_ac_price', label: 'Roaming AC Price' }, { name: 'roaming_dc_price', label: 'Roaming DC Price' }],
  },
  {
    id: 'additional-fees',
    title: 'Additional Fees',
    fields: [{ name: 'monthly_base_fee', label: 'Monthly Base Fee' }, { name: 'session_fee', label: 'Session Fee' }],
  },
];

const HEADING_CLASS = 'text-[13px] font-semibold text-slab-secondary uppercase tracking-wider';

/** Props for {@link TariffDetailFieldsets}. */
export interface TariffDetailFieldsetsProps<TFields extends TariffDetailFormFields> {
  register: UseFormRegister<TFields>;
  errors: FieldErrors<TFields>;
  /** Heading level below the title of the form or of the opened prices. */
  headingLevel: 3 | 4;
  /** Explains where prefilled prices come from. */
  pricesNote?: string;
}

/** Prices, fees, affiliation and notes of one tariff version, shared by all tariff forms that edit them. */
export function TariffDetailFieldsets<TFields extends TariffDetailFormFields>({
  register,
  errors,
  headingLevel,
  pricesNote,
}: TariffDetailFieldsetsProps<TFields>): React.ReactElement {
  const Heading = `h${headingLevel}` as const;

  return (
    <>
      {PRICE_SECTIONS.map(({ id, title, fields }, index) => (
        <section key={id} className="space-y-6" aria-labelledby={`tariff-section-${id}`}>
          <Heading id={`tariff-section-${id}`} className={HEADING_CLASS}>{title}</Heading>
          {index === 0 && pricesNote && <p className="text-sm text-slab-secondary">{pricesNote}</p>}
          {fields.map(({ name, label }) => (
            <ThinInput
              key={name}
              label={label}
              unit="€"
              inputMode="decimal"
              placeholder="0,00"
              className="tabular-nums"
              {...register(name as Path<TFields>)}
              error={errors[name]?.message as string | undefined}
            />
          ))}
        </section>
      ))}

      <section className="space-y-6" aria-labelledby="tariff-section-advanced">
        <Heading id="tariff-section-advanced" className={HEADING_CLASS}>Advanced</Heading>
        <ThinInput label="Affiliation" type="text" {...register('affiliation' as Path<TFields>)} />
        <ThinInput label="Notes" type="text" {...register('notes' as Path<TFields>)} />
      </section>
    </>
  );
}
