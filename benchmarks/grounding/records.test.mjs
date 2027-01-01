import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { mountGrounding } from '../../tests/helpers/grounding.js'
import { sourceBlocks } from '../../scripts/benchmark-source-references.mjs'

test('a provisional field does not conceal the later update or a known fact', async () => {
  const { home, service, baseId, search } = await mountGrounding()
  for (const [title, body] of [
    ['通知', '海滨公园朗读会报名费待确认，联系人林老师。'],
    ['补录', '海滨公园朗读会报名费已确认为十五元。'],
    ['别处', '春晖广场朗读会报名费为十元。'],
  ]) {
    const path = join(home, title + '.txt')
    await writeFile(path, body)
    await service.importFileFromPath(baseId, path)
  }
  const query = '海滨公园朗读会报名费多少？'
  const { text, hits, refs } = await search(query, 640, true)
  expect(text).toContain('有待确认的事项')
  expect(text).toContain('林老师')
  expect(text).toContain('十五元')
  expect(text).toContain('[补录.txt]')
  expect(text).not.toContain('对应信息')
  const blocks = sourceBlocks(text, hits, { service })
  expect(blocks).toHaveLength(hits.length)
  expect(blocks.every(b => b.short)).toBe(true)
  expect(refs).toHaveLength(hits.length)
  expect((await search(query, 640)).text).not.toContain('有待确认的事项')
})

test('imported plain records expose both current revisions and reopen each compact citation', async () => {
  const { home, service, baseId, search } = await mountGrounding()
  const load = async (file, body) => {
    const path = join(home, file)
    await writeFile(path, body)
    await service.importFileFromPath(baseId, path)
  }
  await load('ledger.txt', '清河码头的渡船登记号为 RV-514。值班员为金师傅。')
  await load('slip.txt', 'RV-541 渡船返航时间为十一点。')
  const query = '清河码头的渡船返航时间是几点？'
  const absent = await search(query, 256, true)
  expect(absent.text).toContain('未检索到同编号')
  expect(absent.text).not.toContain('十一点')
  expect((await search('清河码头的渡船值班员是谁？', 256, true)).text).toContain('金师傅')
  await load('manifest.txt', 'RV-514 渡船返航时间为下午三点。')
  for (const budget of [256, 640]) {
    const { text, refs, hits } = await search(query, budget, true)
    expect(text).toContain('下午三点')
    expect(text).not.toMatch(/十一点|未检索到同编号/u)
    const blocks = sourceBlocks(text, hits, { service })
    expect(blocks).toHaveLength(2)
    expect(refs).toHaveLength(2)
    for (const [i, b] of blocks.entries()) {
      expect(b.short).toBe(true)
      expect(b.hit.processingRevision).toBeTruthy()
      expect(refs[i]).toMatchObject({ revision: b.hit.processingRevision, chunkId: b.chunkId })
      expect(b.text).toContain(service.getSourceWindow(refs[i]).passage)
    }
  }
})
