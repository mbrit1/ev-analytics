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

/**
 * Sets width, pointer and hover together for the running test and restores them
 * when it finishes. Call it from a test or a `beforeEach` hook.
 */
export function applyDeviceProfile(profile: DeviceProfile): void {
  const { width, features } = PROFILES[profile];
  const originalWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
  const originalMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia');

  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: features ? createMatchMedia(width, features) : undefined,
  });

  onTestFinished(() => {
    for (const [name, descriptor] of [['innerWidth', originalWidth], ['matchMedia', originalMatchMedia]] as const) {
      if (descriptor) Object.defineProperty(window, name, descriptor);
      else Reflect.deleteProperty(window, name);
    }
  });
}
