// Minimal Node.js built-in module type declarations so `tsc -p .` passes with zero node_modules.
// Orca executes trusted-worker plugins inside its bundled Node/Bun runtime with standard `node:*` APIs.

declare namespace NodeJS {
  interface ProcessEnv {
    [key: string]: string | undefined
  }
  interface ReadableStream {
    setEncoding?(encoding: string): this
    on(event: 'data', listener: (chunk: string | Uint8Array) => void): this
    on(event: 'end' | 'close', listener: () => void): this
    on(event: 'error', listener: (error: Error) => void): this
    once(event: string, listener: (...args: unknown[]) => void): this
    destroy?(): void
  }
  interface WritableStream {
    write(chunk: string | Uint8Array): boolean
    end(chunk?: string | Uint8Array): void
    on(event: 'error', listener: (error: Error) => void): this
    destroy?(): void
  }
  interface Process {
    readonly platform: string
    readonly arch: string
    readonly pid: number
    readonly env: ProcessEnv
    readonly argv: string[]
    readonly stdin: ReadableStream
    readonly stdout: WritableStream
    readonly stderr: WritableStream
    cwd(): string
    chdir(directory: string): void
    exit(code?: number): never
    kill(pid: number, signal?: string | number): boolean
    on(event: string, listener: (...args: unknown[]) => void): this
  }
}

declare const process: NodeJS.Process

declare const Buffer: {
  from(data: string | Uint8Array | ArrayBuffer | readonly number[], encoding?: string): Uint8Array & {
    toString(encoding?: string, start?: number, end?: number): string
    readUInt32BE(offset: number): number
    writeUInt32BE(value: number, offset: number): number
    writeBigUInt64BE(value: bigint, offset: number): number
    readBigUInt64BE(offset: number): bigint
    subarray(start?: number, end?: number): Uint8Array & {
      toString(encoding?: string): string
    }
  }
  alloc(size: number, fill?: number): Uint8Array & {
    toString(encoding?: string): string
    readUInt32BE(offset: number): number
    writeUInt32BE(value: number, offset: number): number
    writeBigUInt64BE(value: bigint, offset: number): number
    readBigUInt64BE(offset: number): bigint
  }
  concat(list: readonly Uint8Array[], totalLength?: number): Uint8Array & {
    toString(encoding?: string, start?: number, end?: number): string
    readUInt32BE(offset: number): number
    readBigUInt64BE(offset: number): bigint
  }
  isBuffer(obj: unknown): obj is Uint8Array
}

declare module 'node:child_process' {
  export interface ChildProcess {
    readonly pid?: number
    readonly stdin: NodeJS.WritableStream | null
    readonly stdout: NodeJS.ReadableStream | null
    readonly stderr: NodeJS.ReadableStream | null
    readonly stdio: readonly (NodeJS.ReadableStream | NodeJS.WritableStream | null | undefined)[]
    readonly killed: boolean
    readonly exitCode: number | null
    kill(signal?: string | number): boolean
    on(event: 'exit' | 'close', listener: (code: number | null, signal: string | null) => void): this
    on(event: 'error', listener: (error: Error) => void): this
    once(event: 'exit' | 'close', listener: (code: number | null, signal: string | null) => void): this
    once(event: 'error', listener: (error: Error) => void): this
  }

  export interface SpawnOptions {
    cwd?: string
    env?: NodeJS.ProcessEnv
    stdio?: Array<'pipe' | 'ignore' | 'inherit'>
    detached?: boolean
    windowsHide?: boolean
  }

  export interface ExecFileOptions {
    cwd?: string
    env?: NodeJS.ProcessEnv
    timeout?: number
    maxBuffer?: number
    encoding?: string
  }

  export function spawn(command: string, args?: readonly string[], options?: SpawnOptions): ChildProcess
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): ChildProcess
}

declare module 'node:fs' {
  export interface Stats {
    isFile(): boolean
    isDirectory(): boolean
  }
  export function existsSync(path: string): boolean
  export function statSync(path: string): Stats
  export function readdirSync(path: string): string[]
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function writeFileSync(
    path: string,
    data: string | Uint8Array,
    options?: { encoding?: 'utf8'; mode?: number }
  ): void
  export function unlinkSync(path: string): void
  export function writeSync(fd: number, data: string | Uint8Array): number
  export function accessSync(path: string, mode?: number): void
  export const constants: {
    F_OK: number
    R_OK: number
    W_OK: number
    X_OK: number
  }
}

declare module 'node:crypto' {
  export interface Hmac {
    update(data: string | Uint8Array): Hmac
    digest(encoding: 'hex'): string
  }
  export function createHmac(algorithm: string, key: string | Uint8Array): Hmac
  export function randomBytes(size: number): Uint8Array & { toString(encoding: 'hex'): string }
  export function randomUUID(): string
}

declare module 'node:net' {
  export interface AddressInfo {
    address: string
    family: string
    port: number
  }
  export interface Socket {
    readonly destroyed: boolean
    setNoDelay(noDelay?: boolean): this
    write(data: Uint8Array | string): boolean
    end(): this
    destroy(error?: Error): this
    on(event: 'connect' | 'end' | 'close', listener: () => void): this
    on(event: 'data', listener: (chunk: Uint8Array) => void): this
    on(event: 'error', listener: (error: Error) => void): this
    once(event: 'connect' | 'end' | 'close', listener: () => void): this
    once(event: 'error', listener: (error: Error) => void): this
    removeAllListeners?(event?: string): this
  }
  export interface Server {
    listen(port: number, host?: string, callback?: () => void): this
    address(): AddressInfo | string | null
    close(callback?: (err?: Error) => void): this
    once(event: 'error', listener: (error: Error) => void): this
  }
  export function createConnection(options: { host: string; port: number }): Socket
  export function createServer(): Server
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
  export function platform(): string
}

declare module 'node:path' {
  export const sep: string
  export const delimiter: string
  export function join(...paths: string[]): string
  export function resolve(...paths: string[]): string
  export function dirname(path: string): string
  export function basename(path: string, suffix?: string): string
  export function isAbsolute(path: string): boolean
}

declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string
  export function pathToFileURL(path: string): URL
}

declare module 'node:util' {
  export function inspect(
    object: unknown,
    options?: {
      depth?: number | null
      colors?: boolean
      maxArrayLength?: number | null
      maxStringLength?: number | null
      breakLength?: number
    }
  ): string
}
