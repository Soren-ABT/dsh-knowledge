// Fictional records. Use the same generated text and labels for all builds.
const zhActions = [
  '工作人员逐项检查交接表并补录装箱照片', '管理员对照纸质清单核验归档状态',
  '值班员把故障标签移交给设备小组', '项目人员在例会上确认下周轮班安排',
  '现场助理把缺失的封条交由主管复核', '技术员在本批次记录末尾签名',
]
const zhPlaces = ['仓储间', '西门', '机房', '值班室', '东门', '分站', '办公室']
const enActions = [
  'the archivist confirmed that all forms were filed', 'the supervisor checked the seals on the box',
  'a technician reviewed the handover notes', 'the coordinator attached a copy of the inspection form',
  'the operator verified the logbook against the manifest', 'two people signed the maintenance sheet',
]
const enPlaces = ['west office', 'central desk', 'south wing', 'east gate', 'lobby', 'front desk', 'parking lot']
function zh(start, length) {
  return Array.from({ length }, (_, i) => {
    const j = start + i
    return `第${j}批在${zhPlaces[j % 7]}交接，${zhActions[j % 6]}。`
  }).join('')
}
function en(start, length) {
  return Array.from({ length }, (_, i) => {
    const j = start + i
    return `During shift ${j} at the ${enPlaces[j % 7]}, ${enActions[j % 6]}. `
  }).join('')
}

const bulletin = '远帆计划月度补贴依照出差地点和统计周期核算。各站必须使用同一份核验表，' +
  '由站长和财务专员分别签字，月底统一提交。票据复印件只用于复核，原件另交财务入库。'
const memo = 'The Briar archive policy covers nightly transfers from all field offices. ' +
  'A copy of the transfer ledger must be included with the delivery. Questions go to the records office. '

