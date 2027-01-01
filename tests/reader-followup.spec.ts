import { expect, it, vi } from 'vitest'
import { buildAutoRetrieveMessage } from '../src/tool-knowledge/auto-retrieve.js'
import { readerFollowup } from '../src/tool-knowledge/reader-followup.js'
import { mountGrounding } from './helpers/grounding.js'

const selection = 'The visitor pass KM-680 belongs to the QuietArchive exhibition.'
const question = '这个证件的入场通道在哪里？'
const quote = '> Ticket.pdf · 第 2 页，共 3 页\n> ' + selection
const prompt = question + '\n\n' + quote
const entry = '凭 KM-680 进入北区的入场通道。请随身携带护照。'

async function fixture() {
  const { service, baseId } = await mountGrounding()
  const other = await service.createBase({ name: 'QuietArchive' })
  const add = (title: string, content: string, base = baseId) => service.addTextDocument({ baseId: base, title, content })
  await add('Ticket.pdf', selection)
  const fact = await add('出入须知', entry)
  await add('旧版', 'KM-680 的入场通道已变更为南门。')
  await add('临时安排', 'KM-6801 的入场通道在西门。')
  await add('须知副本', 'KM-680 的入场通道在隔壁场馆。', other.id)
  await service.waitForIdle()
  const agent = { id: crypto.randomUUID(), inject() {} }
  const ask = (query = prompt, signal?: AbortSignal) => buildAutoRetrieveMessage(service, agent, query, signal)
  return { service, add, ask, other, fact, baseId }
}

it('separates multilingual native quotes from intentions in either order', () => {
  expect(readerFollowup(prompt)).toEqual({ title: 'Ticket.pdf', selected: selection, question })
  expect(readerFollowup('> My file.pdf · Page 3 of 5\r\n> Line one\r\n> Line two\r\n\r\nWhere?'))
    .toEqual({ title: 'My file.pdf', selected: 'Line one\nLine two', question: 'Where?' })
  expect(readerFollowup('Plain query')).toBeUndefined()
  expect(readerFollowup(quote)).toBeNull()
  expect(readerFollowup('> prior\n\n' + prompt)).toBeNull()
  expect(readerFollowup(prompt + '\n\n' + quote)).toBeNull()
  expect(readerFollowup(quote + '\n\n只根据引文回答日期。')).toBeNull()
  expect(readerFollowup('Only use this quote.\n\n' + quote)).toBeNull()
})

it('uses only the live companion, reopens its citation, and remembers only committed evidence', async () => {
  const { service, ask } = await fixture()
  const search = vi.spyOn(service, 'search')
  const result = await ask()
  expect(result?.message.content[0].text).toContain(entry)
  expect(result?.message.content[0].text).not.toContain(selection)
  const refs = result!.message.source.knowledgeSources!
  expect(refs.map(ref => ref.title)).toEqual(['出入须知'])
  expect(service.getSourceWindow(refs[0]).passage).toBe(entry)
  expect(result!.message.content[0].text.slice(refs[0].displayStart, refs[0].displayStart! + entry.length)).toBe(entry)
  expect(search).not.toHaveBeenCalled()
  expect(await ask(quote + '\n\n' + question)).toBeDefined()
  result!.commit()
  expect(await ask()).toBeUndefined()
})

it('fails closed on edited quotes, conflicting keys, cancellation, ambiguous titles and scoped-out documents', async () => {
  const { service, ask, add, other, baseId } = await fixture()
  expect(await ask(prompt.replace('visitor', 'staff'))).toBeUndefined()
  expect(await ask(prompt.replace('这个', 'KM-690 '))).toBeUndefined()
  expect(await ask(prompt, AbortSignal.abort())).toBeUndefined()
  await add('Ticket.pdf', selection, other.id)
  expect(await ask()).toBeUndefined()
  await service.setEnabledBaseIds([baseId])
  expect(await ask('QuietArchive ' + prompt)).toBeUndefined()
  expect(await ask()).toBeDefined()
  await service.setEnabledBaseIds(null)
  expect(await ask()).toBeUndefined()
})

