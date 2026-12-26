import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encrypt, LoginSyncClient, SUPPORTED_VERSIONS } from '@laplace.live/login-sync'

// These tests write, overwrite and delete blobs, and the server's default data directory holds real ones. The server
// reads the variable once, when it's imported, so it's set before the import
const dataDir = await mkdtemp(join(tmpdir(), 'login-sync-test-'))
process.env.LAPLACE_LOGIN_SYNC_DATA_DIR = dataDir
const { default: app } = await import('./')

const clientFor = (server: typeof app, authKey?: string) =>
  new LoginSyncClient({
    baseURL: 'http://localhost',
    authKey,
    fetch: (url, init) => server.fetch(new Request(url, init)),
  })

describe('events', () => {
  test('should return the correct response', async () => {
    const req = new Request('http://localhost/')
    const res = await app.fetch(req)
    expect(res.status).toBe(200)
  })
})

describe('/update limits', () => {
  const uuid = 'inflationtest'
  const shrunkUuid = 'shrunkupload'

  afterAll(async () => {
    await Promise.all([uuid, shrunkUuid].map(id => unlink(`${dataDir}/${id}.json`).catch(() => {})))
  })

  test('refuses a body that inflates past the size cap', async () => {
    // `bodyLimit` only sees the compressed body, so the guard that matters is the decompressor's own output cap. This
    // gzips to a few KB and inflates to 16 MB: uncapped it parses and stores, answering `done`, which is what makes
    // this a regression test for the cap rather than for the JSON check
    const body = Bun.gzipSync(JSON.stringify({ uuid, encrypted: 'A'.repeat(16 * 1024 * 1024) }))
    expect(body.byteLength).toBeLessThan(64 * 1024)

    const res = await app.fetch(new Request('http://localhost/update', { method: 'POST', body }))
    expect(res.status).toBe(413)
    expect(await Bun.file(`${dataDir}/${uuid}.json`).exists()).toBe(false)
  })

  test('stores a real upload that gzip shrank under the body limit', async () => {
    // Random bytes in base64 are what ciphertext looks like to gzip, which shrinks them to about 3/4. This body fits
    // under `bodyLimit` while its JSON doesn't, so a decompression cap equal to the body limit would refuse it
    const json = JSON.stringify({ uuid: shrunkUuid, encrypted: randomBytes(3_500_000).toString('base64') })
    const body = Bun.gzipSync(json)
    expect(json.length).toBeGreaterThan(4 * 1024 * 1024)
    expect(body.byteLength).toBeLessThan(4 * 1024 * 1024)

    const res = await app.fetch(new Request('http://localhost/update', { method: 'POST', body }))
    expect(await res.json()).toEqual({ action: 'done' })
  })
})