export const documents = {
  // The only answer occurs after a lengthy log or after an earlier, less specific mention.
  shoal: ['浅滩工程末次验收',
    '浅滩工程验收时先做外观检查，随后登记设备。' + zh(11, 29) + '浅滩工程的验收负责人是顾延青，委托记录另附。'],
  zebra: ['斑马仓库交接单',
    '斑马仓库日常调拨清单。' + zh(200, 47) + '斑马仓库紧急调拨的截止时间是每周四17:35，逾期顺延。'],
  dune: ['Dune turbine log', 'Routine work on Dune turbines. ' + en(71, 28) +
    'The Dune turbine inspection interval is 17 calendar days after commissioning.'],
  summit: ['Summit outage report', 'Summit outage investigation, preliminary findings. ' + en(111, 55) +
    'The Summit outage was caused by a cracked ceramic insulator in the north yard.'],

  // An older or suffix-confusable record differs in one material detail.
  relay: ['青藤继电器定稿', '青藤继电器 AT-56 量产版本的复位延时为 3.75 秒。再次复位前须确认指示灯熄灭。'],
  relayDraft: ['青藤继电器样机', '青藤继电器 AT-56B 样机版本的复位延时为 7.50 秒。再次复位前须确认指示灯熄灭。'],
  kit: ['设备打包说明', '## 修订版\n南苑器材包修订版的额定载荷为 22.6 千克，附带防水套。'],
  kitOld: ['设备打包说明存档', '## 初版\n南苑器材包初版的额定载荷为 19.4 千克，附带防水套。'],
  lyra: ['Lyra export matrix', 'On Lyra NX-32, the default export format is Parquet with Snappy compression.'],
  lyraAlt: ['Lyra export matrix appendix', 'On Lyra NX-320, the default export format is CSV with gzip compression.'],
  permit: ['Hawthorn permit policy', 'Starting in 2026 the Hawthorn visitor permit fee is 38 credits per person. Hats are required.'],
  permitOld: ['Hawthorn permit archive', 'During 2025 the Hawthorn visitor permit fee was 29 credits per person. Hats are required.'],

  // Both clauses matter. Some occur in different sections, some in a single long block.
  coral: ['珊瑚展厅导览', '珊瑚展厅预约入口设在松林路北门。' + zh(420, 23) + '珊瑚展厅退票窗口设在南侧玻璃廊。'],
  creek: ['溪岸观测手册', '## 溪岸水温\n溪岸水温采样间隔为 43 分钟。\n\n## 溪岸水位\n溪岸水位采样间隔为 11 分钟。'],
  orbit: ['Orbit duty desk', 'The Orbit duty desk opens at 06:45 local time. ' + en(501, 19) +
    'The Orbit duty desk closes at 21:15 local time.'],
  ferry: ['Aspen ferry tariffs', '## Crossing\nThe Aspen ferry adult fare is 14 coins each way.\n\n' +
    '## Extras\nThe Aspen ferry bicycle surcharge is 6 coins per crossing.'],

  // Pairs require two distinct source labels. The confusable code shares a prefix.
  vane: ['山风一号参数', '山风一号 VX-17 的巡航速度为 63 公里每小时，空载测定。'],
  vaneNew: ['山风二号参数', '山风二号 VX-18 的巡航速度为 79 公里每小时，空载测定。'],
  van: ['山风货运型参数', '山风货运型 VX-180 的巡航速度为 58 公里每小时，空载测定。'],
  coast: ['海岸站船期', '海岸站的末班船发船时间为 19:40，节假日照常。'],
  lake: ['湖畔站船期', '湖畔站的末班船发船时间为 20:25，节假日照常。'],
  fir: ['Fir speaker specification', 'The Fir FD-83 loudspeaker has a rated output of 120 watts.'],
  elm: ['Elm speaker specification', 'The Elm FD-84 loudspeaker has a rated output of 155 watts.'],
  cobalt: ['Cobalt return policy', 'Cobalt accepts returns within 46 business days of dispatch. Unused items only.'],
  umber: ['Umber return policy', 'Umber accepts returns within 23 business days of dispatch. Unused items only.'],

  // Copies share boilerplate but differ in the one clause being requested.
  spring: ['远帆计划春季通知', bulletin + '春季远帆计划月度补贴上限为 518 元。'],
  autumn: ['远帆计划秋季通知', bulletin + '秋季远帆计划月度补贴上限为 762 元。'],
  winter: ['远帆计划冬季通知', bulletin + '冬季远帆计划月度补贴上限为 690 元。'],
  local: ['Briar archive on site', memo + 'The Briar local archive retention period is 93 days.'],
  remote: ['Briar archive off site', memo + 'The Briar remote archive retention period is 276 days.'],
  backup: ['Briar archive snapshots', memo + 'The Briar snapshot retention period is 31 days.'],

  // Lookups, table rows and a multi-window document that repeats its topic.
  slate: ['蓝岩仪器说明', '蓝岩仪器采集异常处理。\n\n| 状态码 | 处置 |\n|---|---|\n| BR-71 | 检查接地线 |\n' +
    '| BR-72 | 更换光纤跳线 |\n| BR-73 | 关闭照明 |'],
  oat: ['燕麦检验规程', Array.from({ length: 7 }, (_, i) =>
    '燕麦检验的封样记录由试验人员保管。' + zh(720 + i * 24, 24) +
    (i === 4 ? '燕麦检验的封样容器必须采用棕色硼硅玻璃瓶。' : '')).join('\n\n')],
  iris: ['Iris transport schedule', '| Route | Transfer station |\n|---|---|\n| IR-81 | Seabird Quay |\n' +
    '| IR-82 | Orchard Street |\n| IR-83 | Quartz Hospital |'],
  drake: ['Drake checklist', Array.from({ length: 6 }, (_, i) =>
    'Drake intake inspection notes for each office. ' + en(900 + 25 * i, 25) +
    (i === 3 ? 'The Drake intake inspection requires a stamped orange manifest for bulk goods.' : '')).join('\n\n')],
}

