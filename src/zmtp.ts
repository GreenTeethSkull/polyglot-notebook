// Zero-dependency Pure-TypeScript ZMTP 3.0 TCP client (`DEALER` and `SUB` sockets).
// Speaks the standard ZeroMQ Message Transport Protocol (RFC 23 / 37) with NULL mechanism
// over `node:net`, eliminating native C++ `zeromq.node` addons and Python `pyzmq` dependencies.

import * as net from 'node:net'

export type ZmtpSocketType = 'DEALER' | 'SUB'

const FLAG_MORE = 0x01
const FLAG_LONG = 0x02
const FLAG_COMMAND = 0x04

const GREETING_LENGTH = 64

/** Builds a 64-byte ZMTP 3.0 NULL client greeting. */
export function buildGreeting(): Uint8Array {
  const buf = Buffer.alloc(GREETING_LENGTH, 0)
  // Signature: 0xFF + 8 zero bytes + 0x7F (actually byte 8 is 0x00, byte 9 is 0x7F; RFC 23 allows flags=0x00)
  buf[0] = 0xff
  buf[9] = 0x7f
  // Version: 3.0 (universally supported by libzmq 4.x, Rust zmq/zeromq, pbdZMQ, zeromq.js)
  buf[10] = 0x03
  buf[11] = 0x00
  // Mechanism: "NULL" padded to 20 bytes
  buf[12] = 0x4e // N
  buf[13] = 0x55 // U
  buf[14] = 0x4c // L
  buf[15] = 0x4c // L
  // As-server = 0 (client), remaining 31 bytes filler = 0
  return buf
}

/** Encodes a single ZMTP frame (short if <= 255 bytes, long 64-bit BE otherwise). */
export function encodeZmtpFrame(
  payload: Uint8Array,
  options: { more?: boolean; command?: boolean } = {}
): Uint8Array {
  const isLong = payload.length > 255
  let flags = 0
  if (options.more) flags |= FLAG_MORE
  if (isLong) flags |= FLAG_LONG
  if (options.command) flags |= FLAG_COMMAND

  if (!isLong) {
    const out = Buffer.alloc(2 + payload.length)
    out[0] = flags
    out[1] = payload.length
    out.set(payload, 2)
    return out
  }

  const out = Buffer.alloc(9 + payload.length)
  out[0] = flags
  out.writeBigUInt64BE(BigInt(payload.length), 1)
  out.set(payload, 9)
  return out
}

/** Encodes a ZMTP READY command with Socket-Type metadata property. */
export function buildReadyCommand(socketType: ZmtpSocketType, identity?: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = []
  // Command name: 1-byte len + "READY"
  const cmdName = Buffer.from('READY', 'utf8')
  parts.push(Buffer.from([cmdName.length]), cmdName)

  const addProp = (name: string, value: Uint8Array): void => {
    const nameBuf = Buffer.from(name, 'utf8')
    const valLen = Buffer.alloc(4)
    valLen.writeUInt32BE(value.length, 0)
    parts.push(Buffer.from([nameBuf.length]), nameBuf, valLen, value)
  }

  addProp('Socket-Type', Buffer.from(socketType, 'utf8'))
  if (socketType === 'DEALER') {
    addProp('Identity', identity ?? Buffer.alloc(0))
  }

  const payload = Buffer.concat(parts)
  return encodeZmtpFrame(payload, { command: true, more: false })
}

/** Encodes a ZMTP 3.0 subscription message (`0x01` + topic prefix) for SUB sockets. */
export function buildSubscribeFrame(topic = '', peerMinorVersion = 0): Uint8Array {
  const topicBytes = Buffer.from(topic, 'utf8')
  // ZMTP 3.1 peers also accept SUBSCRIBE command, while ZMTP 3.0 uses a 0x01 message frame.
  // Because our greeting negotiates 3.0 (min(3.0, peer)), the 0x01 message frame is standard across
  // libzmq 4.x, Rust zmq/zeromq, R pbdZMQ, and Node zeromq.js.
  if (peerMinorVersion >= 1) {
    // Even with 3.1 peers, we negotiated 3.0 in our greeting; keep the 0x01 message frame.
  }
  const body = Buffer.alloc(1 + topicBytes.length)
  body[0] = 0x01
  body.set(topicBytes, 1)
  return encodeZmtpFrame(body, { command: false, more: false })
}

