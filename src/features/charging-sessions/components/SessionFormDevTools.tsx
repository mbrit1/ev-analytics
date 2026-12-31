import React from 'react';
import { createPortal } from 'react-dom';
import { type Control, type FieldValues } from 'react-hook-form';
import { isMockMode } from '../../../infra/mocks';

// The direct DEV test lets the bundler drop the import from production builds.
const DevTool = import.meta.env.DEV
  ? React.lazy(async () => ({ default: (await import('react-hook-form/devtools')).DevTool }))
  : null;

/** Props for the session form inspector. */
interface SessionFormDevToolsProps<TValues extends FieldValues, TOutput> {
  /** Control of the form to inspect. */
  control: Control<TValues, unknown, TOutput>;
}

/**
 * Opt-in React Hook Form inspector for mock development, where all data is synthetic.
 *
 * Renders into the document body, so that its controls can never submit the form.
 */
export function SessionFormDevTools<TValues extends FieldValues, TOutput>(
  { control }: SessionFormDevToolsProps<TValues, TOutput>,
) {
  if (!DevTool || !isMockMode() || import.meta.env.VITE_ENABLE_FORM_DEVTOOLS !== 'true') {
    return null;
  }

  return createPortal(
    <React.Suspense fallback={null}>
      {/*
        * The default top-right position covers the close button of the form. On the
        * left the open panel clears a wide layout's form, and the raised toggle
        * clears the mobile dock and the sidebar's collapse button.
        */}
      <DevTool
        control={control as unknown as Control}
        placement="bottom-left"
        styles={{ button: { bottom: 'calc(6rem + env(safe-area-inset-bottom))' } }}
      />
    </React.Suspense>,
    document.body,
  );
}
