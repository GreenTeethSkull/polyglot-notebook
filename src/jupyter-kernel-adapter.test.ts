import * as os from 'node:os'
import { assert, describe, test } from 'orca/testing'
import type { NotebookOutput } from '../shared/nbformat.ts'
import { JupyterKernelAdapter } from './jupyter-kernel-adapter.ts'
import type { KernelSession } from './kernel-adapter.ts'
import { discoverAllRuntimes } from './runtime-discovery.ts'

type RunCapture = {
  outputs: NotebookOutput[]
  status: 'ok' | 'error' | 'interrupted' | 'timeout'
  executionCount: number
}

function executeAndCollect(
  session: KernelSession,
  captures: Map<string, { outputs: NotebookOutput[]; resolve?: (r: RunCapture) => void }>,
  runId: string,
  code: string,
  timeoutMs = 30_000
): Promise<RunCapture> {
  return new Promise<RunCapture>((resolve) => {
    captures.set(runId, { outputs: [], resolve })
    session.execute(runId, code, timeoutMs)
  })
}

function flattenText(outputs: readonly NotebookOutput[]): string {
  return outputs
    .map((o) => {
      if (o.output_type === 'stream') return o.text.join('')
      if (o.output_type === 'execute_result' || o.output_type === 'display_data') {
        const plain = o.data['text/plain']
        return Array.isArray(plain) ? plain.join('') : String(plain ?? '')
      }
      if (o.output_type === 'error') return `${o.ename}: ${o.evalue}`
      return ''
    })
    .join('\n')
}

describe('JupyterKernelAdapter pure-TS ZMTP integration', () => {
  test('executes persistent Rust cells via evcxr_jupyter over pure-TS ZMTP 3.0', async () => {
    const { jupyterSpecs } = await discoverAllRuntimes()
    const rustSpec = jupyterSpecs.get('jupyter:rust')
    if (!rustSpec) {
      return
    }

    const captures = new Map<
      string,
      { outputs: NotebookOutput[]; resolve?: (r: RunCapture) => void }
    >()
    const adapter = new JupyterKernelAdapter()
    const session = await adapter.start({
      executablePath: rustSpec.executablePath,
      cwd: os.tmpdir(),
      jupyterSpec: rustSpec,
      callbacks: {
        onStateChange() {},
        onOutput(runId, output) {
          captures.get(runId)?.outputs.push(output)
        },
        onClearOutput(runId) {
          const entry = captures.get(runId)
          if (entry) entry.outputs = []
        },
        onDone(res) {
          const entry = captures.get(res.runId)
          if (entry?.resolve) {
            entry.resolve({
              outputs: entry.outputs,
              status: res.status,
              executionCount: res.executionCount
            })
            captures.delete(res.runId)
          }
        }
      }
    })

    try {
      const r1 = await executeAndCollect(
        session,
        captures,
        'rust-1',
        'let x: i32 = 3;\nprintln!("x:{x}");',
        45_000
      )
      assert.equal(r1.status, 'ok')
      assert.ok(flattenText(r1.outputs).includes('x:3'), `Unexpected Rust output: ${flattenText(r1.outputs)}`)

      // Verify state persistence across Rust cells
      const r2 = await executeAndCollect(
        session,
        captures,
        'rust-2',
        'let total = x + 39;\nprintln!("total:{total}");',
        45_000
      )
      assert.equal(r2.status, 'ok')
      assert.ok(
        flattenText(r2.outputs).includes('total:42'),
        `Unexpected Rust cell 2 output: ${flattenText(r2.outputs)}`
      )
    } finally {
      await session.shutdown()
    }
  })

  test('executes persistent R cells via IRkernel over pure-TS ZMTP 3.0', async () => {
    const { jupyterSpecs } = await discoverAllRuntimes()
    const rSpec = jupyterSpecs.get('jupyter:ir')
    if (!rSpec) {
      return
    }

    const captures = new Map<
      string,
      { outputs: NotebookOutput[]; resolve?: (r: RunCapture) => void }
    >()
    const adapter = new JupyterKernelAdapter()
    let session: KernelSession
    try {
      session = await adapter.start({
        executablePath: rSpec.executablePath,
        cwd: os.tmpdir(),
        jupyterSpec: rSpec,
        callbacks: {
          onStateChange() {},
          onOutput(runId, output) {
            captures.get(runId)?.outputs.push(output)
          },
          onClearOutput() {},
          onDone(res) {
            const entry = captures.get(res.runId)
            if (entry?.resolve) {
              entry.resolve({
                outputs: entry.outputs,
                status: res.status,
                executionCount: res.executionCount
              })
              captures.delete(res.runId)
            }
          }
        }
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      // Skip cleanly when R was upgraded without reinstalling the IRkernel package yet.
      if (msg.includes('IRkernel')) {
        return
      }
      throw error
    }

    try {
      const r1 = await executeAndCollect(session, captures, 'r-1', 'val <- 21\nprint("Hola R")')
      assert.equal(r1.status, 'ok')
      assert.ok(flattenText(r1.outputs).includes('Hola R'))

      const r2 = await executeAndCollect(session, captures, 'r-2', 'print(val * 2)')
      assert.equal(r2.status, 'ok')
      assert.ok(flattenText(r2.outputs).includes('42'))
    } finally {
      await session.shutdown()
    }
  })

  test('executes persistent Node.js JS/TS cells via jslab/tslab over pure-TS ZMTP 3.0', async () => {
    const { jupyterSpecs } = await discoverAllRuntimes()
    const nodeSpec = jupyterSpecs.get('jupyter:tslab') ?? jupyterSpecs.get('jupyter:jslab')
    if (!nodeSpec) {
      return
    }

    const captures = new Map<
      string,
      { outputs: NotebookOutput[]; resolve?: (r: RunCapture) => void }
    >()
    const adapter = new JupyterKernelAdapter()
    const session = await adapter.start({
      executablePath: nodeSpec.executablePath,
      cwd: os.tmpdir(),
      jupyterSpec: nodeSpec,
      callbacks: {
        onStateChange() {},
        onOutput(runId, output) {
          captures.get(runId)?.outputs.push(output)
        },
        onClearOutput() {},
        onDone(res) {
          const entry = captures.get(res.runId)
          if (entry?.resolve) {
            entry.resolve({
              outputs: entry.outputs,
              status: res.status,
              executionCount: res.executionCount
            })
            captures.delete(res.runId)
          }
        }
      }
    })

    try {
      const r1 = await executeAndCollect(session, captures, 'node-1', 'let n = 7; console.log("node:", n);')
      assert.equal(r1.status, 'ok')
      assert.ok(flattenText(r1.outputs).includes('node:'))

      const r2 = await executeAndCollect(session, captures, 'node-2', 'n * 6')
      assert.equal(r2.status, 'ok')
      assert.ok(flattenText(r2.outputs).includes('42'))
    } finally {
      await session.shutdown()
    }
  })
})
