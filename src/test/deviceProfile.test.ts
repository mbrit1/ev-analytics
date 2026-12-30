import { describe, expect, it, onTestFinished } from 'vitest';
import { applyDeviceProfile, applyViewport } from './deviceProfile';

const matches = (query: string) => window.matchMedia(query).matches;

/**
 * Test suite for the explicit device profile used by responsive UI tests.
 *
 * Verifies that width and media queries agree and that the environment is put
 * back after each test.
 */
describe('applyDeviceProfile', () => {
  it('reports a narrow coarse-pointer device for touch', () => {
    // Arrange and Act
    applyDeviceProfile('touch');

    // Assert
    expect(window.innerWidth).toBe(390);
    expect(matches('(min-width: 768px)')).toBe(false);
    expect(matches('(pointer: coarse)')).toBe(true);
    expect(matches('(pointer: fine)')).toBe(false);
    expect(matches('(hover: none)')).toBe(true);
    expect(matches('(hover: hover)')).toBe(false);
  });

  it('reports a wide fine-pointer device with hover for desktop', () => {
    // Arrange and Act
    applyDeviceProfile('desktop');

    // Assert
    expect(window.innerWidth).toBe(1024);
    expect(matches('(min-width: 768px)')).toBe(true);
    expect(matches('(pointer: fine)')).toBe(true);
    expect(matches('(pointer: coarse)')).toBe(false);
    expect(matches('(hover: hover)')).toBe(true);
    expect(matches('(hover: none)')).toBe(false);
  });

  it('removes matchMedia when capabilities are unavailable', () => {
    // Arrange and Act
    applyDeviceProfile('unavailable');

    // Assert
    expect(window.innerWidth).toBe(1024);
    expect(window.matchMedia).toBeUndefined();
  });

  it('rejects a media query that no profile describes', () => {
    // Arrange
    applyDeviceProfile('desktop');

    // Act and Assert
    expect(() => window.matchMedia('(prefers-color-scheme: dark)')).toThrow(/device profile/);
  });

  it('rejects a compound media query instead of answering false', () => {
    // Arrange
    applyDeviceProfile('desktop');

    // Act and Assert
    expect(() => window.matchMedia('(pointer: fine) and (hover: hover)')).toThrow(/device profile/);
  });

  it('lets a test replace the profile chosen before it', () => {
    // Arrange
    applyDeviceProfile('touch');

    // Act
    applyDeviceProfile('desktop');

    // Assert
    expect(window.innerWidth).toBe(1024);
  });

  it('restores width and matchMedia when the test finishes, also after a replaced profile', () => {
    // Arrange: Finish hooks run in reverse order, so this one sees the restored environment.
    const original = { width: window.innerWidth, matchMedia: window.matchMedia };
    onTestFinished(() => {
      expect(window.innerWidth).toBe(original.width);
      expect(window.matchMedia).toBe(original.matchMedia);
    });

    // Act
    applyDeviceProfile('touch');
    applyDeviceProfile('desktop');

    // Assert
    expect(window.matchMedia).not.toBe(original.matchMedia);
  });

  it('sets only the viewport sizes it is given and restores them when the test finishes', () => {
    // Arrange: Finish hooks run in reverse order, so this one sees the restored environment.
    const original = { width: window.innerWidth, height: window.innerHeight };
    onTestFinished(() => {
      expect(window.innerWidth).toBe(original.width);
      expect(window.innerHeight).toBe(original.height);
    });

    // Act
    applyViewport({ width: 320 });
    applyViewport({ height: 700 });

    // Assert
    expect(window.innerWidth).toBe(320);
    expect(window.innerHeight).toBe(700);
  });
});
