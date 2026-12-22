// Jupyter Messaging Protocol v5.3 framing and HMAC-SHA256 signing/verification.
// Pure TypeScript over `node:crypto`; shared by Rust (evcxr_jupyter), R (IRkernel), Node (tslab/jslab), Python, etc.

import { createHmac, randomUUID } from 'node:crypto'

export const JUPYTER_DELIMITER = Buffer.from('<IDS|MSG>', 'utf8')

export type JupyterHeader = {
  msg_id: string
  username: string
  session: string
  date: string
  msg_type: string
  version: string
}

export type JupyterMessage = {
  identities: Uint8Array[]
  header: JupyterHeader
  parent_header: Partial<JupyterHeader>
  metadata: Record<string, unknown>
  content: Record<string, unknown>
  buffers: Uint8Array[]
}

/** Computes the Jupyter HMAC-SHA256 hex digest over [header, parent_header, metadata, content]. */
export function signJupyterParts(
  key: string,
  parts: readonly [Uint8Array, Uint8Array, Uint8Array, Uint8Array]
): string {
  if (!key) {
    return ''
  }
  const hmac = createHmac('sha256', key)
  for (const part of parts) {
    hmac.update(part)
  }
  return hmac.digest('hex')
}

/** Creates and encodes a Jupyter wire protocol message into ZMQ multipart frames. */
export function encodeJupyterMessage(options: {
  key: string
  sessionId: string
  msgType: string
  content: Record<string, unknown>
  metadata?: Record<string, unknown>
  parentHeader?: Record<string, unknown>
  msgId?: string
}): { msgId: string; frames: Uint8Array[] } {
  const msgId = options.msgId ?? randomUUID()
  const header: JupyterHeader = {
    msg_id: msgId,
    username: 'polyglot-notebook',
    session: options.sessionId,
    date: new Date().toISOString(),
    msg_type: options.msgType,
    version: '5.3'
  }

  const headerBuf = Buffer.from(JSON.stringify(header), 'utf8')
  const parentBuf = Buffer.from(JSON.stringify(options.parentHeader ?? {}), 'utf8')
  const metaBuf = Buffer.from(JSON.stringify(options.metadata ?? {}), 'utf8')
  const contentBuf = Buffer.from(JSON.stringify(options.content), 'utf8')

  const signature = signJupyterParts(options.key, [headerBuf, parentBuf, metaBuf, contentBuf])

  return {
    msgId,
    frames: [
      JUPYTER_DELIMITER,
      Buffer.from(signature, 'utf8'),
      headerBuf,
      parentBuf,
      metaBuf,
      contentBuf
    ]
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/** Decodes a multipart ZMQ message into a JupyterMessage, validating the HMAC signature if `key` is set. */
export function decodeJupyterMessage(
  frames: readonly Uint8Array[],
  key: string
): JupyterMessage | null {
  const delimIndex = frames.findIndex((f) => bytesEqual(f, JUPYTER_DELIMITER))
  if (delimIndex === -1 || frames.length < delimIndex + 6) {
    return null
  }

  const identities = frames.slice(0, delimIndex)
  const signature = Buffer.from(frames[delimIndex + 1]).toString('utf8')
  const headerBuf = frames[delimIndex + 2]
  const parentBuf = frames[delimIndex + 3]
  const metaBuf = frames[delimIndex + 4]
  const contentBuf = frames[delimIndex + 5]
  const buffers = frames.slice(delimIndex + 6)

  if (key) {
    const expected = signJupyterParts(key, [headerBuf, parentBuf, metaBuf, contentBuf])
    if (signature !== expected) {
      throw new Error('Jupyter message HMAC-SHA256 signature mismatch.')
    }
  }

  const parseJson = (buf: Uint8Array): Record<string, unknown> => {
    const text = Buffer.from(buf).toString('utf8').trim()
    if (!text) return {}
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  }

  return {
    identities,
    header: parseJson(headerBuf) as JupyterHeader,
    parent_header: parseJson(parentBuf) as Partial<JupyterHeader>,
    metadata: parseJson(metaBuf),
    content: parseJson(contentBuf),
    buffers
  }
}
