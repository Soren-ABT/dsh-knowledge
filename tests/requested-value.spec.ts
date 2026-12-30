import { describe, expect, it } from 'vitest'
import { requestedValue } from '../src/tool-knowledge/requested-value.js'

describe('automatic evidence for concrete values', () => {
  it.each([
    ['材料复核组的邮箱是什么？', '材料复核组的电话是 021-5555-1234。', '请发送至 case@example.org。'],
    ['值班处联系电话是多少？', '值班处接待时间为工作日 8:30。', '联系值班处请拨打 12345。'],
    ['该查询系统的网址是什么？', '查询系统需要预约。', '访问 https://lookup.example.org 查询。'],
    ['补办卡片要付多少？', '补办卡片每人限一次。', '补办卡片免费。'],
    ['春季设备租用费率是多少？', '设备租用不超过三小时。', '| 设备 | 45元 |'],
    ['费用报销的比例是多少？', '每笔费用报销不得超过100元。', '报销比例按百分之七十执行。'],
    ['访客团最多可以进几个人？', '访客团应在九点到场。', '访客团最多可进十二人。'],
    ['审批需要多久？', '审批由专人负责。', '审批通常需要五个工作日。'],
    ['新的服务协议哪天生效？', '服务协议须由经理签署。', '服务协议于四月三日生效。'],
    ['工作台关机时间是几点？', '工作台每两周检修。', '工作台每日 17:00 关机。'],
    ['每份合同可修改几次？', '合同超过两页需要签注。', '每份合同可以修改三次。'],
    ['存储容量是多少 GB？', '存储设备功率为 18 W。', '存储容量为 1 TB。'],
    ['冷冻室温度是多少度？', '冷冻室能耗低于一千瓦时。', '冷冻室设置为零下十八摄氏度。'],
  ])('checks the requested value for %s', (question, negative, positive) => {
    const accepts = requestedValue(question)
    expect(accepts?.(negative)).toBe(false)
    expect(accepts?.(positive)).toBe(true)
  })

  it('does not borrow a value from another service, variant or direction', () => {
    expect(requestedValue('给艺术项目评审组发材料用哪个邮箱？')?.(
      '艺术项目评审组收到材料后会确认。场馆维修部门使用 repair@example.org。')).toBe(false)
    expect(requestedValue('乙型机的存储是多少 GB？')?.(
      '甲型机的存储为 128 GB，乙型机仍在测试。')).toBe(false)
    expect(requestedValue('图书室几点关门？')?.(
      '图书室 08:00 开门，关门由值班老师负责。')).toBe(false)
    expect(requestedValue('图书室几点关门？')?.('图书室 08:00–18:00，节假日提前关门。')).toBe(true)
  })

  it('allows a denial and skips ambiguous requests for procedures or multiple attributes', () => {
    expect(requestedValue('申请窗口的电话号码是多少？')?.('窗口不提供电话咨询。')).toBe(true)
    for (const q of ['怎么修改我的联系电话？', '申请和复核分别要等多久？', '邮箱是什么？电话是多少？']) {
      expect(requestedValue(q)).toBeUndefined()
    }
  })
})