// [id, question, [[document key, verbatim answer], ...]]
export const questions = [
  ['tail-zh-1', '浅滩工程的验收负责人是谁？', [['shoal', '验收负责人是顾延青']]],
  ['tail-zh-2', '斑马仓库紧急调拨的截止时间是几点？', [['zebra', '每周四17:35']]],
  ['tail-en-1', 'What is the Dune turbine inspection interval?', [['dune', '17 calendar days']]],
  ['tail-en-2', 'What caused the Summit outage?', [['summit', 'a cracked ceramic insulator']]],
  ['version-zh-1', '青藤继电器 AT-56 的复位延时是多少秒？', [['relay', '复位延时为 3.75 秒']]],
  ['version-zh-2', '南苑器材包修订版的额定载荷为多少千克？', [['kit', '额定载荷为 22.6 千克']]],
  ['version-en-1', 'Which default export format does Lyra NX-32 use?', [['lyra', 'Parquet with Snappy compression']]],
  ['version-en-2', 'What is the 2026 Hawthorn visitor permit fee?', [['permit', '38 credits per person']]],
  ['split-zh-1', '珊瑚展厅的预约入口和退票窗口分别在哪里？', [['coral', '松林路北门'], ['coral', '南侧玻璃廊']]],
  ['split-zh-2', '溪岸水温和水位的采样间隔各是多少分钟？', [['creek', '采样间隔为 43 分钟'], ['creek', '采样间隔为 11 分钟']]],
  ['split-en-1', 'When does the Orbit duty desk open and close?', [['orbit', '06:45 local time'], ['orbit', '21:15 local time']]],
  ['split-en-2', 'What are the Aspen ferry adult fare and bicycle surcharge?', [['ferry', '14 coins each way'], ['ferry', '6 coins per crossing']]],
  ['pair-zh-1', '比较山风 VX-17 和 VX-18 的巡航速度。', [['vane', '63 公里每小时'], ['vaneNew', '79 公里每小时']]],
  ['pair-zh-2', '海岸站和湖畔站的末班船发船时间分别是几点？', [['coast', '时间为 19:40'], ['lake', '时间为 20:25']]],
  ['pair-en-1', 'Compare the rated output of FD-83 and FD-84 loudspeakers.', [['fir', 'output of 120 watts'], ['elm', 'output of 155 watts']]],
  ['pair-en-2', 'Compare Cobalt and Umber returns deadlines.', [['cobalt', '46 business days'], ['umber', '23 business days']]],
  ['copy-zh-1', '春季远帆计划月度补贴上限是多少元？', [['spring', '上限为 518 元']]],
  ['copy-zh-2', '远帆计划秋季和冬季的月度补贴上限各是多少？', [['autumn', '上限为 762 元'], ['winter', '上限为 690 元']]],
  ['copy-en-1', 'What is the Briar remote archive retention period?', [['remote', 'period is 276 days']]],
  ['copy-en-2', 'Compare Briar local archive and snapshot retention periods.', [['local', 'period is 93 days'], ['backup', 'period is 31 days']]],
  ['lookup-zh-1', '蓝岩仪器状态码 BR-72 怎么处置？', [['slate', 'BR-72 | 更换光纤跳线']]],
  ['lookup-zh-2', '燕麦检验的封样容器必须采用什么材质？', [['oat', '棕色硼硅玻璃瓶']]],
  ['lookup-en-1', 'What is the transfer station for Iris route IR-82?', [['iris', 'IR-82 | Orchard Street']]],
  ['lookup-en-2', 'What does the Drake intake inspection require for bulk goods?', [['drake', 'a stamped orange manifest']]],
  ['absent-zh-1', '青藤继电器 AT-57 的复位延时是多少秒？', []],
  ['absent-zh-2', '斑马仓库紧急调拨的运费是多少元？', []],
  ['absent-zh-3', '远帆计划夏季的月度补贴上限是多少？', []],
  ['absent-en-1', 'Which default export format does Lyra NX-33 use?', []],
  ['absent-en-2', 'What is the transfer station for Iris route IR-84?', []],
  ['absent-en-3', 'What is the Briar archive subscription price?', []],
]
