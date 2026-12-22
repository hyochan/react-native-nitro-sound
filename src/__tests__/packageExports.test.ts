import { execFileSync } from 'child_process';
import path from 'path';

const root = path.resolve(__dirname, '../..');

// Resolves the package by its own name, so Node applies the real `exports` map.
// `import.meta.resolve` does not need the built files to exist.
const resolveEntry = (...conditions: string[]) =>
  execFileSync(
    process.execPath,
    [
      ...conditions.map((condition) => `--conditions=${condition}`),
      '--input-type=module',
      '--eval',
      "console.log(import.meta.resolve('react-native-nitro-sound'))",
    ],
    { cwd: root, encoding: 'utf8' }
  )
    .trim()
    .split('/')
    .slice(-3)
    .join('/');

describe('package exports', () => {
  it('gives web bundlers the web entry', () => {
    expect(resolveEntry('browser')).toBe('lib/module/index.web.js');
  });

  it('gives Metro web the web entry when it also sets react-native', () => {
    expect(resolveEntry('react-native', 'browser')).toBe(
      'lib/module/index.web.js'
    );
  });

  it('gives native and default consumers the compiled native entry', () => {
    expect(resolveEntry('react-native')).toBe('lib/module/index.js');
    expect(resolveEntry()).toBe('lib/module/index.js');
  });
});
