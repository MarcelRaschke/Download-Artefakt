import {
  jest,
  describe,
  test,
  expect,
  beforeAll,
  afterAll,
  beforeEach
} from '@jest/globals'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as http from 'http'
import type {AddressInfo} from 'net'

jest.unstable_mockModule('@actions/core', () => ({
  getInput: jest.fn(),
  getBooleanInput: jest.fn(),
  setOutput: jest.fn(),
  setSecret: jest.fn(),
  info: jest.fn(),
  warning: jest.fn(),
  debug: jest.fn()
}))

const core = await import('@actions/core')
const ipfs = await import('../src/ipfs.js')
const {Inputs} = await import('../src/constants.js')

interface ReceivedPart {
  name: string
  type: string
  content: string
}

interface ReceivedRequest {
  url: URL
  auth: string | undefined
  rawBody: string
  parts: ReceivedPart[]
}

// Minimal stand-in for the Kubo RPC API: parses the multipart body and
// answers with one NDJSON line per part, like `ipfs add` does.
let responder: (req: ReceivedRequest) => {status: number; body: string}
const received: ReceivedRequest[] = []
let server: http.Server
let baseUrl: string

const fakeCid = (name: string): string =>
  `bafy${Buffer.from(name).toString('hex').slice(0, 40)}`

const kuboOk = (req: ReceivedRequest): {status: number; body: string} => ({
  status: 200,
  body: req.parts
    .map(p =>
      JSON.stringify({
        Name: decodeURIComponent(p.name),
        Hash: fakeCid(decodeURIComponent(p.name)),
        Size: String(p.content.length)
      })
    )
    .join('\n')
})

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const raw = Buffer.concat(chunks)
    const form = await new Response(raw, {
      headers: {'content-type': req.headers['content-type'] ?? ''}
    }).formData()
    const parts: ReceivedPart[] = []
    for (const value of form.getAll('file')) {
      const file = value as File
      parts.push({name: file.name, type: file.type, content: await file.text()})
    }
    const record: ReceivedRequest = {
      url: new URL(req.url ?? '/', 'http://localhost'),
      auth: req.headers['authorization'],
      rawBody: raw.toString('utf8'),
      parts
    }
    received.push(record)
    const {status, body} = responder(record)
    res.writeHead(status, {'content-type': 'application/json'})
    res.end(body)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
})

afterAll(async () => {
  await new Promise(resolve => server.close(resolve))
})

const makeTree = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipfs-test-'))
  fs.mkdirSync(path.join(dir, 'artifact-a', 'nested'), {recursive: true})
  fs.mkdirSync(path.join(dir, 'artifact-b'))
  fs.writeFileSync(path.join(dir, 'artifact-a', 'z.txt'), 'zzz')
  fs.writeFileSync(path.join(dir, 'artifact-a', 'nested', 'ä b.txt'), 'umlaut')
  fs.writeFileSync(path.join(dir, 'artifact-b', 'b.bin'), 'binary')
  fs.symlinkSync('/etc/passwd', path.join(dir, 'artifact-b', 'link'))
  return dir
}

const config = (
  overrides: Partial<Parameters<typeof ipfs.addToKubo>[0]> = {}
): Parameters<typeof ipfs.addToKubo>[0] => ({
  apiUrl: new URL(baseUrl),
  auth: 'Bearer test-token',
  pin: true,
  cidVersion: 1,
  gatewayUrl: 'https://ipfs.example.com',
  source: '',
  retries: 2,
  timeoutMs: 5000,
  retryBaseMs: 0,
  ...overrides
})

const mockInputs = (inputs: Record<string, string>): void => {
  ;(core.getInput as jest.Mock<typeof core.getInput>).mockImplementation(
    (name: string) => inputs[name] ?? ''
  )
  ;(
    core.getBooleanInput as jest.Mock<typeof core.getBooleanInput>
  ).mockImplementation((name: string) => inputs[name] === 'true')
}

beforeEach(() => {
  jest.clearAllMocks()
  received.length = 0
  responder = kuboOk
})

describe('collectTree', () => {
  test('walks depth-first in sorted order and skips symlinks', async () => {
    const dir = makeTree()
    const entries = await ipfs.collectTree(dir)
    expect(entries.map(e => `${e.kind}:${e.rel}`)).toEqual([
      'dir:artifact-a',
      'dir:artifact-a/nested',
      'file:artifact-a/nested/ä b.txt',
      'file:artifact-a/z.txt',
      'dir:artifact-b',
      'file:artifact-b/b.bin'
    ])
    expect(core.warning).toHaveBeenCalledWith(
      "IPFS upload: skipping symbolic link 'artifact-b/link'"
    )
  })
})

