import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) });

const BOUNDARY_RULES = ['boundaries/feature-public-api', 'no-restricted-imports'];
const featuresRoot = fileURLToPath(new URL('../src/features/', import.meta.url));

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

  it('rejects feature files that shadow the TypeScript barrel', async () => {
    // Arrange
    const domain = `boundary-probe-${randomUUID()}`;
    const featureDirectory = path.join(featuresRoot, domain);
    const siblingFile = `${featureDirectory}.ts`;

    try {
      await mkdir(featureDirectory);
      await Promise.all([
        writeFile(path.join(featureDirectory, 'index.ts'), 'export {};\n'),
        writeFile(path.join(featureDirectory, 'index.js'), 'export {};\n'),
        writeFile(siblingFile, 'export {};\n'),
      ]);

      // Act
      const extensionless = await brokenRules('src/app/Probe.tsx', `import '../features/${domain}';\n`);
      const explicitJavaScript = await brokenRules(
        'src/app/Probe.tsx',
        `import '../features/${domain}/index.js';\n`,
      );

      // Assert
      expect(extensionless).toEqual(['boundaries/feature-public-api']);
      expect(explicitJavaScript).toEqual(['boundaries/feature-public-api']);
    } finally {
      await Promise.all([
        rm(featureDirectory, { recursive: true, force: true }),
        rm(siblingFile, { force: true }),
      ]);
    }
  });
});
