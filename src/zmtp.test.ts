import { assert, describe, test } from 'orca/testing'
import { decodeJupyterMessage, encodeJupyterMessage } from './jupyter-wire.ts'
import {
  discoverAllRuntimes,
  isDenoKernelSpec,
  selectRecommendedRuntime
} from './runtime-discovery.ts'
import {
  buildGreeting,
  buildReadyCommand,
  buildSubscribeFrame,
  encodeZmtpFrame,
  tryDecodeZmtpFrame
} from './zmtp.ts'

describe('zmtp & jupyter wire protocol', () => {
  test('builds valid 64-byte ZMTP 3.0 NULL greeting and decodes short + long frames', () => {
    const greeting = buildGreeting()
    assert.equal(greeting.length, 64)
    assert.equal(greeting[0], 0xff)
    assert.equal(greeting[9], 0x7f)
    assert.equal(greeting[10], 3)
    assert.equal(greeting[11], 0)
    assert.equal(Buffer.from(greeting.subarray(12, 16)).toString('utf8'), 'NULL')

    const shortPayload = Buffer.from('hello zmtp', 'utf8')
    const shortEncoded = encodeZmtpFrame(shortPayload, { more: true, command: false })
    const shortDecoded = tryDecodeZmtpFrame(shortEncoded)
    assert.ok(shortDecoded)
    assert.equal(shortDecoded.isMore, true)
    assert.equal(shortDecoded.isCommand, false)
    assert.equal(Buffer.from(shortDecoded.payload).toString('utf8'), 'hello zmtp')

    const longPayload = Buffer.alloc(1024, 0x41)
    const longEncoded = encodeZmtpFrame(longPayload, { more: false, command: false })
    const longDecoded = tryDecodeZmtpFrame(longEncoded)
    assert.ok(longDecoded)
    assert.equal(longDecoded.isMore, false)
    assert.equal(longDecoded.payload.length, 1024)

    const readyDecoded = tryDecodeZmtpFrame(buildReadyCommand('DEALER'))
    assert.ok(readyDecoded && readyDecoded.isCommand)

    const subDecoded = tryDecodeZmtpFrame(buildSubscribeFrame(''))
    assert.ok(subDecoded && !subDecoded.isCommand)
    assert.equal(subDecoded.payload[0], 0x01)
  })

  test('signs, verifies, and rejects tampered Jupyter wire messages', () => {
    const key = 'test-hmac-secret-key'
    const { msgId, frames } = encodeJupyterMessage({
      key,
      sessionId: 'sess-123',
      msgType: 'execute_request',
      content: { code: '1 + 1', silent: false }
    })

    const decoded = decodeJupyterMessage(frames, key)
    assert.ok(decoded)
    assert.equal(decoded.header.msg_id, msgId)
    assert.equal(decoded.header.msg_type, 'execute_request')
    assert.equal(decoded.content.code, '1 + 1')

    // Tamper with content frame -> HMAC verification must throw
    const tampered = [...frames]
    tampered[5] = Buffer.from(JSON.stringify({ code: '999' }), 'utf8')
    assert.throws(() => decodeJupyterMessage(tampered, key), /HMAC-SHA256/)
  })

  test('excludes Deno and restricts JS/TS runtimes to Bun and Node.js kernels', async () => {
    assert.equal(isDenoKernelSpec('deno', { display_name: 'Deno', argv: ['/opt/homebrew/bin/deno'] }), true)
    assert.equal(isDenoKernelSpec('rust', { display_name: 'Rust', argv: ['evcxr_jupyter'] }), false)

    const { runtimes } = await discoverAllRuntimes()
    assert.ok(
      runtimes.every(
        (r) =>
          !r.id.toLowerCase().includes('deno') && !r.displayName.toLowerCase().includes('deno')
      ),
      'Deno kernel must never appear in discovered runtimes'
    )

    // Verify recommendation logic
    const rustChoice = selectRecommendedRuntime(runtimes, 'rust', 'rust')
    if (runtimes.some((r) => r.kernelName === 'rust' && r.available)) {
      assert.equal(rustChoice, 'jupyter:rust')
    }

    const rChoice = selectRecommendedRuntime(runtimes, 'ir', 'r')
    if (runtimes.some((r) => r.kernelName === 'ir' && r.available)) {
      assert.equal(rChoice, 'jupyter:ir')
    }

    // Even if a notebook originally had Deno metadata, recommend Bun!
    const denoFallback = selectRecommendedRuntime(runtimes, 'deno', 'typescript')
    assert.equal(denoFallback, 'bun')
  })
})