it('invalidates SQLite postings and honors citation and invocation switches', async () => {
  const { service, ask, fact } = await fixture()
  await service.setConfig({ autoRetrieveCitation: false })
  const result = await ask()
  expect(result?.message.content[0].text).toContain(entry)
  expect(result?.message.source.knowledgeSources).toBeUndefined()
  await service.deleteDocuments([fact.id])
  expect(await ask()).toBeUndefined()
  await service.setConfig({ autoRetrieve: false })
  expect(await ask()).toBeUndefined()
})

it('retains related unselected text from the same source before weaker external matches', async () => {
  const { ask } = await fixture()
  const result = await ask('> 出入须知\n> 凭 KM-680 进入北区的入场通道。\n\n需要携带什么？')
  expect(result?.message.content[0].text).toContain('请随身携带护照。')
  expect(result?.message.source.knowledgeSources?.map(x => x.title)).toEqual(['出入须知'])
})

it('shows the adjacent linking fact and respects the one-block limit on supplements', async () => {
  const { ask, add, service } = await fixture()
  await add('工作单', '本月使用的保洁设备，合同编号为 FT-670。')
  await add('回访表', 'FT-670 的服务电话为 34567789。')
  const q = '> 工作单\n> 本月使用的保洁设备\n\n合同服务电话是多少？'
  const result = await ask(q)
  expect(result?.message.source.knowledgeSources?.map(x => x.title)).toEqual(['工作单', '回访表'])
  await service.setConfig({ autoRetrieveWeight: 1 })
  expect((await ask(q))?.message.source.knowledgeSources?.map(x => x.title)).toEqual(['工作单'])
  await service.setConfig({ autoRetrieveWeight: 0 })
  expect(await ask(q)).toBeUndefined()
})

it('follows names without vector calls, ignores a near title and rejects scope changes during lookup', async () => {
  const { add, ask, service, baseId } = await fixture()
  await add('Programme', 'The next reading group is studying Silver Maple Grove this month.')
  await add('Group timetable', 'Silver Maple Grove meets at the north desk every Friday.')
  await add('Separate group', 'The other study group meets at Silver Harbor on Tuesday.')
  const query = 'Which day?\n\n> Programme\n> Silver Maple Grove'
  const lookup = vi.spyOn(service, 'search')
  const response = await ask(query)
  expect(response?.message.source.knowledgeSources?.map(x => x.title)).toEqual(['Programme', 'Group timetable'])
  expect(lookup).toHaveBeenCalledWith(expect.objectContaining({ baseId, mode: 'lexical' }),
    expect.objectContaining({ rerank: 'skip', invocation: true, anchorsOnly: true, deadlineAt: expect.any(Number) }))
  lookup.mockRestore()
  const realSearch = service.search.bind(service)
  vi.spyOn(service, 'search').mockImplementationOnce(async (request, execution) => {
    const result = await realSearch(request, execution)
    await service.setEnabledBaseIds(null)
    return result
  })
  expect(await ask(query)).toBeUndefined()
})

it('does not assign a container measurement to the selected product', async () => {
  const { add, ask } = await fixture()
  await add('Dispatch', 'The replacement lens is item JO-620.')
  await add('Inventory', 'The box for JO-620 weighs 67 grams.')
  const result = await ask('> Dispatch\n> The replacement lens\n\nHow heavy is this item?')
  expect(result?.message.content[0].text).not.toContain('67 grams')
  expect(result?.message.source.knowledgeSources?.map(x => x.title)).toEqual(['Dispatch'])
})

it('round-trips only the displayed part of a long chunk, with the original UTF-16 offsets', async () => {
  const { add, ask, service } = await fixture()
  const passage = 'The garden walk begins by the footbridge. Bring an umbrella.'
  const content = 'Unrelated opening. ' + 'A long introduction. '.repeat(15) + passage + ' Extra notes. '.repeat(20)
  await add('Walking guide', content)
  const query = '> Walking guide\n> The garden walk begins by the footbridge.\n\nWhat should visitors bring?'
  const result = await ask(query)
  const ref = result!.message.source.knowledgeSources![0]
  const body = service.getSourceWindow(ref).passage
  expect(body).toContain(passage)
  expect(body).not.toContain('Unrelated opening')
  expect(result!.message.content[0].text).not.toContain('Unrelated opening')
  expect(content.slice(ref.start, ref.end)).toBe(body)
  result!.commit()
  expect(await ask(query)).toBeUndefined()
})

