import { expect, it, onTestFinished } from 'vitest'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { coverComparison } from '../src/knowledge/comparison.js'
import { containsStrictIdentifier, extractStrictIdentifiers, rankingIdentifiers } from '../src/knowledge/identifier.js'
import { rank } from '../src/knowledge/retrieval.js'
import { evidenceConstraint, sharesKeywords } from '../src/tool-knowledge/auto-retrieve-query.js'

function row(id: string, text: string, baseId = 'library') {
  return { id, text, docId: id, baseId, index: 0 }
}
function database(rows: ReturnType<typeof row>[]) {
  const db = new ChunkDatabase(':memory:')
  onTestFinished(() => db.close())
  db.putChunkBatch(rows)
  return db
}
const lexical = { mode: 'lexical' as const, topK: 2, threshold: 0, mmr: false, mmrLambda: 0 }

it('reserves strong identifier promotion for lookups and explicit literals in English prose', () => {
  expect(rankingIdentifiers('p53 protein')).toEqual([{ value: 'p53', kind: 'compound' }])
  expect(rankingIdentifiers('Does p53 affect the transcription of other genes?')).toEqual([])
  expect(rankingIdentifiers('Can we change `v2.4` by editing server_port now?').map(id => id.value))
    .toEqual(['v2.4', 'server_port'])
})

it('keeps the full model number ahead of many suffix and punctuation collisions before and after warmup', async () => {
  const rows = [
    row('private', 'HD-705 installation manual', 'private'),
    ...Array.from({ length: 300 }, (_, i) =>
      row(String(i), i % 2 ? 'HD-705A installation manual' : 'HD 705 installation manual')),
    row('target', '详细步骤'.repeat(100) + '型号HD-705的校准方法。'),
  ]
  const db = database(rows)
  for (const warm of [false, true]) {
    if (warm) await db.prepareWordIndex()
    for (const query of ['HD-705', 'HD-705 installation manual', 'HD-705 如何校准']) {
      expect(rank(query, rows.slice(1), lexical)[0]?.id).toBe('target')
      const result = await db.lexical(query, ['library'], 1)
      expect(result.hits.map(hit => hit.id)).toEqual(['target'])
      const filtered = await db.lexical(query, ['library'], 10, { excludeDocIds: ['target'] })
      expect(filtered.hits.every(hit => hit.id !== 'target' && hit.id !== 'private')).toBe(true)
    }
  }
})

it('can recover a second comparison subject outside the first candidate pool without losing the scope', async () => {
  const rows = [
    ...Array.from({ length: 80 }, (_, i) => row(String(i), '比较用量 平台一览 /v1/report/list 限额 每页返回多少条')),
    row('new', '文档'.repeat(500) + ' /v2/report/list 分页上限三十项。'),
    row('wrong', '/v2/report/listAll 每页返回九十条。'),
    row('hidden', '/v2/report/list', 'private'),
  ]
  const db = database(rows)
  const query = '比较 /v1/report/list 和 /v2/report/list ，两者每页分别返回多少条？'
  const { hits } = await db.lexical(query, ['library'], 2)
  expect(hits.map(hit => hit.text.match(/v\d\/report\/list\b/)?.[0]).sort()).toEqual(['v1/report/list', 'v2/report/list'])
  expect(hits[0].score).toBeGreaterThanOrEqual(hits[1].score)
  const filtered = await db.lexical(query, ['library'], 3, { excludeDocIds: ['new'] })
  expect(filtered.hits.some(hit => hit.id === 'new' || hit.id === 'hidden')).toBe(false)
})

it('preserves the first result while covering an explicit pair of Chinese subjects', () => {
  const hits = ['回收站记录', '回收站记录时间', '离线副本恢复'].map((text, i) =>
    ({ text, id: String(i), score: 0.9 - 0.1 * i }))
  const result = coverComparison('比较回收站记录和离线副本，分别保存多久？', hits, 2)
  expect(result.map(hit => hit.id)).toEqual(['0', '2'])
  expect(result[0]).toBe(hits[0])
  expect(coverComparison('回收站记录和离线副本', hits, 3)).toBe(hits)
})

