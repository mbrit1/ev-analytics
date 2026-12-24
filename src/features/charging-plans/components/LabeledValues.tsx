/** Props for {@link LabeledValues}. */
export interface LabeledValuesProps {
  rows: readonly (readonly [label: string, value: string])[];
}

/** Lists fixed values with their labels, which wrap when space is tight. */
export function LabeledValues({ rows }: LabeledValuesProps): React.ReactElement {
  return (
    <dl className="space-y-3 text-sm">
      {rows.map(([label, value]) => (
        <div key={label} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <dt className="text-slab-secondary">{label}</dt>
          <dd className="font-medium text-primary tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
