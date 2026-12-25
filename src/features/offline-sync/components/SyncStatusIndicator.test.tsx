import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { SyncStatusIndicator } from './SyncStatusIndicator';

/** Both responsive headers render the same shell observation and unchanged wording. */
describe('SyncStatusIndicator', () => {
  it.each([
    ['syncing', 'syncing', 'Syncing'],
    ['synced', 'synced', 'Synced'],
    ['pending', 'pending', 'Pending Sync'],
    ['sync-issue', 'issue', 'Sync issue'],
  ] as const)('renders %s', (displayState, label, text) => {
    // Arrange
    const indicator = <SyncStatusIndicator displayState={displayState} />;

    // Act
    render(indicator);

    // Assert
    expect(screen.getByLabelText('Sync status ' + label)).toHaveTextContent(text);
  });
});