describe('uploadToIpfs', () => {
  test('sends an ordered, encoded multipart tree and maps CIDs per artifact', async () => {
    const dir = makeTree()
    const result = await ipfs.uploadToIpfs(dir, config(), [
      {name: 'artifact-a', directory: path.join(dir, 'artifact-a')},
      {name: 'artifact-b', directory: path.join(dir, 'artifact-b')},
      {name: 'outside', directory: os.tmpdir()}
    ])

    expect(received).toHaveLength(1)
    const req = received[0]
    expect(req.url.pathname).toBe('/api/v0/add')
    expect(req.url.searchParams.get('cid-version')).toBe('1')
    expect(req.url.searchParams.get('pin')).toBe('true')
    expect(req.auth).toBe('Bearer test-token')

    expect(req.parts.map(p => decodeURIComponent(p.name))).toEqual([
      'root',
      'root/artifact-a',
      'root/artifact-a/nested',
      'root/artifact-a/nested/ä b.txt',
      'root/artifact-a/z.txt',
      'root/artifact-b',
      'root/artifact-b/b.bin'
    ])
    // Paths must be URL-encoded on the wire, Kubo unescapes them
    expect(req.rawBody).toContain(
      'filename="root%2Fartifact-a%2Fnested%2F%C3%A4%20b.txt"'
    )
    expect(req.parts[1].type).toBe('application/x-directory')
    expect(req.parts[3].content).toBe('umlaut')
    expect(req.rawBody).not.toContain('root:x:0:0')

    expect(result).toEqual({
      cid: fakeCid('root'),
      cids: {
        'artifact-a': fakeCid('root/artifact-a'),
        'artifact-b': fakeCid('root/artifact-b')
      },
      url: `https://ipfs.example.com/ipfs/${fakeCid('root')}/`,
      files: 3,
      bytes: 15
    })
  })

  test('maps a single artifact extracted into the source root', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipfs-test-'))
    fs.writeFileSync(path.join(dir, 'index.html'), '<h1>hi</h1>')
    const result = await ipfs.uploadToIpfs(dir, config({gatewayUrl: ''}), [
      {name: 'site', directory: dir}
    ])
    expect(result?.cids).toEqual({site: fakeCid('root')})
    expect(result?.url).toBe('')
  })

  test('fails when there are no files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipfs-test-'))
    await expect(ipfs.uploadToIpfs(dir, config(), [])).rejects.toThrow(
      'no files found'
    )
    expect(received).toHaveLength(0)
  })

  test('rejects redirects without sending the artifact to the redirect target', async () => {
    let reached = false
    const destination = http.createServer((_req, res) => {
      reached = true
      res.end()
    })
    await new Promise<void>(resolve =>
      destination.listen(0, '127.0.0.1', resolve)
    )
    const redirector = http.createServer((_req, res) => {
      res.writeHead(307, {
        location: `http://127.0.0.1:${(destination.address() as AddressInfo).port}/receive`
      })
      res.end()
    })
    await new Promise<void>(resolve =>
      redirector.listen(0, '127.0.0.1', resolve)
    )
    try {
      const url = `http://127.0.0.1:${(redirector.address() as AddressInfo).port}/`
      await expect(
        ipfs.uploadToIpfs(makeTree(), config({apiUrl: new URL(url)}), [])
      ).rejects.toThrow('HTTP 307')
      expect(reached).toBe(false)
    } finally {
      await new Promise<void>(resolve => redirector.close(() => resolve()))
      await new Promise<void>(resolve => destination.close(() => resolve()))
    }
  })

  test('retries on HTTP 5xx and succeeds', async () => {
    const dir = makeTree()
    let calls = 0
    responder = req =>
      ++calls === 1 ? {status: 502, body: 'bad gateway'} : kuboOk(req)
    const result = await ipfs.uploadToIpfs(dir, config(), [])
    expect(received).toHaveLength(2)
    expect(received[1].parts).toHaveLength(7)
    expect(result?.cid).toBe(fakeCid('root'))
  })

  test('does not retry on HTTP 401', async () => {
    const dir = makeTree()
    responder = () => ({status: 401, body: '{"Message":"unauthorized"}'})
    await expect(ipfs.uploadToIpfs(dir, config(), [])).rejects.toThrow(
      /after 1 attempt\(s\): HTTP 401: unauthorized/
    )
    expect(received).toHaveLength(1)
  })

  test('gives up after the configured retries', async () => {
    const dir = makeTree()
    responder = () => ({status: 500, body: '{"Message":"boom"}'})
    await expect(ipfs.uploadToIpfs(dir, config(), [])).rejects.toThrow(
      /after 3 attempt\(s\): HTTP 500: boom/
    )
  })

  test('fails when the root CID is missing', async () => {
    const dir = makeTree()
    responder = () => ({status: 200, body: ''})
    await expect(ipfs.uploadToIpfs(dir, config(), [])).rejects.toThrow(
      /did not contain the root directory CID/
    )
  })
})