type DecodedFrame = {
  flags: number
  isMore: boolean
  isCommand: boolean
  payload: Uint8Array
  bytesConsumed: number
}

/** Attempts to decode one ZMTP frame from `buffer`, or returns null if incomplete. */
export function tryDecodeZmtpFrame(buffer: Uint8Array): DecodedFrame | null {
  if (buffer.length < 2) {
    return null
  }
  const flags = buffer[0]
  const isLong = (flags & FLAG_LONG) !== 0
  let headerLen: number
  let payloadLen: number

  if (!isLong) {
    headerLen = 2
    payloadLen = buffer[1]
  } else {
    if (buffer.length < 9) {
      return null
    }
    headerLen = 9
    const view = Buffer.from(buffer.subarray(1, 9))
    const bigLen = view.readBigUInt64BE(0)
    if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`ZMTP frame exceeds maximum safe length: ${bigLen.toString()}`)
    }
    payloadLen = Number(bigLen)
  }

  const totalLen = headerLen + payloadLen
  if (buffer.length < totalLen) {
    return null
  }

  return {
    flags,
    isMore: (flags & FLAG_MORE) !== 0,
    isCommand: (flags & FLAG_COMMAND) !== 0,
    payload: buffer.subarray(headerLen, totalLen),
    bytesConsumed: totalLen
  }
}

function parseCommandName(payload: Uint8Array): string {
  if (payload.length === 0) return ''
  const len = payload[0]
  if (payload.length < 1 + len) return ''
  return Buffer.from(payload.subarray(1, 1 + len)).toString('utf8')
}

export class ZmtpSocket {
  private readonly socket: net.Socket
  private readonly socketType: ZmtpSocketType
  private readonly identity: Uint8Array | undefined
  private readonly subscribeTopic: string | null
  private recvBuf: Uint8Array = Buffer.alloc(0)
  private phase: 'greeting' | 'handshake' | 'ready' | 'closed' = 'greeting'
  private peerMinor = 0
  private currentMessage: Uint8Array[] = []
  private messageListeners: Array<(frames: Uint8Array[]) => void> = []
  private closeListeners: Array<(error?: Error) => void> = []
  private readyResolve: (() => void) | null = null
  private readyReject: ((err: Error) => void) | null = null
  readonly ready: Promise<void>

