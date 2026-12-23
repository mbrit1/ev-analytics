import type { MouseEvent } from 'react';
import { describe, expect, it } from 'vitest';
import { isOrdinaryLinkActivation } from './isOrdinaryLinkActivation';

/** Links that the app follows itself must keep the browser's own ways to open them. */
describe('isOrdinaryLinkActivation', () => {
  it.each([
    ['ordinary primary', { button: 0 }, {}, true],
    ['ctrl click', { button: 0, ctrlKey: true }, {}, false],
    ['meta click', { button: 0, metaKey: true }, {}, false],
    ['shift click', { button: 0, shiftKey: true }, {}, false],
    ['alt click', { button: 0, altKey: true }, {}, false],
    ['middle click', { button: 1 }, {}, false],
    ['download', { button: 0 }, { download: 'tariff.csv' }, false],
    ['new target', { button: 0 }, { target: '_blank' }, false],
  ])('recognizes %s', (_label, eventOverrides, anchorProperties, expected) => {
    // Arrange: Build the click as the link receives it.
    const currentTarget = Object.assign(document.createElement('a'), anchorProperties);
    const event = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, currentTarget, ...eventOverrides };

    // Act and Assert: Only an ordinary click belongs to the app.
    expect(isOrdinaryLinkActivation(event as unknown as MouseEvent<HTMLAnchorElement>)).toBe(expected);
  });
});
