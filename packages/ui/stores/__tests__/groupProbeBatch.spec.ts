import type { Proxy } from '~/types'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useBatchLatencyTest } from '~/composables/useBatchLatencyTest'
import { useProxyNode } from '~/composables/useProxyNode'
import { useProxiesStore } from '../proxies'

const api = vi.hoisted(() => ({
  fetchProxies: vi.fn(),
  groupTest: vi.fn(),
  request: vi.fn(),
}))

vi.mock('~/composables/useApi', () => ({
  fetchProxiesAPI: api.fetchProxies,
  fetchProxyProvidersAPI: async () => ({ providers: {} }),
  proxyGroupLatencyTestAPI: api.groupTest,
  useRequest: () => ({ get: api.request }),
  proxyLatencyTestAPI: vi.fn(),
  closeAllConnectionsAPI: vi.fn(),
  closeSingleConnectionAPI: vi.fn(),
  selectProxyInGroupAPI: vi.fn(),
  unfixProxyInGroupAPI: vi.fn(),
  updateProxyProviderAPI: vi.fn(),
}))

const dashboardUrl = 'https://latency.example/204'
const config = {
  autoCloseConns: false,
  latencyQualityMap: { NOT_CONNECTED: 0, MEDIUM: 200, HIGH: 500 },
  latencyTestTimeoutDuration: 5000,
  urlForLatencyTest: dashboardUrl,
  resolveLatencyTestUrl: (url?: string | null, type?: Proxy['testType']) =>
    type && type !== 'default' ? url || dashboardUrl : dashboardUrl,
}

vi.stubGlobal('useConfigStore', () => config)
vi.stubGlobal('useProxiesStore', useProxiesStore)
vi.stubGlobal('useConnectionsStore', () => ({}))
vi.stubGlobal('useNodeRecommendationStore', () => ({
  recordTestResult: vi.fn(),
  recordBatchResults: vi.fn(),
}))

const entries = [
  ['default', 'https://ignored.example/204'],
  ['docker-registry', 'https://registry.example/v2/image/manifests/latest'],
  ['claude-test', 'https://claude.ai/'],
] as const

async function setup(
  testType: Proxy['testType'] = 'default',
  testUrl = dashboardUrl,
) {
  const url = config.resolveLatencyTestUrl(testUrl, testType)
  const node = (name: string) => ({
    name,
    type: 'Direct',
    now: '',
    history: [],
    extra: {
      [url]: { history: [{ time: '2026-12-03T00:00:00Z', delay: 26 }] },
    },
  })
  const response = {
    proxies: {
      parent: {
        name: 'parent',
        type: 'Selector',
        all: ['child', 'node-a'],
        now: 'child',
        testUrl,
        testType,
      },
      child: {
        name: 'child',
        type: 'Selector',
        all: ['node-a', 'node-b'],
        now: 'node-a',
      },
      'node-a': node('node-a'),
      'node-b': node('node-b'),
    },
  }
  api.fetchProxies.mockResolvedValue(response)
  api.groupTest.mockResolvedValue({ child: 73, 'node-a': 26 })
  api.request.mockImplementation((path, { searchParams }) => ({
    json: () =>
      api.groupTest(
        decodeURIComponent(path.split('/')[1]),
        searchParams.url,
        searchParams.timeout,
      ),
  }))
  const store = useProxiesStore()
  await store.fetchProxies()
  const view = useProxyNode(
    () => 'child',
    () => testUrl,
    () => 5000,
    {
      groupName: () => 'parent',
      testType: () => testType,
    },
  )
  return { store, view, response, url }
}

describe('nested group batch probe results', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it.each(entries)(
    'shows %s results after clicking a nested group row',
    async (type, testUrl) => {
      const { store, view, url } = await setup(type, testUrl)
      view.runLatencyTest()
      await vi.waitFor(() => expect(view.isTesting.value).toBe(false))
      expect(api.groupTest).toHaveBeenCalledWith('parent', url, 5000)
      expect(view.latency.value).toBe(73)
      expect(view.historyReversed.value.map(({ delay }) => delay)).toEqual([73])
      expect(store.getLatencyByName('node-a', url, type)).toBe(26)
    },
  )

  it.each(entries)(
    'shows %s results from the batch toolbar',
    async (type, testUrl) => {
      const { store, view, url } = await setup(type, testUrl)
      await useBatchLatencyTest().testGroupNodes('parent')
      expect(api.groupTest).toHaveBeenCalledWith('parent', url, 5000)
      expect(view.latency.value).toBe(73)
      expect(view.historyReversed.value.map(({ delay }) => delay)).toEqual([73])
      expect(store.getLatencyByName('node-a', url, type)).toBe(26)
    },
  )

  it.each(['row', 'toolbar'])(
    'discards a late %s result after the selection changes',
    async (entry) => {
      const { store, view, response, url } = await setup()
      let finish!: (results: Record<string, number>) => void
      api.groupTest.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve
        }),
      )
      const testing =
        entry === 'row'
          ? store.proxyGroupLatencyTest('parent')
          : useBatchLatencyTest().testGroupNodes('parent')
      response.proxies.child.now = 'node-b'
      await store.fetchProxies()
      finish({ child: 73, 'node-a': 26 })
      await testing
      expect(view.latency.value).toBe(0)
      expect(view.historyReversed.value).toEqual([])
      expect(store.getLatencyByName('node-b', url)).toBe(26)
    },
  )

  it('records a failed nested member omitted from a successful batch response', async () => {
    const { store, view } = await setup()
    await store.proxyGroupLatencyTest('parent')
    api.groupTest.mockResolvedValueOnce({ 'node-a': 26 })
    await store.proxyGroupLatencyTest('parent')
    expect(view.latency.value).toBe(0)
    expect(view.historyReversed.value.map(({ delay }) => delay)).toEqual([
      0, 73,
    ])
  })

  it('keeps a successful nested group result when the following refresh fails', async () => {
    const { store, view, url } = await setup()
    api.fetchProxies.mockRejectedValueOnce(new Error('Refresh failed'))
    await store.proxyGroupLatencyTest('parent')
    expect(view.latency.value).toBe(73)
    expect(view.historyReversed.value.map(({ delay }) => delay)).toEqual([73])
    expect(store.getLatencyByName('node-a', url)).toBe(26)
  })

  it.each([
    ['row', 504],
    ['row', 'transport'],
    ['toolbar', 504],
    ['toolbar', 'transport'],
  ] as const)(
    'handles a %s %s failure without overwriting the selected leaf',
    async (entry, failure) => {
      const { store, view, response, url } = await setup()
      response.proxies.parent.all = ['child']
      api.groupTest.mockResolvedValue({ child: 73 })
      await store.fetchProxies()
      const test = () =>
        entry === 'row'
          ? store.proxyGroupLatencyTest('parent')
          : useBatchLatencyTest().testGroupNodes('parent')
      await test()
      api.groupTest.mockRejectedValueOnce(
        failure === 504
          ? { response: { status: 504 } }
          : new Error('Connection lost'),
      )
      await test()
      expect(view.latency.value).toBe(failure === 504 ? 0 : 73)
      expect(view.historyReversed.value.map(({ delay }) => delay)).toEqual(
        failure === 504 ? [0, 73] : [73],
      )
      expect(store.getLatencyByName('node-a', url)).toBe(26)
    },
  )
})
