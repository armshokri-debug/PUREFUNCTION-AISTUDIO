#!/usr/bin/env node
/* CI guard: TypeScript strict mode must stay on.
 *
 * `npm run lint` only proves the code compiles. If someone turns strict off,
 * the same lint still passes while null safety and implicit-any checks quietly
 * stop running. This guard reads the committed settings directly.
 *
 *   node scripts/check-strict.cjs            # check the repository tsconfig
 *   node scripts/check-strict.cjs --self-test # prove the guard itself fails
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const STRICT_FLAGS = [
  'strictNullChecks',
  'strictFunctionTypes',
  'strictBindCallApply',
  'strictPropertyInitialization',
  'noImplicitAny',
  'alwaysStrict',
  'noImplicitThis',
  'useUnknownInCatchVariables'
];

function problemsFrom(config) {
  const problems = [];
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return ['tsconfig is not a JSON object'];
  }
  const options = config.compilerOptions;
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    return ['compilerOptions is missing'];
  }
  if (options.strict !== true) {
    problems.push(`compilerOptions.strict is ${JSON.stringify(options.strict)}, expected true`);
  }
  for (const flag of STRICT_FLAGS) {
    if (options[flag] === false) problems.push(`compilerOptions.${flag} is explicitly false`);
  }
  return problems;
}

function readConfig(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    console.error(`FAIL cannot read ${file}: ${error instanceof Error ? error.message : 'unknown error'}`);
    process.exit(1);
  }
  return null;
}

function selfTest() {
  const cases = [
    ['strict enabled', { compilerOptions: { strict: true } }, true],
    ['strict missing', { compilerOptions: {} }, false],
    ['strict disabled', { compilerOptions: { strict: false } }, false],
    ['strict as a string', { compilerOptions: { strict: 'true' } }, false],
    ['strictNullChecks turned off', { compilerOptions: { strict: true, strictNullChecks: false } }, false],
    ['noImplicitAny turned off', { compilerOptions: { strict: true, noImplicitAny: false } }, false],
    ['flag set to a non-false value', { compilerOptions: { strict: true, strictNullChecks: true } }, true],
    ['compilerOptions removed', {}, false],
    ['tsconfig replaced by an array', [], false]
  ];
  let failures = 0;
  for (const [name, config, shouldPass] of cases) {
    const passed = problemsFrom(config).length === 0;
    if (passed === shouldPass) {
      console.log(`PASS self-test: ${name}`);
    } else {
      failures += 1;
      console.log(`FAIL self-test: ${name} (expected ${shouldPass ? 'pass' : 'fail'})`);
    }
  }
  return failures;
}

const selfTestOnly = process.argv.includes('--self-test');
const selfTestFailures = selfTest();
if (selfTestFailures > 0) {
  console.error(`Strict guard self-test failed: ${selfTestFailures} case(s).`);
  process.exit(1);
}
if (selfTestOnly) process.exit(0);

const file = path.resolve(process.argv[2] || 'tsconfig.json');
const problems = problemsFrom(readConfig(file));
if (problems.length > 0) {
  for (const problem of problems) console.error(`FAIL strict mode: ${problem}`);
  console.error('TypeScript strict mode must stay enabled: restoring it is part of this repository contract.');
  process.exit(1);
}
console.log(`PASS strict mode is enabled in ${path.relative(process.cwd(), file) || file}`);
