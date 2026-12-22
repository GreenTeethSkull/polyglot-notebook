import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import type { SessionStreamEvent } from '../shared/protocol.ts'
import * as main from './worker.ts'

async function waitForDone(
  worker: Awaited<ReturnType<typeof mountWorker>>,
  runId: string,
  timeoutMs = 10_000
): Promise<Extract<SessionStreamEvent, { kind: 'done' }>> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    for (const post of worker.posts) {
      if (post.event === 'notebook.event') {
        const ev = post.payload as SessionStreamEvent
        if (ev.kind === 'done' && ev.runId === runId) {
          return ev
        }
      }
    }
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out waiting for done event for runId=${runId}`)
}

function makeTestHost(cwd: string) {
  return mockHost({
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-1',
        branch: 'main',
        displayName: 'Test Workspace',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-1',
            kind: 'folder',
            name: 'Test Workspace',
            path: cwd,
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      }
    },
    settings: {
      bunPath: '',
      executionTimeoutMs: 15000,
      defaultCwdMode: 'workspace'
    }
  })
}

describe('polyglot-notebook worker', () => {
  test('bootstraps runtimes, executes Bun cell with streaming posts, and leaves zero host refusals', async () => {
    const tmpDir = os.tmpdir()
    const host = makeTestHost(tmpDir)
    const worker = await mountWorker(main, { host })

    try {
      const boot = await worker.request('notebook.bootstrap', {
        sessionId: 'sess-1',
        preferredLanguage: 'typescript',
        preferredKernelName: 'bun'
      })
      assert.equal(boot.defaultCwd, tmpDir)
      assert.equal(boot.recommendedRuntimeId, 'bun')
      const bunRt = boot.runtimes.find((r) => r.id === 'bun')
      assert.ok(bunRt && bunRt.available, 'Bun runtime should be discovered as available')
      assert.ok(
        boot.runtimes.every((r) => !r.id.toLowerCase().includes('deno')),
        'Deno should be excluded from runtimes'
      )

      const ack = await worker.request(
        'notebook.execute',
        {
          sessionId: 'sess-1',
          cellId: 'cell-a',
          code: 'const msg: string = "hola bun"; console.log(msg); 21 * 2',
          runtimeId: 'bun',
          cwd: tmpDir
        },
        { panel: 'polyglot-notebook' }
      )
      assert.ok(ack.runId.length > 0)
      assert.ok(ack.session.stateSeq >= 1)

      const doneEv = await waitForDone(worker, ack.runId)
      assert.equal(doneEv.status, 'ok')

      // Verify authoritative run ledger via notebook.getRunState (reconciliation fallback)
      const polled = await worker.request('notebook.getRunState', {
        sessionId: 'sess-1',
        runId: ack.runId
      })
      assert.ok(polled.run && polled.run.done)
      assert.equal(polled.run.status, 'ok')
      assert.ok(polled.run.outputs.length >= 2)
      assert.ok(polled.session && polled.session.state === 'idle')
      assert.ok(
        polled.session.stateSeq > ack.session.stateSeq,
        'idle stateSeq must be strictly greater than busy ACK stateSeq'
      )

      // Interrupt on already-idle kernel returns empty activeRunIds for clean UI reconciliation
      const intRes = await worker.request('notebook.interrupt', { sessionId: 'sess-1' })
      assert.equal(intRes.ok, true)
      assert.deepEqual(intRes.activeRunIds, [])

      const status = (await worker.command('polyglot-notebook.status')) as {
        activeSessions: number
      }
      assert.equal(status.activeSessions, 1)

      await worker.request('notebook.disposeSession', { sessionId: 'sess-1' })
      assert.ok(host.callsOf('statusBar.update').length >= 1)
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  })

  test('serializes concurrent cold-start execute requests and runs multi-cell Bun notebook cleanly', async () => {
    const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    const host = makeTestHost(pluginRoot)
    const worker = await mountWorker(main, { host })

    try {
      // Regression test: fire two execute requests simultaneously on a cold session.
      // Both must share the same Bun process so `sharedVal` persists across them.
      const [ack1, ack2] = await Promise.all([
        worker.request('notebook.execute', {
          sessionId: 'sess-race',
          cellId: 'race-1',
          code: 'const sharedVal = 40;',
          runtimeId: 'bun',
          cwd: pluginRoot
        }),
        worker.request('notebook.execute', {
          sessionId: 'sess-race',
          cellId: 'race-2',
          code: 'sharedVal + 2',
          runtimeId: 'bun',
          cwd: pluginRoot
        })
      ])

      const [d1, d2] = await Promise.all([
        waitForDone(worker, ack1.runId),
        waitForDone(worker, ack2.runId)
      ])
      assert.equal(d1.status, 'ok')
      assert.equal(d2.status, 'ok')

      const state2 = await worker.request('notebook.getRunState', {
        sessionId: 'sess-race',
        runId: ack2.runId
      })
      assert.ok(
        state2.run?.outputs.some(
          (o) => o.output_type === 'execute_result' && String(o.data['text/plain']).includes('42')
        ),
        'Concurrent cold-start cells must share one persistent Bun session'
      )

      // Regression test: run a 7-cell Bun showcase sequentially (matching Run All)
      const showcaseCells = [
        {
          id: 'bun-env',
          source:
            'import * as os from "node:os";\ninterface Env { bun: string; cpus: number }\nconst env: Env = { bun: Bun.version, cpus: os.cpus().length };\nconsole.log("Bun", env.bun);\nenv'
        },
        {
          id: 'bun-state-1',
          source:
            'let sloTarget = 99.9;\nclass Metric { constructor(public name: string, public ms: number) {} }\nconsole.log(sloTarget);'
        },
        {
          id: 'bun-state-2',
          source:
            'const rows = [new Metric("api", 42), new Metric("auth", 19)];\ndisplay.table(rows);'
        },
        {
          id: 'bun-async',
          source: 'await Bun.sleep(15);\nconsole.log("slept");'
        },
        {
          id: 'bun-json',
          source: 'display.json({ sloTarget, count: rows.length });'
        },
        {
          id: 'bun-svg-custom',
          source:
            'display.svg("<svg width=\\"20\\" height=\\"20\\"><circle cx=\\"10\\" cy=\\"10\\" r=\\"8\\"/></svg>");\n({ [Symbol.for("Jupyter.display")]() { return { "text/markdown": "**ok**" }; } })'
        },
        {
          id: 'bun-literal',
          source: '// Standalone object literal after leading comment\n{ ok: true, target: sloTarget }'
        }
      ]

      for (const cell of showcaseCells) {
        const ack = await worker.request('notebook.execute', {
          sessionId: 'sess-bun-all',
          cellId: cell.id,
          code: cell.source,
          runtimeId: 'bun',
          cwd: pluginRoot
        })
        const done = await waitForDone(worker, ack.runId)
        assert.equal(done.status, 'ok', `Cell ${cell.id} failed in Run All regression test`)
        const polled = await worker.request('notebook.getRunState', {
          sessionId: 'sess-bun-all',
          runId: ack.runId
        })
        assert.ok(polled.run?.done && polled.run.outputs.length > 0)
      }

      await worker.request('notebook.disposeSession', { sessionId: 'sess-race' })
      await worker.request('notebook.disposeSession', { sessionId: 'sess-bun-all' })
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  })
})
