import * as fs from 'fs'
import * as path from 'path'
import * as core from '@actions/core'
import {Inputs} from './constants.js'

/**
 * Name of the synthetic top-level directory sent to the Kubo RPC API.
 * The CID of a UnixFS directory does not depend on its own name, so this
 * value never influences the resulting root CID.
 */
export const IPFS_ROOT = 'root'

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
const DEFAULT_RETRIES = 3
const DEFAULT_TIMEOUT_SECONDS = 600
const MAX_RETRIES = 10

export interface IpfsConfig {
  /** Base URL of the Kubo RPC API (or an authenticated reverse proxy in front of it). */
  apiUrl: URL
  /** Value for the Authorization header, empty for none. */
  auth: string
  pin: boolean
  cidVersion: 0 | 1
  gatewayUrl: string
  /** Relative directory inside the isolated staging directory. */
  source: string
  retries: number
  timeoutMs: number
  /** Base delay for exponential backoff between retries. */
  retryBaseMs: number
}

export interface IpfsEntry {
  Name: string
  Hash: string
  Size?: string
}

export interface ArtifactLocation {
  name: string
  /** Absolute directory the artifact was extracted into. */
  directory: string
}

export interface IpfsUploadResult {
  cid: string
  cids: Record<string, string>
  url: string
  files: number
  bytes: number
}

export type TreeEntry =
  | {kind: 'dir'; rel: string}
  | {kind: 'file'; rel: string; abs: string; size: number}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

const isLoopback = (url: URL): boolean => LOOPBACK_HOSTS.has(url.hostname)

/** Origin and path only, never credentials or query parameters. */
export const redactUrl = (url: URL): string => `${url.origin}${url.pathname}`

export function validateApiUrl(url: URL, allowInsecure: boolean): void {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(
      `Invalid 'ipfs-api-url' protocol '${url.protocol}'. Use https:// (or http:// on loopback).`
    )
  }
  if (url.protocol === 'http:' && !isLoopback(url) && !allowInsecure) {
    throw new Error(
      `Refusing to send artifacts over plain HTTP to '${url.hostname}'. ` +
        `Use https:// or set 'ipfs-allow-insecure: true' for trusted private networks.`
    )
  }
  if (url.port === '5001' && !isLoopback(url)) {
    core.warning(
      `'ipfs-api-url' points to port 5001 on a non-loopback host. The Kubo RPC API grants full node control ` +
        `and must not be exposed publicly. Put it behind an authenticated reverse proxy.`
    )
  }
}

const parseIntInput = (
  name: string,
  fallback: number,
  min: number,
  max: number
): number => {
  const raw = (core.getInput(name, {required: false}) ?? '').trim()
  if (!raw) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(
      `Invalid value for '${name}': '${raw}'. Expected an integer between ${min} and ${max}.`
    )
  }
  return value
}