  private constructor(
    socket: net.Socket,
    socketType: ZmtpSocketType,
    options?: { identity?: Uint8Array; subscribeTopic?: string }
  ) {
    this.socket = socket
    this.socketType = socketType
    this.identity = options?.identity
    this.subscribeTopic = socketType === 'SUB' ? (options?.subscribeTopic ?? '') : null

    this.ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve
      this.readyReject = reject
    })

    socket.setNoDelay(true)
    socket.on('data', (chunk) => this.handleData(chunk))
    socket.on('error', (err) => this.handleClose(err))
    socket.on('close', () => this.handleClose())
  }

  static connect(options: {
    host: string
    port: number
    socketType: ZmtpSocketType
    identity?: Uint8Array
    subscribeTopic?: string
    connectTimeoutMs?: number
  }): Promise<ZmtpSocket> {
    const timeoutMs = options.connectTimeoutMs ?? 5_000
    return new Promise<ZmtpSocket>((resolve, reject) => {
      const raw = net.createConnection({ host: options.host, port: options.port })
      let connected = false

      const timer = setTimeout(() => {
        if (!connected) {
          raw.destroy()
          reject(new Error(`ZMTP ${options.socketType} connect timed out on ${options.host}:${options.port}`))
        }
      }, timeoutMs)

      raw.once('error', (err) => {
        if (!connected) {
          clearTimeout(timer)
          reject(err)
        }
      })

      raw.once('connect', () => {
        connected = true
        clearTimeout(timer)
        const zmtp = new ZmtpSocket(raw, options.socketType, {
          identity: options.identity,
          subscribeTopic: options.subscribeTopic
        })
        // Immediately send 64-byte ZMTP 3.0 greeting upon TCP connect.
        raw.write(buildGreeting())
        zmtp.ready.then(
          () => resolve(zmtp),
          (err) => {
            zmtp.close()
            reject(err)
          }
        )
      })
    })
  }

  onMessage(listener: (frames: Uint8Array[]) => void): () => void {
    this.messageListeners.push(listener)
    return () => {
      this.messageListeners = this.messageListeners.filter((fn) => fn !== listener)
    }
  }

  onClose(listener: (error?: Error) => void): () => void {
    this.closeListeners.push(listener)
    return () => {
      this.closeListeners = this.closeListeners.filter((fn) => fn !== listener)
    }
  }

  /** Sends a multipart ZeroMQ message (each frame marked MORE except the last). */
  sendMultipart(frames: readonly Uint8Array[]): void {
    if (this.phase !== 'ready' || this.socket.destroyed) {
      throw new Error(`Cannot send on ZMTP ${this.socketType} socket in phase "${this.phase}".`)
    }
    const encoded = frames.map((frame, i) =>
      encodeZmtpFrame(frame, { more: i < frames.length - 1, command: false })
    )
    this.socket.write(Buffer.concat(encoded))
  }

  close(): void {
    if (this.phase === 'closed') return
    this.phase = 'closed'
    try {
      this.socket.destroy()
    } catch {
      // Ignore destroy errors.
    }
  }

  private handleClose(error?: Error): void {
    const prevPhase = this.phase
    this.phase = 'closed'
    if (prevPhase !== 'ready' && this.readyReject) {
      const reject = this.readyReject
      this.readyResolve = null
      this.readyReject = null
      reject(error ?? new Error(`ZMTP ${this.socketType} socket closed during ${prevPhase}.`))
    }
    for (const listener of this.closeListeners) {
      try {
        listener(error)
      } catch {
        // Ignore listener errors.
      }
    }
  }

  private handleData(chunk: Uint8Array): void {
    if (this.phase === 'closed') return
    this.recvBuf = this.recvBuf.length === 0 ? chunk : Buffer.concat([this.recvBuf, chunk])

    try {
      if (this.phase === 'greeting') {
        if (this.recvBuf.length < GREETING_LENGTH) {
          return
        }
        const greeting = this.recvBuf.subarray(0, GREETING_LENGTH)
        this.recvBuf = this.recvBuf.subarray(GREETING_LENGTH)
        if (greeting[0] !== 0xff || greeting[9] !== 0x7f) {
          throw new Error('Invalid ZMTP greeting signature from kernel.')
        }
        const major = greeting[10]
        this.peerMinor = greeting[11]
        if (major < 3) {
          throw new Error(`Unsupported ZMTP protocol version ${major}.${this.peerMinor}.`)
        }
        this.phase = 'handshake'
        // Send our READY command immediately after greeting verification.
        this.socket.write(buildReadyCommand(this.socketType, this.identity))
      }

      while (this.recvBuf.length > 0) {
        const frame = tryDecodeZmtpFrame(this.recvBuf)
        if (!frame) {
          break
        }
        this.recvBuf = this.recvBuf.subarray(frame.bytesConsumed)

        if (frame.isCommand) {
          const cmdName = parseCommandName(frame.payload)
          if (cmdName === 'READY' && this.phase === 'handshake') {
            this.phase = 'ready'
            if (this.socketType === 'SUB' && this.subscribeTopic !== null) {
              this.socket.write(buildSubscribeFrame(this.subscribeTopic, this.peerMinor))
            }
            const resolve = this.readyResolve
            this.readyResolve = null
            this.readyReject = null
            resolve?.()
          } else if (cmdName === 'PING') {
            // Reply with PONG carrying the same ping context payload.
            const context = frame.payload.subarray(1 + 4)
            const pongName = Buffer.from('PONG', 'utf8')
            const pongPayload = Buffer.concat([Buffer.from([pongName.length]), pongName, context])
            this.socket.write(encodeZmtpFrame(pongPayload, { command: true, more: false }))
          } else if (cmdName === 'ERROR') {
            const reasonLen = frame.payload[6] ?? 0
            const reason = Buffer.from(frame.payload.subarray(7, 7 + reasonLen)).toString('utf8')
            throw new Error(`ZMTP peer returned ERROR: ${reason || 'unknown'}`)
          }
          continue
        }

        // Data frame belonging to a multipart message.
        this.currentMessage.push(frame.payload)
        if (!frame.isMore) {
          const completed = this.currentMessage
          this.currentMessage = []
          for (const listener of this.messageListeners) {
            try {
              listener(completed)
            } catch {
              // Keep draining subsequent messages even if a listener fails.
            }
          }
        }
      }
    } catch (err) {
      this.handleClose(err instanceof Error ? err : new Error(String(err)))
      this.socket.destroy()
    }
  }
}