it('follows an explicit profile assignment once and keeps the intermediate citation', async () => {
  const { add, ask } = await fixture()
  await add('Guide', 'The wall sensor at Maple Hall has a dedicated configuration.')
  await add('Assignment', 'The wall sensor at Maple Hall uses the Linden profile.')
  await add('Profiles', 'Linden uses channel 12. The other profile uses channel 23.')
  await add('Other hall', 'The wall sensor at Maple Heights uses the Fern profile.')
  const result = await ask('Which channel is it on?\n\n> Guide\n> wall sensor at Maple Hall')
  expect(result?.message.source.knowledgeSources?.map(x => x.title)).toEqual(['Guide', 'Assignment', 'Profiles'])
  expect(result?.message.content[0].text).not.toContain('Fern')
})

it('keeps a rated peak out of an observation request when the measurement is missing', async () => {
  const { add, ask } = await fixture()
  await add('试验记录', '备用泵编号为 XS-719。流量测试尚未完成。')
  await add('产品标贴', 'XS-719 的标称流量为每分钟 48 升。')
  const quote = '> 试验记录\n> 备用泵编号为 XS-719'
  const result = await ask(quote + '\n\n实测流量是多少？')
  expect(result?.message.source.knowledgeSources?.map(x => x.title)).toEqual(['试验记录'])
  expect(result?.message.content[0].text).not.toContain('48')
  expect((await ask(quote + '\n\n标称流量是多少？'))?.message.content[0].text).toContain('48')
})

it('resolves bilingual labels and distinguishes swapped order suffixes', async () => {
  const { add, ask } = await fixture()
  await add('下单记录', '礼品单尾号 5472，寄往客户指定的地址。')
  await add('发货页', '尾号 5742，发往西城。')
  await add('Dispatch', 'Order ending 5472 was dispatched to Brighton.')
  await add('通道', '工作人员需要在北门刷卡入内。')
  await add('Badge guide', 'North gate (北门) accepts blue badges only.')
  const suffix = await ask('> 下单记录\n> 尾号 5472\n\n寄到哪里？')
  expect(suffix?.message.content[0].text).toContain('Brighton')
  expect(suffix?.message.content[0].text).not.toContain('西城')
  const gate = await ask('> 通道\n> 在北门刷卡\n\n卡片是什么颜色？')
  expect(gate?.message.content[0].text).toContain('blue badges')
})

it('selects a single matching record from a multilingual comparison sheet and reopens only that range', async () => {
  const { add, ask, service } = await fixture()
  await add('Kit', 'Take a spare JN-421 to the hall.')
  await add('目录', 'JN-412 要三节电池。JN-421 要两节电池。')
  const answer = await ask('How many batteries?\n\n> Kit\n> spare JN-421')
  const ref = answer?.message.source.knowledgeSources?.find(x => x.title === '目录')
  expect(ref).toBeDefined()
  expect(service.getSourceWindow(ref!).passage).toBe('JN-421 要两节电池。')
  expect(answer?.message.content[0].text).not.toContain('JN-412')
})

it('keeps an explicitly paired model but never walks to a third code', async () => {
  const { add, ask, service } = await fixture()
  await add('资产单', '大厅的主机型号是 AG-400。详情参见配件清单。')
  await add('Parts', 'AG-400 pairs with adapter SD-163. Controller serial: GT-823.')
  await add('Parts service', 'SD-163 uses board BR-876.')
  const result = await ask('> 资产单\n> 主机型号是 AG-400\n\n转接器的型号是什么？')
  const refs = result!.message.source.knowledgeSources!
  expect(refs.map(ref => ref.title)).toEqual(['Parts'])
  expect(service.getSourceWindow(refs[0]).passage).toBe('AG-400 pairs with adapter SD-163.')
  expect(result!.message.content[0].text).not.toMatch(/BR-876|GT-823/u)
})

it('matches the day across languages and prioritizes the printed alias', async () => {
  const { add, ask } = await fixture()
  await add('Tour', 'The guide calls the river walk 晚霞行. We signed up for the Tuesday slot.')
  await add('路线一', '晚霞行周二从古城门出发。')
  await add('路线二', '晚霞行周五从天桥出发。')
  const result = await ask('> Tour\n> river walk\n\nWhere do we start?')
  expect(result?.message.content[0].text).toContain('古城门')
  expect(result?.message.content[0].text).not.toContain('天桥')
})