/** Reads and validates all IPFS inputs. Returns null when the upload is disabled. */
export function readIpfsConfig(): IpfsConfig | null {
  if (!core.getBooleanInput(Inputs.IpfsUpload, {required: false})) {
    return null
  }

  const rawUrl = (core.getInput(Inputs.IpfsApiUrl, {required: false}) ?? '')
    .trim()
    .replace(/\/api\/v0\/?$/, '')
  if (!rawUrl) {
    throw new Error(
      `Input 'ipfs-api-url' is required when 'ipfs-upload' is true`
    )
  }

  let apiUrl: URL
  try {
    apiUrl = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid 'ipfs-api-url': not a valid URL`)
  }

  let auth = (core.getInput(Inputs.IpfsApiAuth, {required: false}) ?? '').trim()

  // fetch() rejects URLs with embedded credentials; convert them to Basic auth.
  if (apiUrl.username || apiUrl.password) {
    const user = decodeURIComponent(apiUrl.username)
    const pass = decodeURIComponent(apiUrl.password)
    if (pass) core.setSecret(pass)
    if (!auth) {
      auth = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
    }
    apiUrl.username = ''
    apiUrl.password = ''
  }
  apiUrl.search = ''
  apiUrl.hash = ''
  if (!apiUrl.pathname.endsWith('/')) apiUrl.pathname += '/'

  if (auth) core.setSecret(auth)

  validateApiUrl(
    apiUrl,
    !!core.getBooleanInput(Inputs.IpfsAllowInsecure, {required: false})
  )
  if (!auth && !isLoopback(apiUrl)) {
    core.warning(
      `No 'ipfs-api-auth' set for a non-loopback IPFS API. Make sure the endpoint is protected.`
    )
  }

  const cidVersion = parseIntInput(Inputs.IpfsCidVersion, 1, 0, 1) as 0 | 1
  const pinRaw = (core.getInput(Inputs.IpfsPin, {required: false}) ?? '').trim()
  const pin = pinRaw
    ? core.getBooleanInput(Inputs.IpfsPin, {required: false})
    : true

  const gatewayUrl = (
    core.getInput(Inputs.IpfsGatewayUrl, {required: false}) ?? ''
  )
    .trim()
    .replace(/\/+$/, '')
  if (gatewayUrl) {
    try {
      new URL(gatewayUrl)
    } catch {
      throw new Error(`Invalid 'ipfs-gateway-url': not a valid URL`)
    }
  }

  return {
    apiUrl,
    auth,
    pin,
    cidVersion,
    gatewayUrl,
    source: (core.getInput(Inputs.IpfsSource, {required: false}) ?? '').trim(),
    retries: parseIntInput(Inputs.IpfsRetries, DEFAULT_RETRIES, 0, MAX_RETRIES),
    timeoutMs:
      parseIntInput(Inputs.IpfsTimeout, DEFAULT_TIMEOUT_SECONDS, 1, 21600) *
      1000,
    retryBaseMs: 1000
  }
}

/**
 * Depth-first walk with sorted names. Every directory appears before its
 * children and siblings stay contiguous, which is the ordering the Kubo
 * multipart parser requires. Symlinks and special files are skipped so the
 * upload can never leave the source directory.
 */
export async function collectTree(source: string): Promise<TreeEntry[]> {
  const entries: TreeEntry[] = []
  const walk = async (absDir: string, relDir: string): Promise<void> => {
    const dirents = await fs.promises.readdir(absDir, {withFileTypes: true})
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const dirent of dirents) {
      const abs = path.join(absDir, dirent.name)
      const rel = relDir ? `${relDir}/${dirent.name}` : dirent.name
      if (dirent.isSymbolicLink()) {
        core.warning(`IPFS upload: skipping symbolic link '${rel}'`)
      } else if (dirent.isDirectory()) {
        entries.push({kind: 'dir', rel})
        await walk(abs, rel)
      } else if (dirent.isFile()) {
        const {size} = await fs.promises.stat(abs)
        entries.push({kind: 'file', rel, abs, size})
      } else {
        core.warning(`IPFS upload: skipping special file '${rel}'`)
      }
    }
  }
  await walk(source, '')
  return entries
}

/** Multipart body for POST /api/v0/add. Files are streamed from disk, not buffered. */
export async function buildAddForm(entries: TreeEntry[]): Promise<FormData> {
  const form = new FormData()
  const partName = (rel: string): string =>
    encodeURIComponent(rel ? `${IPFS_ROOT}/${rel}` : IPFS_ROOT)
  const dirBlob = (): Blob => new Blob([], {type: 'application/x-directory'})

  form.append('file', dirBlob(), partName(''))
  for (const entry of entries) {
    if (entry.kind === 'dir') {
      form.append('file', dirBlob(), partName(entry.rel))
    } else {
      const blob = await fs.openAsBlob(entry.abs, {
        type: 'application/octet-stream'
      })
      form.append('file', blob, partName(entry.rel))
    }
  }
  return form
}

export function parseAddResponse(body: string): IpfsEntry[] {
  const results: IpfsEntry[] = []
  for (const line of body.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      throw new Error(
        `Unexpected IPFS API response line: ${trimmed.slice(0, 200)}`
      )
    }
    if (typeof parsed.Message === 'string' && !parsed.Hash) {
      throw new Error(`IPFS API error: ${parsed.Message}`)
    }
    if (typeof parsed.Name === 'string' && typeof parsed.Hash === 'string') {
      results.push(parsed as unknown as IpfsEntry)
    }
  }
  return results
}

const errorMessageFromBody = (body: string): string => {
  try {
    const parsed = JSON.parse(body)
    if (parsed && typeof parsed.Message === 'string') return parsed.Message
  } catch {
    // not JSON, fall through
  }
  return body.trim().slice(0, 300) || 'no response body'
}

const isRetryable = (err: unknown): boolean =>
  err instanceof HttpError ? err.status >= 500 || err.status === 429 : true

const sleep = async (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms))

export function buildAddUrl(config: IpfsConfig): URL {
  const url = new URL('api/v0/add', config.apiUrl)
  url.searchParams.set('cid-version', String(config.cidVersion))
  url.searchParams.set('pin', String(config.pin))
  url.searchParams.set('progress', 'false')
  url.searchParams.set('stream-channels', 'true')
  return url
}

/** POSTs the tree to Kubo with exponential backoff. Content addressing makes retries idempotent. */
export async function addToKubo(
  config: IpfsConfig,
  entries: TreeEntry[]
): Promise<IpfsEntry[]> {
  const url = buildAddUrl(config)
  const headers: Record<string, string> = {}
  if (config.auth) headers['Authorization'] = config.auth

  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        redirect: 'manual',
        headers,
        body: await buildAddForm(entries),
        signal: AbortSignal.timeout(config.timeoutMs)
      })
      const body = await response.text()
      if (!response.ok) {
        throw new HttpError(
          response.status,
          `HTTP ${response.status}: ${errorMessageFromBody(body)}`
        )
      }
      return parseAddResponse(body)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (!isRetryable(err) || attempt >= config.retries) {
        throw new Error(
          `IPFS upload to ${redactUrl(url)} failed after ${attempt + 1} attempt(s): ${message}`
        )
      }
      const delay = config.retryBaseMs * 2 ** attempt
      core.warning(
        `IPFS upload attempt ${attempt + 1} failed (${message}). Retrying in ${delay / 1000}s`
      )
      await sleep(delay)
    }
  }
}

const toPosixRelative = (from: string, to: string): string | null => {
  const rel = path.relative(from, to)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null
  return rel.split(path.sep).join('/')
}

export async function uploadToIpfs(
  source: string,
  config: IpfsConfig,
  artifacts: ArtifactLocation[]
): Promise<IpfsUploadResult> {
  const stat = await fs.promises.stat(source).catch(() => null)
  if (!stat || !stat.isDirectory()) {
    throw new Error(`IPFS source '${source}' is not a directory`)
  }

  const entries = await collectTree(source)
  const files = entries.filter(e => e.kind === 'file')
  if (files.length === 0) {
    throw new Error(`IPFS upload failed: no files found in '${source}'`)
  }
  const bytes = files.reduce(
    (sum, f) => sum + (f.kind === 'file' ? f.size : 0),
    0
  )

  core.info(
    `Uploading ${files.length} file(s), ${bytes} bytes, from '${source}' to IPFS via ${redactUrl(config.apiUrl)}`
  )
  const results = await addToKubo(config, entries)

  const byName = new Map(results.map(r => [r.Name, r.Hash]))
  const cid = byName.get(IPFS_ROOT)
  if (!cid) {
    throw new Error(
      `IPFS API response did not contain the root directory CID (got ${results.length} entries)`
    )
  }

  const cids: Record<string, string> = {}
  for (const artifact of artifacts) {
    const rel = toPosixRelative(source, artifact.directory)
    if (rel === null) continue
    const artifactCid = byName.get(rel ? `${IPFS_ROOT}/${rel}` : IPFS_ROOT)
    if (artifactCid) cids[artifact.name] = artifactCid
  }

  const url = config.gatewayUrl ? `${config.gatewayUrl}/ipfs/${cid}/` : ''
  core.info(`IPFS root CID: ${cid}${config.pin ? ' (pinned)' : ''}`)
  for (const [name, artifactCid] of Object.entries(cids)) {
    core.info(`- ${name}: ${artifactCid}`)
  }
  if (url) core.info(`Gateway URL: ${url}`)

  return {cid, cids, url, files: files.length, bytes}
}

export async function writeIpfsSummary(
  result: IpfsUploadResult
): Promise<void> {
  try {
    if (!core.summary || !process.env['GITHUB_STEP_SUMMARY']) return
    const rows = [
      [
        {data: 'Artifact', header: true},
        {data: 'CID', header: true}
      ],
      ['(root)', result.cid],
      ...Object.entries(result.cids).map(([name, cid]) => [name, cid])
    ]
    let summary = core.summary
      .addHeading('IPFS upload', 3)
      .addTable(rows)
      .addRaw(`${result.files} file(s), ${result.bytes} bytes`, true)
    if (result.url) summary = summary.addLink('Open via gateway', result.url)
    await summary.write()
  } catch (err) {
    core.debug(`Could not write job summary: ${String(err)}`)
  }
}
