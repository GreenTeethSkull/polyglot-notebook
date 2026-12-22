import { assert, describe, test } from 'orca/testing'
import {
  extractBindingNames,
  maybeWrapStandaloneObjectLiteral,
  splitTopLevelStatements,
  transformCellCode
} from '../runners/bun-transform.ts'

describe('bun-transform', () => {
  test('splits statements respecting strings, templates, regexes, and blocks', () => {
    const code = `
      const s = "a;b";
      const t = \`x \${foo({ a: 1; })} y\`;
      const r = /a;b/gi;
      if (true) { console.log(1); } else { console.log(2); }
      x + 1;
    `
    const stmts = splitTopLevelStatements(code)
    assert.equal(stmts.length, 5)
    assert.ok(stmts[4].startsWith('x + 1'))
  })

  test('extracts nested object, array, alias, default, and rest binding names', () => {
    assert.deepEqual(
      extractBindingNames('{ a, b: renamed = 10, c: [first, , third = 3, ...tail], ...rest }'),
      ['a', 'renamed', 'first', 'third', 'tail', 'rest']
    )
  })

  test('hoists simple variable, function, and class declarations onto globalThis', () => {
    const res = transformCellCode(`
      let x = 3;
      const y = 4, z = x + y;
      function add(n) { return n + x; }
      class Box { constructor(v) { this.v = v; } }
      add(z);
    `)
    assert.deepEqual(res.bindings, ['x', 'y', 'z', 'add', 'Box'])
    assert.ok(res.body.includes('globalThis["x"] = (3);'))
    assert.ok(res.body.includes('globalThis["add"] = function add(n)'))
    assert.ok(res.body.includes('globalThis["Box"] = class Box'))
    assert.ok(res.body.includes('return (add(z));'))
  })

  test('transforms destructuring with outer RHS evaluation to avoid TDZ on re-run', () => {
    const res = transformCellCode('const { a, b: c } = await getObj(); a + c;')
    assert.deepEqual(res.bindings, ['a', 'c'])
    assert.ok(res.body.includes('await getObj()'))
    assert.ok(res.body.includes('globalThis["a"] = a;'))
    assert.ok(res.body.includes('globalThis["c"] = c;'))
    assert.ok(res.body.includes('return (a + c);'))
  })

  test('transforms default, named, namespace, and side-effect imports to dynamic __import__', () => {
    const res = transformCellCode(`
      import path from "node:path";
      import { join, resolve as resPath } from "node:path";
      import * as os from "node:os";
      import "./setup.ts";
    `)
    assert.deepEqual(res.bindings, ['path', 'join', 'resPath', 'os'])
    assert.ok(res.body.includes('await __import__("node:path")'))
    assert.ok(res.body.includes('globalThis["resPath"]'))
    assert.ok(res.body.includes('globalThis["os"]'))
    assert.ok(res.body.includes('await __import__("./setup.ts");'))
  })

  test('does not wrap control statements in return', () => {
    const res = transformCellCode('for (let i = 0; i < 3; i++) { console.log(i); }')
    assert.ok(!res.body.includes('return ('))
  })

  test('wraps standalone object literals for REPL ergonomics', () => {
    assert.equal(maybeWrapStandaloneObjectLiteral('{ a: 1, b: 2 }'), '({ a: 1, b: 2 })')
    assert.equal(
      maybeWrapStandaloneObjectLiteral('// header\n{ a: 1, b: 2 }'),
      '// header\n({ a: 1, b: 2 })'
    )
    assert.equal(maybeWrapStandaloneObjectLiteral('{ let x = 1; }'), '{ let x = 1; }')
  })
})