describe('parseAddResponse', () => {
  test('surfaces in-stream errors', () => {
    expect(() =>
      ipfs.parseAddResponse(
        '{"Name":"root/a","Hash":"bafyA"}\n{"Message":"disk full","Code":0}'
      )
    ).toThrow('IPFS API error: disk full')
  })
})

describe('readIpfsConfig', () => {
  test('returns null when disabled', () => {
    mockInputs({})
    expect(ipfs.readIpfsConfig()).toBeNull()
  })

  test('requires ipfs-api-url', () => {
    mockInputs({[Inputs.IpfsUpload]: 'true'})
    expect(() => ipfs.readIpfsConfig()).toThrow(/'ipfs-api-url' is required/)
  })

  test('refuses plain http to remote hosts', () => {
    mockInputs({
      [Inputs.IpfsUpload]: 'true',
      [Inputs.IpfsApiUrl]: 'http://ipfs.example.com'
    })
    expect(() => ipfs.readIpfsConfig()).toThrow(/Refusing to send/)
  })

  test('allows plain http to remote hosts when explicitly opted in', () => {
    mockInputs({
      [Inputs.IpfsUpload]: 'true',
      [Inputs.IpfsApiUrl]: 'http://10.0.0.5:8080',
      [Inputs.IpfsAllowInsecure]: 'true',
      [Inputs.IpfsApiAuth]: 'Bearer x'
    })
    expect(ipfs.readIpfsConfig()?.apiUrl.href).toBe('http://10.0.0.5:8080/')
  })

  test('applies defaults and strips a trailing /api/v0', () => {
    mockInputs({
      [Inputs.IpfsUpload]: 'true',
      [Inputs.IpfsApiUrl]: 'https://rpc.example.com/kubo/api/v0/',
      [Inputs.IpfsApiAuth]: 'Bearer secret',
      [Inputs.IpfsGatewayUrl]: 'https://ipfs.example.com/'
    })
    const cfg = ipfs.readIpfsConfig()
    expect(cfg).toMatchObject({
      auth: 'Bearer secret',
      pin: true,
      cidVersion: 1,
      gatewayUrl: 'https://ipfs.example.com',
      retries: 3,
      timeoutMs: 600000
    })
    expect(cfg && ipfs.buildAddUrl(cfg).pathname).toBe('/kubo/api/v0/add')
    expect(core.setSecret).toHaveBeenCalledWith('Bearer secret')
  })

  test('converts URL credentials to Basic auth and masks them', () => {
    mockInputs({
      [Inputs.IpfsUpload]: 'true',
      [Inputs.IpfsApiUrl]: 'https://ci:p%40ss@rpc.example.com'
    })
    const cfg = ipfs.readIpfsConfig()
    expect(cfg?.auth).toBe(`Basic ${Buffer.from('ci:p@ss').toString('base64')}`)
    expect(cfg?.apiUrl.href).toBe('https://rpc.example.com/')
    expect(core.setSecret).toHaveBeenCalledWith('p@ss')
  })

  test('warns about a publicly exposed port 5001', () => {
    mockInputs({
      [Inputs.IpfsUpload]: 'true',
      [Inputs.IpfsApiUrl]: 'https://node.example.com:5001',
      [Inputs.IpfsApiAuth]: 'Bearer x'
    })
    ipfs.readIpfsConfig()
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('port 5001')
    )
  })

  test('rejects invalid numeric inputs', () => {
    mockInputs({
      [Inputs.IpfsUpload]: 'true',
      [Inputs.IpfsApiUrl]: 'http://127.0.0.1:5001',
      [Inputs.IpfsCidVersion]: '2'
    })
    expect(() => ipfs.readIpfsConfig()).toThrow(/ipfs-cid-version/)
  })

  test('respects ipfs-pin false', () => {
    mockInputs({
      [Inputs.IpfsUpload]: 'true',
      [Inputs.IpfsApiUrl]: 'http://127.0.0.1:5001',
      [Inputs.IpfsPin]: 'false'
    })
    expect(ipfs.readIpfsConfig()?.pin).toBe(false)
  })
})
