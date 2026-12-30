import type { Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) });

const BOUNDARY_RULES = ['boundaries/feature-public-api', 'no-restricted-imports'];
const featuresRoot = fileURLToPath(new URL('../src/features/', import.meta.url));

/** Names that Vite or TypeScript could pick as the entry of a feature directory. */
const ENTRY_POINT = /^(package\.json|index(\.(mjs|js|mts|ts|jsx|tsx|json))?)$/;

/** Lints a probe module that does not exist on disk and returns the boundary rules it broke. */
async function brokenRules(filePath: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  const fatal = result.messages.find((message) => message.fatal);
  if (fatal) throw new Error(fatal.message);
  return result.messages
    .map((message) => message.ruleId ?? '')
    .filter((ruleId) => BOUNDARY_RULES.includes(ruleId));
}

const probe = (specifier: string) => `import '${specifier}';\n`;

/**
 * Runs the repository ESLint configuration against probe imports, so that a
 * config change cannot silently open a hole in the documented layer boundaries.
 */
describe('ESLint layer boundaries', () => {
  it.each([
    ['src/features/analytics/Probe.tsx', '../charging-plans/services/x'],
    ['src/features/analytics/components/Probe.tsx', '../../charging-plans/services/x'],
    ['src/features/analytics/components/a/Probe.tsx', '../../../charging-plans/services/x'],
    ['src/features/analytics/components/a/b/Probe.tsx', '../../../../charging-plans/services/x'],
    ['src/features/analytics/components/Probe.tsx', '../../../features/charging-plans/services/x'],
    ['src/features/analytics/components/Probe.tsx', '../../charging-plans/anything'],
    ['src/features/analytics/Probe.tsx', '/src/features/charging-plans/services/x'],
    ['src/features/analytics/Probe.tsx', '../charging-plans/index.mjs'],
    ['src/app/Probe.tsx', '/features/../src/features/charging-plans/services/x'],
    ['src/app/Probe.tsx', '../features/charging-plans/components/x'],
    ['src/app/Probe.tsx', '../features/charging-plans/x'],
    ['src/app/a/b/Probe.tsx', '../../../features/charging-plans/model/x'],
    ['src/mocks/Probe.ts', '../features/charging-plans/model/x'],
    ['src/features/analytics/Probe.tsx', '../../Features/charging-plans/services/x'],
    ['src/features/analytics/Probe.tsx', '/SRC/features/charging-plans/services/x'],
    ['src/app/Probe.tsx', '../Features/charging-plans/model/x'],
    ['src/app/Probe.tsx', '../features/charging-plans/index.tsx'],
  ])('rejects a private feature path from %s: %s', async (filePath, specifier) => {
    // Arrange
    const code = probe(specifier);

    // Act
    const broken = await brokenRules(filePath, code);

    // Assert
    expect(broken).toEqual(['boundaries/feature-public-api']);
  });

  it.each([
    ["export * from '../charging-plans/model/x';"],
    ["export { x } from '../charging-plans/model/x';"],
    ["export const load = () => import('../charging-plans/model/x');"],
    ["export type X = import('../charging-plans/model/x').X;"],
    ["vi.mock('../charging-plans/model/x');"],
    ["export const actual = vi.importActual('../charging-plans/model/x');"],
  ])('rejects other ways of reaching a private path: %s', async (code) => {
    // Arrange
    const filePath = 'src/features/analytics/Probe.test.ts';

    // Act
    const broken = await brokenRules(filePath, code);

    // Assert
    expect(broken).toEqual(['boundaries/feature-public-api']);
  });

  it.each([
    ['src/features/analytics/Probe.tsx', '../charging-plans'],
    ['src/features/analytics/Probe.tsx', '../charging-plans/index'],
    ['src/features/analytics/components/a/Probe.tsx', '../../../charging-plans'],
    ['src/features/analytics/components/a/Probe.tsx', '../../../charging-plans/index.ts'],
    ['src/features/analytics/Probe.tsx', './services/x'],
    ['src/features/analytics/Probe.tsx', '../Analytics/services/x'],
    ['src/features/analytics/components/a/Probe.tsx', '../../services/x'],
    ['src/features/analytics/components/a/Probe.tsx', '../../../analytics/model/x'],
    ['src/features/analytics/components/a/Probe.tsx', '../../../../infra/db'],
    ['src/features/analytics/components/a/Probe.tsx', '../../../../shared/ui/x'],
    ['src/app/Probe.tsx', '../features/charging-plans'],
    ['src/app/Probe.tsx', '../features/charging-plans/index.js'],
  ])('allows a public or same-feature import from %s: %s', async (filePath, specifier) => {
    // Arrange
    const code = probe(specifier);

    // Act
    const broken = await brokenRules(filePath, code);

    // Assert
    expect(broken).toEqual([]);
  });

  it.each([
    ['src/shared/ui/Probe.tsx', '../../features/analytics'],
    ['src/shared/ui/a/Probe.tsx', '../../../features/analytics'],
    ['src/infra/db/Probe.ts', '../../features/analytics'],
  ])('keeps features out of %s: %s', async (filePath, specifier) => {
    // Arrange
    const code = probe(specifier);

    // Act
    const broken = await brokenRules(filePath, code);

    // Assert
    expect(broken).toEqual(['no-restricted-imports']);
  });

  it('keeps index.ts the only entry point of every feature', async () => {
    // Arrange: another entry file could make a public-looking import load it instead of index.ts.
    const isVisible = (entry: Dirent) => !entry.name.startsWith('.');
    const features = (await readdir(featuresRoot, { withFileTypes: true })).filter(isVisible);

    // Act
    const siblingFiles = features.filter((entry) => !entry.isDirectory()).map((entry) => entry.name);
    const entryPoints = await Promise.all(
      features.filter((entry) => entry.isDirectory()).map(async ({ name }) => {
        const files = await readdir(path.join(featuresRoot, name));
        return [name, files.filter((file) => ENTRY_POINT.test(file))];
      }),
    );

    // Assert
    expect(siblingFiles).toEqual([]);
    expect(entryPoints).toEqual(entryPoints.map(([name]) => [name, ['index.ts']]));
  });
});