it('recognizes setting boundaries in Han prose without treating initialisms as required settings', () => {
  expect(extractStrictIdentifiers('Examples e.g. HTML, i.e. source code in the U.S.A.')).toEqual([])
  expect(extractStrictIdentifiers('测得0.85秒是否超过限制？')).toEqual([])
  expect(extractStrictIdentifiers('只读版本 v1.2.0')).toEqual([{ kind: 'compound', value: 'v1.2.0' }])
  const [id] = extractStrictIdentifiers('字段client.cache_ttl的单位')
  expect(id.value).toBe('client.cache_ttl')
  expect(containsStrictIdentifier('服务端CLIENT.cache_ttl使用秒', id)).toBe(true)
  for (const other of ['client.cache_ttl_ms', 'other.client.cache_ttl', 'client.cache_ttl.seconds', 'old_client.cache_ttl']) {
    expect(containsStrictIdentifier(other, id)).toBe(false)
  }
})

it('preserves numbered fields while allowing hypothetical quantities in ordinary questions', () => {
  const [id] = extractStrictIdentifiers('传感器节点19的湿度均值')
  expect(id.value).toBe('节点19')
  expect(containsStrictIdentifier('节点19，湿度均值', id)).toBe(true)
  expect(containsStrictIdentifier('节点190，湿度均值', id)).toBe(false)
  expect(extractStrictIdentifiers('数值为19的情况下怎么办')).toEqual([])
  expect(evidenceConstraint('系统冲突时，协作者能把副本并回去吗？')('系统只能由原作者将冲突副本合并。')).toBe(true)
})

it('keeps automatic evidence sensitive to the requested topic, feature and duration', () => {
  expect(sharesKeywords('水稻育种的温度如何控制', '机器的温度控制器')).toBe(false)
  expect(sharesKeywords('水稻育种的温度如何控制', '水稻分蘖期的温度控制方法')).toBe(true)
  const feature = evidenceConstraint('款项审批系统支持哪些付款渠道？')
  expect(feature('系统审批流程已经升级')).toBe(false)
  expect(feature('付款渠道包括银行转账')).toBe(true)
  const duration = evidenceConstraint('款项审批通常要几天？')
  expect(duration('审批需要等待主管确认')).toBe(false)
  expect(duration('审批时限为四十八小时')).toBe(true)
  expect(evidenceConstraint('提前多少天发送通知？')('通知需在3个工作日前发出')).toBe(true)
})

it('checks quantitative evidence across units, table headers and spoken Chinese', () => {
  const length = evidenceConstraint('安装前延长线至少要多少厘米？')
  expect(length('延长线应为一点五米')).toBe(true)
  expect(length('延长线长为 1.5 m')).toBe(true)
  expect(length('| 电缆 | 长度（米） |\n| --- | --- |\n| 延长线 | 1.5 |')).toBe(true)
  expect(length('延长线质保 24 个月')).toBe(false)
  expect(evidenceConstraint('最多容纳几人？')('每次可容纳三十名访客')).toBe(true)
  expect(evidenceConstraint('最多备份几份？')('份数不限')).toBe(true)
  expect(evidenceConstraint('每小时能提交几次？')('每位访客每天可访问六小时')).toBe(false)
  expect(evidenceConstraint('最近几天早上几点运行？')('运行时间 08:15')).toBe(true)
  expect(evidenceConstraint('最近几天早上几点运行？')('运行两小时')).toBe(false)
  expect(evidenceConstraint('提前几天通知？')('通知流程有变')).toBe(false)
  expect(evidenceConstraint('最近几天有何变动？')('本周流程有变')).toBe(true)
  expect(evidenceConstraint('能给几点建议？')('应定期保养设备')).toBe(true)
  expect(evidenceConstraint('最佳选手排第几名？')('该选手排名第一')).toBe(true)
  expect(evidenceConstraint('几米长、几公斤重？')('重量 2 kg')).toBe(true)
  expect(evidenceConstraint('录制音频时应设置多少赫兹？')('推荐使用 44.1 kHz')).toBe(true)
  expect(evidenceConstraint('该照明设备需要多少瓦？')('光通量达到 800 lm')).toBe(false)
  expect(evidenceConstraint('实际消耗了百分之多少？')('耗电约三成')).toBe(true)
  expect(evidenceConstraint('要核查多少分钟？')('核查用时两刻钟')).toBe(true)
  expect(evidenceConstraint('总重超过多少千克得办理托运？')('重达20公斤时要托运')).toBe(true)
  expect(evidenceConstraint('入馆需要多少钱？')('免费开放')).toBe(true)
})