describe('private mode configuration', () => {
  // Refusing to start ends the process, so this takes one of its own
  test('refuses to start when the mode is set without a key', async () => {
    const proc = Bun.spawn(['bun', join(import.meta.dir, 'index.ts')], {
      env: {
        ...process.env,
        LAPLACE_LOGIN_SYNC_AUTH_MODE: 'true',
        LAPLACE_LOGIN_SYNC_AUTH_KEY: '',
        LAPLACE_LOGIN_SYNC_DATA_DIR: dataDir,
        // A regression would start a real server instead of throwing; port 0 keeps it off the one a dev server holds
        PORT: '0',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    // Without this, that regression would hang on `exited` rather than fail. The stderr check below is what actually
    // distinguishes refusing to start from being killed here
    const killer = setTimeout(() => proc.kill(), 10_000)
    try {
      const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()])
      expect(stderr).toContain('LAPLACE_LOGIN_SYNC_AUTH_KEY')
      expect(exitCode).not.toBe(0)
    } finally {
      clearTimeout(killer)
    }
  }, 15_000)
})

describe('private mode', () => {
  const key = 'private-mode-key'
  const credentials = { uuid: 'privatestored', password: 'correct-horse-battery' }
  const unreadableUuid = 'privateunreadable'
  const payload = { cookie_data: { 'bilibili.com': [] }, local_storage_data: {} }
  let server: typeof app

  beforeAll(async () => {
    // The mode is read once, at import. The query makes this import a second copy of the module, so these tests get a
    // private server whatever mode the others run in
    const { env } = process
    process.env = { ...env, LAPLACE_LOGIN_SYNC_AUTH_MODE: 'true', LAPLACE_LOGIN_SYNC_AUTH_KEY: key }
    const copy: { default: typeof app } = await import(`${import.meta.dir}/index.ts?private`)
    process.env = env
    server = copy.default
  })

  afterAll(async () => {
    await Promise.all([credentials.uuid, unreadableUuid].map(id => unlink(`${dataDir}/${id}.json`).catch(() => {})))
  })

  test('answers a caller without the right key the same way, whatever is stored', async () => {
    await clientFor(server).push(payload, credentials, { version: 2 })
    await Bun.write(`${dataDir}/${unreadableUuid}.json`, JSON.stringify({ encrypted: 'not a blob' }))
    const { password } = credentials
    const json = (body: object): RequestInit => ({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const form = (fields: Record<string, string>): RequestInit => ({
      method: 'POST',
      body: new URLSearchParams(fields),
    })

    for (const uuid of ['privatemissing', credentials.uuid, unreadableUuid]) {
      const attempts: [string, RequestInit?][] = [
        [`/get/${uuid}`],
        [`/get/${uuid}?auth=wrong`],
        [`/get/${uuid}`, json({ password })],
        [`/get/${uuid}`, json({ password, auth: 'wrong' })],
        ['/remove', form({ uuid, token: password })],
        ['/remove', form({ uuid, token: password, auth: 'wrong' })],
      ]
      for (const [path, init] of attempts) {
        const res = await server.fetch(new Request(`http://localhost${path}`, init))
        expect(res.status).toBe(403)
        // SDK 1.2.1 and earlier read a `code: 403` from `/remove` as `not_found`, though the blob is still there
        expect(await res.json()).toEqual({ code: path === '/remove' ? 401 : 403, message: 'Unauthorized' })
      }
    }
    expect(await Bun.file(`${dataDir}/${credentials.uuid}.json`).exists()).toBe(true)
  })

  test('lets the SDK client pull and remove with the key, and reports a missing or wrong one', async () => {
    await clientFor(server).push(payload, credentials, { version: 2 })

    for (const authKey of [undefined, 'wrong']) {
      await expect(clientFor(server, authKey).pull(credentials)).rejects.toHaveProperty('code', 'unauthorized')
      await expect(clientFor(server, authKey).remove(credentials)).rejects.toHaveProperty('code', 'unauthorized')
    }

    const client = clientFor(server, key)
    expect(await client.pull(credentials)).toEqual({ version: 2, payload })
    await expect(client.remove({ ...credentials, password: 'wrong-password' })).rejects.toHaveProperty(
      'code',
      'bad_credentials'
    )
    await client.remove(credentials)
    await expect(client.remove(credentials)).rejects.toHaveProperty('code', 'not_found')
  })
})

describe('password routes', () => {
  // Private mode comes from the environment and Bun loads .env into tests, so send the key whenever one is set
  const auth = process.env.LAPLACE_LOGIN_SYNC_AUTH_KEY
  const password = 'correct-horse-battery'
  const payload = {
    cookie_data: {
      'bilibili.com': [
        {
          domain: '.bilibili.com',
          hostOnly: false,
          httpOnly: true,
          name: 'SESSDATA',
          path: '/',
          sameSite: 'unspecified',
          secure: true,
          session: false,
          storeId: '0',
          value: 'fake-session-value',
        },
      ],
    },
    local_storage_data: { 'laplace.live': { loginSyncOptionSendDanmaku: 'true' } },
  }
  const versions = [...SUPPORTED_VERSIONS]
  const written: string[] = []

  const request = (path: string, init?: RequestInit) => app.fetch(new Request(`http://localhost${path}`, init))
  const readWithPassword = (uuid: string, password: string) =>
    request(`/get/${uuid}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password, auth }),
    })
  const remove = (uuid: string, token: string) =>
    request('/remove', { method: 'POST', body: new URLSearchParams({ uuid, token, ...(auth && { auth }) }) })

  afterAll(async () => {
    // Clear out whatever a failed run left behind, then the directory. Not recursively: if something unexpected is
    // still in there, the empty-directory check keeps it
    await Promise.all(written.map(uuid => unlink(`${dataDir}/${uuid}.json`).catch(() => {})))
    await rmdir(dataDir).catch(() => {})
  })

  test.each(versions)('v%d: store, read back with the password, refuse wrong ones, delete', async version => {
    const uuid = `test${crypto.randomUUID().replaceAll('-', '')}`
    written.push(uuid)

    const encrypted = await encrypt(payload, { uuid, password }, { version })
    const update = await request('/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
      body: Bun.gzipSync(JSON.stringify({ uuid, encrypted })),
    })
    expect(await update.json()).toEqual({ action: 'done' })

    const read = await readWithPassword(uuid, password)
    expect(read.status).toBe(200)
    expect(await read.json()).toEqual(payload)
    expect((await readWithPassword(uuid, 'wrong-password')).status).toBe(403)

    expect(await (await remove(uuid, 'wrong-password')).json()).toMatchObject({ code: 403 })
    expect(await Bun.file(`${dataDir}/${uuid}.json`).exists()).toBe(true)
    expect(await (await remove(uuid, password)).json()).toMatchObject({ code: 200 })
    expect(await Bun.file(`${dataDir}/${uuid}.json`).exists()).toBe(false)
  })

  // The SDK client tells its errors apart by these routes' statuses and messages, so this pins both sides of that
  const client = clientFor(app, auth)

  test.each(versions)('v%d: the SDK client pushes, pulls and removes', async version => {
    const credentials = { uuid: `test${crypto.randomUUID().replaceAll('-', '')}`, password }
    written.push(credentials.uuid)

    await client.push(payload, credentials, { version })
    expect(await client.pull(credentials)).toEqual({ version, payload })

    await expect(client.remove({ ...credentials, password: 'wrong-password' })).rejects.toHaveProperty(
      'code',
      'bad_credentials'
    )
    await client.remove(credentials)
    await expect(client.pull(credentials)).rejects.toHaveProperty('code', 'not_found')
    await expect(client.remove(credentials)).rejects.toHaveProperty('code', 'not_found')
  })

  test.each(versions)('v%d: whitespace around a password is part of it', async version => {
    const credentials = { uuid: `test${crypto.randomUUID().replaceAll('-', '')}`, password: ` ${password} ` }
    written.push(credentials.uuid)
    await client.push(payload, credentials, { version })

    const read = await readWithPassword(credentials.uuid, credentials.password)
    expect(read.status).toBe(200)
    expect(await read.json()).toEqual(payload)
    expect((await readWithPassword(credentials.uuid, password)).status).toBe(403)

    expect(await (await remove(credentials.uuid, password)).json()).toMatchObject({ code: 403 })
    expect(await (await remove(credentials.uuid, credentials.password)).json()).toMatchObject({ code: 200 })
  })
})
