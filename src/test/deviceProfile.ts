import { onTestFinished } from 'vitest';

/** Device classes that responsive UI tests can ask for. */
export type DeviceProfile = 'touch' | 'desktop' | 'unavailable';

/** Width and matching media features of each profile; null means no `matchMedia` at all. */
const PROFILES: Record<DeviceProfile, { width: number; features: readonly string[] | null }> = {
  touch: { width: 390, features: ['pointer: coarse', 'hover: none'] },
  desktop: { width: 1024, features: ['pointer: fine', 'hover: hover'] },
  unavailable: { width: 1024, features: null },
};

function createMatchMedia(width: number, features: readonly string[]): typeof window.matchMedia {
  return (query) => {
    const feature = query.slice(1, -1);
    const minWidth = /^min-width: (\d+)px$/.exec(feature);
    if (!minWidth && !/^(pointer|hover): [a-z]+$/.test(feature)) {
      throw new Error(`The test device profile does not describe the media query ${query}`);
    }

    return Object.assign(new EventTarget(), {
      media: query,
      matches: minWidth ? width >= Number(minWidth[1]) : features.includes(feature),
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
    });
  };
}

function overrideWindow(name: 'innerWidth' | 'innerHeight' | 'matchMedia', value: unknown): void {
  const original = Object.getOwnPropertyDescriptor(window, name);
  Object.defineProperty(window, name, { configurable: true, writable: true, value });
  onTestFinished(() => {
    if (original) Object.defineProperty(window, name, original);
    else Reflect.deleteProperty(window, name);
  });
}

/**
 * Sets the viewport size for the running test and restores it when the test
 * finishes. Use it when a test depends on size alone, not on pointer or hover.
 */
export function applyViewport({ width, height }: { width?: number; height?: number }): void {
  if (width !== undefined) overrideWindow('innerWidth', width);
  if (height !== undefined) overrideWindow('innerHeight', height);
}

/**
 * Sets width, pointer and hover together for the running test and restores them
 * when it finishes. Call it from a test or a `beforeEach` hook.
 */
export function applyDeviceProfile(profile: DeviceProfile): void {
  const { width, features } = PROFILES[profile];
  applyViewport({ width });
  overrideWindow('matchMedia', features ? createMatchMedia(width, features) : undefined);
}
