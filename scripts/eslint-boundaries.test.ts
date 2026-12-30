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
    const siblingDomain = `boundary-probe-${randomUUID()}`;
    const indexDomain = `boundary-probe-${randomUUID()}`;
    const packageDomain = `boundary-probe-${randomUUID()}`;
    const extensionlessIndexDomain = `boundary-probe-${randomUUID()}`;
    const siblingDirectory = path.join(featuresRoot, siblingDomain);
    const indexDirectory = path.join(featuresRoot, indexDomain);
    const packageDirectory = path.join(featuresRoot, packageDomain);
    const extensionlessIndexDirectory = path.join(featuresRoot, extensionlessIndexDomain);
    const siblingFile = `${siblingDirectory}.ts`;
    const extensionlessIndexFile = path.join(extensionlessIndexDirectory, 'index');

    try {
      await Promise.all([
        mkdir(siblingDirectory),
        mkdir(indexDirectory),
        mkdir(packageDirectory),
        mkdir(extensionlessIndexDirectory),
      ]);
      await Promise.all([
        writeFile(path.join(siblingDirectory, 'index.ts'), 'export {};\n'),
        writeFile(siblingFile, 'export {};\n'),
        writeFile(path.join(indexDirectory, 'index.ts'), 'export {};\n'),
        writeFile(path.join(indexDirectory, 'index.js'), 'export {};\n'),
        writeFile(path.join(packageDirectory, 'index.ts'), 'export {};\n'),
        writeFile(path.join(packageDirectory, 'package.json'), '{"main":"./private.js"}\n'),
        writeFile(path.join(packageDirectory, 'private.js'), 'export {};\n'),
        writeFile(path.join(extensionlessIndexDirectory, 'index.ts'), 'export {};\n'),
        writeFile(extensionlessIndexFile, 'export {};\n'),
      ]);

      // Act
      const siblingImport = await brokenRules('src/app/Probe.tsx', `import '../features/${siblingDomain}';\n`);
      const shadowedIndex = await brokenRules('src/app/Probe.tsx', `import '../features/${indexDomain}';\n`);
      const explicitJavaScript = await brokenRules(
        'src/app/Probe.tsx',
        `import '../features/${indexDomain}/index.js';\n`,
      );
      const packageEntry = await brokenRules('src/app/Probe.tsx', `import '../features/${packageDomain}';\n`);
      const shadowedExtensionlessIndex = await brokenRules(
        'src/app/Probe.tsx',
        `import '../features/${extensionlessIndexDomain}/index';\n`,
      );

      // Assert
      expect(siblingImport).toEqual(['boundaries/feature-public-api']);
      expect(shadowedIndex).toEqual(['boundaries/feature-public-api']);
      expect(explicitJavaScript).toEqual(['boundaries/feature-public-api']);
      expect(packageEntry).toEqual(['boundaries/feature-public-api']);
      expect(shadowedExtensionlessIndex).toEqual(['boundaries/feature-public-api']);
    } finally {
      await Promise.all([
        rm(siblingDirectory, { recursive: true, force: true }),
        rm(siblingFile, { force: true }),
        rm(indexDirectory, { recursive: true, force: true }),
        rm(packageDirectory, { recursive: true, force: true }),
        rm(extensionlessIndexDirectory, { recursive: true, force: true }),
      ]);
    }
  });
});
