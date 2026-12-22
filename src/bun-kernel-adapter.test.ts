import * as os from 'node:os'
import { assert, describe, test } from 'orca/testing'
import type { NotebookOutput } from '../shared/nbformat.ts'
import { BunKernelAdapter } from './bun-kernel-adapter.ts'
import { findBunExecutable } from './runtime-discovery.ts'

type RunCapture = {
  outputs: NotebookOutput[]
  cleared: boolean
  status: 'ok' | 'error' | 'interrupted' | 'timeout'
  executionCount: number
}

async function runCellAndWait(
  session: Awaited<ReturnType<BunKernelAdapter['start']>>,
  captures: Map<string, { outputs: NotebookOutput[]; cleared: boolean; resolve?: (r: RunCapture) => void }>,
  runId: string,
  code: string,
  timeoutMs = 15_000
): Promise<RunCapture> {
  return new Promise<RunCapture>((resolve) => {
    captures.set(runId, { outputs: [], cleared: false, resolve })
    session.execute(runId, code, timeoutMs)
  })
}

describe('BunKernelAdapter integration', () => {
  test('executes persistent JS/TS cells, streams stdout, rich display, errors, and interrupts', async () => {
    const bunPath = findBunExecutable()
    assert.ok(bunPath, 'Expected bun binary to be available for integration test')

    const captures = new Map<
      string,
      { outputs: NotebookOutput[]; cleared: boolean; resolve?: (r: RunCapture) => void }
    >()

    const adapter = new BunKernelAdapter()
    const session = await adapter.start({
      executablePath: bunPath,
      cwd: os.tmpdir(),
      callbacks: {
        onStateChange() {},
        onOutput(runId, output) {
          captures.get(runId)?.outputs.push(output)
        },
        onClearOutput(runId) {
          const entry = captures.get(runId)
          if (entry) {
            entry.outputs = []
            entry.cleared = true
          }
        },
        onDone(result) {
          const entry = captures.get(result.runId)
          if (entry?.resolve) {
            entry.resolve({
              outputs: entry.outputs,
              cleared: entry.cleared,
              status: result.status,
              executionCount: result.executionCount
            })
            captures.delete(result.runId)
          }
        }
      }
    })

    try {
      // Cell 1: TypeScript types + function referencing top-level let variable
      const r1 = await runCellAndWait(
        session,
        captures,
        'r1',
        `
        let x: number = 3;
        function addToX(n: number): number { return x + n; }
        console.log("init", x);
        `
      )
      assert.equal(r1.status, 'ok')
      assert.equal(r1.executionCount, 1)
      const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '')
      assert.ok(
        r1.outputs.some(
          (o) => o.output_type === 'stream' && stripAnsi(o.text.join('')).includes('init 3')
        )
      )

      // Cell 2: Mutate x and call addToX -> verifies live global binding (not stale closure!)
      const r2 = await runCellAndWait(session, captures, 'r2', 'x = 10; addToX(5)')
      assert.equal(r2.status, 'ok')
      assert.equal(r2.executionCount, 2)
      const res2 = r2.outputs.find((o) => o.output_type === 'execute_result')
      assert.ok(res2 && res2.output_type === 'execute_result')
      assert.ok(String(res2.data['text/plain']).includes('15'))

      // Cell 3: Re-declaring `let x = 42` succeeds without duplicate identifier error
      const r3 = await runCellAndWait(
        session,
        captures,
        'r3',
        'let x = 42; const { a, b } = await Promise.resolve({ a: 2, b: 3 }); x + a + b'
      )
      assert.equal(r3.status, 'ok')
      const res3 = r3.outputs.find((o) => o.output_type === 'execute_result')
      assert.ok(res3 && res3.output_type === 'execute_result')
      assert.ok(String(res3.data['text/plain']).includes('47'))

      // Cell 4: Rich display helpers & Jupyter.display symbol
      const r4 = await runCellAndWait(
        session,
        captures,
        'r4',
        `
        display.table([{ lang: "Bun", fast: true }]);
        display.html("<b>ok</b>");
        ({ [Symbol.for("Jupyter.display")]() { return { "text/markdown": "**custom**" }; } })
        `
      )
      assert.equal(r4.status, 'ok')
      assert.ok(
        r4.outputs.some(
          (o) =>
            o.output_type === 'display_data' &&
            typeof o.data['text/html'] === 'string' &&
            o.data['text/html'].includes('<table>')
        )
      )
      assert.ok(
        r4.outputs.some(
          (o) => o.output_type === 'execute_result' && o.data['text/markdown'] === '**custom**'
        )
      )

      // Cell 5: Runtime error is reported cleanly and kernel survives for next cell
      const r5 = await runCellAndWait(session, captures, 'r5', 'throw new TypeError("boom")')
      assert.equal(r5.status, 'error')
      const errOut = r5.outputs.find((o) => o.output_type === 'error')
      assert.ok(errOut && errOut.output_type === 'error')
      assert.equal(errOut.ename, 'TypeError')
      assert.equal(errOut.evalue, 'boom')

      // Cell 6: Standalone object literal after error still works
      const r6 = await runCellAndWait(session, captures, 'r6', '{ alive: true, value: x }')
      assert.equal(r6.status, 'ok')
      const res6 = r6.outputs.find((o) => o.output_type === 'execute_result')
      assert.ok(res6 && res6.output_type === 'execute_result')
      assert.ok(String(res6.data['text/plain']).includes('42'))

      // Cell 7: Soft interrupt on pending async promise keeps session alive
      const pendingPromise = runCellAndWait(
        session,
        captures,
        'r7',
        'await new Promise(() => {})',
        30_000
      )
      await new Promise((r) => setTimeout(r, 150))
      await session.interrupt()
      const r7 = await pendingPromise
      assert.equal(r7.status, 'interrupted')

      // Verify state still survives soft SIGINT!
      const r8 = await runCellAndWait(session, captures, 'r8', 'x')
      assert.equal(r8.status, 'ok')
      const res8 = r8.outputs.find((o) => o.output_type === 'execute_result')
      assert.ok(res8 && res8.output_type === 'execute_result')
      assert.ok(String(res8.data['text/plain']).includes('42'))
    } finally {
      await session.shutdown()
    }
  })
})
