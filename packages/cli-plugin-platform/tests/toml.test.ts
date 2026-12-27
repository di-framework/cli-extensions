import { describe, expect, it } from 'bun:test';
import { parseToml, TomlParseError } from '../src/toml';

describe('parseToml', () => {
  it('parses tables, dotted keys, strings, arrays, and comments', () => {
    const parsed = parseToml(`
# workspace
default-target = "local"

[discovery]
include = ["services/**", "nested/**"]
exclude = ["vendor/**"]

[targets.local]
platform = "deploy/platform"
stack = "dev"

[targets.development]
kubeconfig = "\${KUBECONFIG}"
namespace = "wasmcloud"
`);
    expect(parsed['default-target']).toBe('local');
    expect(parsed.discovery).toEqual({
      include: ['services/**', 'nested/**'],
      exclude: ['vendor/**'],
    });
    expect(parsed.targets).toEqual({
      local: { platform: 'deploy/platform', stack: 'dev' },
      development: { kubeconfig: `\${KUBECONFIG}`, namespace: 'wasmcloud' },
    });
  });

  it('parses booleans used by registry transport configuration', () => {
    expect(parseToml('[target.registry]\ninsecure = true\nsecure = false\n')).toEqual({
      target: { registry: { insecure: true, secure: false } },
    });
  });

  it('rejects malformed documents with a line number', () => {
    expect(() => parseToml('default-target = local')).toThrow(TomlParseError);
    try {
      parseToml('ok = "yes"\nbroken');
    } catch (error) {
      expect(error).toMatchObject({ name: 'TomlParseError', line: 2 });
    }
  });

  it('keeps "=" and "." inside quoted keys', () => {
    expect(parseToml('"a=b" = "one"\n\'c=d\' = "two"\nsite."example.com" = "three"\n')).toEqual({
      'a=b': 'one',
      "'c=d'": 'two',
      site: { 'example.com': 'three' },
    });
  });

  it('decodes string escapes and escaped quotes inside arrays', () => {
    expect(parseToml('text = "line\\nbreak\\ttab \\"quoted\\" back\\\\slash"')).toEqual({
      text: 'line\nbreak\ttab "quoted" back\\slash',
    });
    expect(parseToml('values = ["say \\"hi\\"", \'single\']\nempty = []')).toEqual({
      values: ['say "hi"', 'single'],
      empty: [],
    });
  });

  it('reports each malformed construct with its message and line', () => {
    const cases: readonly (readonly [source: string, message: string, line: number])[] = [
      ['[targets', 'Unclosed table header: [targets', 1],
      ['ok = "yes"\n[[targets]]', 'Array tables are not supported: [[targets]]', 2],
      ['[]', 'Array tables are not supported: []', 1],
      ['= "value"', 'Missing key before "="', 1],
      ['a..b = "value"', 'Invalid dotted key: a..b', 1],
      ['[a.]', 'Invalid dotted key: a.', 1],
      ['["open]', 'Invalid dotted key: "open', 1],
      ['a = "x"\n[a]', 'Cannot redefine "a" as a table', 2],
      ['a = "x"\na.b = "y"', 'Cannot redefine "a" as a table', 2],
      ['[t]\na.b = "x"\n\na.b = "y"', 'Duplicate key "a.b"', 4],
      ['a = "x"\na = "y"', 'Duplicate key "a"', 2],
      ['a = "', 'Invalid string: "', 1],
      ['a = "bad \\q escape"', 'Unknown escape \\q', 1],
      ['a = "done" trailing', 'Unexpected trailing characters: "done" trailing', 1],
      ['a = "open', 'Unterminated string: "open', 1],
      ['a = ["x"', 'Unclosed array: ["x"', 1],
      ['a = [1, 2]', 'Arrays may only contain quoted strings', 1],
      ['a = ["open]', 'Unterminated string in array: ["open]', 1],
      ['a = ["x" "y"]', 'Expected "," between array values: ["x" "y"]', 1],
      [
        'a = 7',
        'Unsupported value "7"; expected a quoted string, boolean, or an array of strings',
        1,
      ],
    ];
    for (const [source, message, line] of cases) {
      let thrown: unknown;
      try {
        parseToml(source);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(TomlParseError);
      expect(thrown).toMatchObject({ message, line });
    }
  });
});
