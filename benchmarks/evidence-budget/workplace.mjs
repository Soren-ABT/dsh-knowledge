// Synthetic internal records assembled independently, before the candidate run.
// Every label points to source wording. IDs, products and organizations are fictional.
const teams = ['财务共享', '产品设计', '交付运营', '客户支持', '采购', '项目管理', '企业服务', '数据治理', '供应商管理']
const topics = [
  '验收单上的经办人需与申请记录一致，纸质附件存放在项目档案下',
  '上周的两处错别字已经改正，后续交付时使用更新后的模板',
  '业务侧希望合并周会，轮值同事下次带上客户问题汇总',
  '行政组的临时席位已经还给园区，借用的显示器已登记',
  '工单出现两次相同回访，建议下周增加一个归并选项',
  '预算申请退回时抄送原提出人，重提后无须打印第二份附件',
  '行政助理按名单寄出纸质合同，留底的电子版已加水印',
  '业务演示录屏放到内部学习区，客户名称和人员信息均已隐藏',
  '资料归档后保留交接记录，待确认的项目暂时留在原文件夹',
  '已经收齐各城市的需求清单，后续会议按业务线介绍差异',
  '采购在合同签署前需要核对预算归属，实施成本另行说明',
]
function zhLog(first, length) {
  return Array.from({ length }, (_, n) => {
    const i = first + n
    return `议题 ${i}（${teams[i % teams.length]}）：${topics[i % topics.length]}。`
  }).join('\n')
}
const desks = ['Support', 'Revenue', 'Sales', 'Billing', 'Quality', 'Delivery', 'Design', 'Accounts']
const actions = [
  'Waiting for the regional office to confirm the list of people attending the workshop.',
  'Attached a screenshot of the summary view. Exported reports have a separate work item.',
  'The implementation partner has the signed copy. File it with the account history.',
  'The new draft is ready for comment. Update the release summary before sending the invitation.',
  'Move the rehearsal to a larger room. The field team plans to join by phone.',
  'Only one of the two tickets was closed. Close the duplicate and link back to the original.',
  'Remove customer examples from the recorded session before publishing the training notes.',
  'Unassigned requests will be reviewed at the next planning session. No extra seats were requested.',
  'Confirm that the remaining issues are listed in the handoff checklist before sending the minutes.',
  'Review the order of the tabs with the workflow lead. Existing shortcuts should continue to work.',
  'The attached design still shows last quarter’s wording. Please send a fresh copy to the account owner.',
  'The pilot group has returned the survey. A few employees asked for more time to practice.',
  'Copy the contract administrator on the final approval. The customer has accepted the revised wording.',
]
function queue(first, length) {
  return Array.from({ length }, (_, n) => {
    const i = first + n
    return `Request ${i} · ${desks[i % desks.length]} · ${actions[i % actions.length]}`
  }).join('\n')
}

export const documents = {
  change: ['榕桥开票台发布例会（签发）',
    '# 变更委员会 / 第 23 期\n' + zhLog(90, 22) +
    '\n榕桥开票台切换安排。原计划本周六晚上九点只读，各分部提出异议。讨论后采纳税务组的新窗口。' +
    '最终确认周日 04:20 停止写入，05:05 恢复开票。已经提交的红字单据照常审核。\n' + zhLog(131, 28)],
  oldChange: ['榕桥开票台变更申请（会前草案）',
    '榕桥开票台只读窗口拟设在周六 21:00 至 21:45。恢复开票前由当班专员核对状态。此申请尚未签发。'],
  salesChange: ['榕桥报价台发布例会（签发）',
    '榕桥报价台停止写入时间定为周日 03:30，04:10 恢复报价。开票台与报价台独立切换。'],

  retry: ['Courier desktop / delayed sync',
    '## From the support room\nSome sites see a delayed sync notification when staff rotate desks. ' +
    'The badge disappears after the local queue drains.\n\n## Queue stuck after reconnect\n' +
    'For Courier Desktop 6.4, alert QX-409 on reconnect means the job is already accepted. ' +
    'Do not choose Resend. Select Refresh receipt in the Activity pane. If the badge is still there after a minute, capture a screen recording.'],
  retryOld: ['Courier Desktop 6.3 support notes',
    'In Courier Desktop 6.3 use Resend when alert QX-409 appears on reconnect. This note is archived and applies only to the retired client.'],
  retryAlt: ['Courier mobile / alerts',
    'Courier Mobile 6.4 returns QX-409A if the receiving branch is offline. Tap Retry later to close the message.'],

  rail: ['青沚驻场组', '出差人员优先乘高铁二等座。末班车无票且次日须到岗的，凭站内无票截图可改乘一等座。' +
    '无需另走特批，超出二等座的部分从项目交通费列支。'],
  rail2: ['青沚销售组', '出差人员优先乘高铁二等座，末班车无票须先取得总监在系统中的书面特批。没有特批时按二等座报销。'],
  rail3: ['公司差旅指引', '高铁票按二等座标准报销。驻场项目另有出行补充协议的，先看所在组的协议。'],

  vendor: ['Braided cable pilot / sourcing minutes',
    'After a second review of samples, Procurement approved Westport Loom for the braided cable pilot. ' +
    'The vendor master still lists the former company name. Use supplier reference SUP-6851 when raising the purchase order.'],
  master: ['Vendor master / engineering supplies',
    'Engineering supplies, approved payment terms. Month end counts from receipt of a valid invoice.\n\n' +
    '| Supplier reference | Ledger name | Terms |\n|---|---|---|\n| SUP-6850 | Hart Metals | Net 14 |\n' +
    '| SUP-6851 | Mossbank Textiles | Net 45 after month end |\n| SUP-6852 | Calyx Parts | Prepaid |'],
  vendorOld: ['Braided cable pilot / shortlist',
    'The initial shortlist for the braided cable pilot was Hart Metals and Calyx Parts. Request supplier payment terms before making an offer.'],

  intern: ['入职服务台交接手册',
    '## 试用与转正\n正式员工转正后主管在人才系统发起流程。\n\n## 实习生提前结束实习\n' +
    '请先核实卡片是否归还。入职服务台只负责接单，离岗日期和最后出勤日期可能不同。\n' +
    zhLog(232, 12) + '\n实习生提前离岗的工资核算要看实际出勤。共享表只接受“最后打卡日”这一列，' +
    '审批完毕后运营伙伴会发回凭证。\n' + zhLog(262, 9)],
  intern2: ['实习生离岗问答', '实习生提前结束实习要通知谁？请提前通知带教老师和入职服务台。离岗日期由人事助理登记，工资核算由共享中心负责。'],

  vault: ['Canvas sandbox approval',
    'Canvas sandbox access for external designers is temporary. A missing supervisor in the directory is common for part-time contractors. ' +
    'Open a request under Partner access and name the internal sponsor as approver. No new employee profile is needed.'],
  vault2: ['Canvas production approval',
    'For Canvas production access, the supervisor listed in the employee directory must approve the request. Contractors need a new employee profile.'],
  vault3: ['Partner access FAQ',
    'Use the project delivery code for a partner access request. Contractor records do not appear in the staff directory by default.'],

  restore: ['镜屿连续性演练记录',
    '## 验收口径\n指标从告警时间起算，等待值班员确认的时长计入恢复时间。' +
    '\n\n## 镜屿检索集群 / 实测\n- RTO：1 小时 16 分\n- RPO：7 分 40 秒\n- 数据校验：抽查 1200 条，无差异。' +
    '\n\n## 镜屿离线数仓 / 实测\n- RTO：2 小时 33 分\n- RPO：20 分 10 秒\n- 数据校验：全量一致。'],
  restoreTarget: ['镜屿检索集群恢复指标', '镜屿检索集群演练目标为 RTO 不超过 90 分钟，RPO 不超过 10 分钟。实测结果以演练记录为准。'],

  roster: ['Reed customer desk calendar',
    '## Overnight coverage\nReed escalations normally move to the Dublin desk at 18:00 UTC. ' +
    'The customer desk calendar follows the customer’s holiday list.\n' + queue(210, 13) +
    '\n## Year-end exception\nOn 31 December only, the Reed escalation handoff moves to 16:30 UTC. ' +
    'The receiving desk is Halifax until the next business day.\n' + queue(301, 14)],
  roster2: ['Reed escalation handoff / usual rotation',
    'Dublin receives Reed escalations at 18:00 UTC each weekday. Consult the customer desk calendar for holiday exceptions.'],

  csv: ['梧桐薪资导入验收',
    '## 复测记录\n梧桐薪资上传 CSV 后，员工编号前导零丢失。查明是自动识别列类型造成，换用 UTF-8 编码没有改善。' +
    '在字段映射页面给 employee_no 指定 Text，关闭“推断数字类型”。不必改源文件。\n\n' +
    '## 金额列\n工资金额统一保留两位小数，禁止上传千分位分隔符。'],
  csv2: ['梧桐薪资编码修复', 'CSV 导入后员工姓名乱码时，将源文件另存为 UTF-8 编码并重新上传。员工编号错误请看验收记录。'],

  rebates: ['North Line service credit addendum',
    'North Line customers can claim a service credit after an outage. ' +
    'Credit applies to the recurring platform charge only. One-time setup and shipping remain payable in full. ' +
    'Apply the credit to the following invoice after Finance signs off.'],
  rebates2: ['North Line service credit negotiation',
    'The customer asked for a credit covering setup, shipping and platform charges. Legal teams have not agreed to this proposal.'],

  pack: ['漪舟质检作业卡',
    '首件需由工艺组签字，抽检样本另行存放。漪舟手持终端跌落试验后的缝隙判定如下。' +
    '实测值不大于 0.35 mm 时准予入库，超过该值转返修。判定时使用未四舍五入的原始读数。'],
  pack2: ['漪舟便携底座作业卡',
    '漪舟便携底座跌落试验后的缝隙必须小于 0.35 mm。等于该值也需转返修。'],

  renewal: ['Maproom renewals / countersigned terms',
    'The Maproom subscription renews on the first day of each quarter.\n' + queue(405, 18) +
    '\nThe parties clarified the cancellation window in an amendment. Written notice must arrive at least 21 calendar days before renewal. ' +
    'The day the notice arrives counts as day one. Keep the confirmation email with the agreement.\n' + queue(480, 16)],
  renewal2: ['Maproom sales FAQ', 'For planning purposes allow a month to cancel a subscription. The signed terms specify the formal notice window.'],

  merge: ['澄野发票校验工单',
    '本周大部分报错都发生在批量校验环节。\n' + zhLog(431, 19) +
    '\n澄野发票校验提示“重复明细”时先看两行税率是否相同。若税率不同，保留两行并补上行项目序号。' +
    '若税率相同，合并数量后重新校验。新规则已同步到共享中心。\n' + zhLog(474, 16)],
  merge2: ['澄野发票校验常见误区', '重复明细不一定是同一张发票。两行税率不一样时，请核对原始凭证，不要直接删除。'],

  usage: ['Dockyard usage accounting',
    '## Billable workspaces\nA workspace is active once at least one owner has published a page. ' +
    'Dockyard counts distinct active workspaces at midnight on the final day of the billing cycle. ' +
    'Daily snapshots in the dashboard are diagnostic and do not determine the invoice.'],
  usage2: ['Dockyard usage analytics', 'The dashboard reports an average over daily snapshots of active workspaces. Billing uses its own accounting rules.'],

  survey: ['岩兰回访小组',
    '客户回访录音由班长抽听。遇到客户明确拒绝二次联系，请把处理结果记为“谢绝回拨”，' +
    '不得使用“无人接听”，也不再进入自动排期。'],
  survey2: ['岩兰售后专席',
    '客户拒绝二次联系时将工单关闭，结案原因选“用户主动终止”。售后专席无需录制回访音频。'],

  insurer: ['Oriole Freight',
    'Damaged cartons must be photographed before the driver leaves. Send the damage report to claims@parcel-desk.invalid ' +
    'and include the signed waybill. No photos of the contents are needed.'],
  insurer2: ['Oriole Wholesale',
    'Send a damage report and the signed waybill to the wholesale account manager. Photograph damaged cartons before moving them.'],

  noise1: ['运营中心月度纪要', zhLog(555, 58)],
  noise2: ['客户项目归档检查', zhLog(620, 55)],
  noise3: ['Quarterly implementation review', queue(600, 38)],
  noise4: ['Training and adoption backlog', queue(670, 41)],
}

export const titleRequired = ['zh03', 'zh08', 'en08']
export const questions = [
  ['zh01', '按签发的例会纪要，榕桥开票台最终什么时候停写、什么时候恢复开票？',
    [['change', '周日 04:20 停止写入'], ['change', '05:05 恢复开票']]],
  ['en01', 'Courier Desktop 6.4 gave me QX-409 on reconnect. Should I resend, and what should I select?',
    [['retry', 'Do not choose Resend'], ['retry', 'Refresh receipt in the Activity pane']]],
  ['zh02', '实习生提前离岗，工资核算用的共享表要填哪个日期字段？', [['intern', '“最后打卡日”这一列']]],
  ['en02', 'For the braided cable pilot, which supplier reference was approved and what are its payment terms in the vendor master?',
    [['vendor', 'supplier reference SUP-6851'], ['master', 'Net 45 after month end']]],
  ['zh03', '青沚驻场组遇到末班高铁二等座无票又要次日到岗的情况，改买一等座需要什么证明，要走特批吗？',
    [['rail', '凭站内无票截图'], ['rail', '无需另走特批']]],
  ['en03', 'How can an external designer with no supervisor listed get into the Canvas sandbox? Which request type and approver should they use?',
    [['vault', 'under Partner access'], ['vault', 'internal sponsor as approver']]],
  ['zh04', '镜屿检索集群这次演练实测的 RTO、RPO 分别是多少？请别用目标值。', [['restore', '1 小时 16 分'], ['restore', '7 分 40 秒']]],
  ['en04', 'On 31 December, what time does the Reed escalation handoff happen and which desk takes over?',
    [['roster', '16:30 UTC'], ['roster', 'receiving desk is Halifax']]],
  ['zh05', '梧桐薪资上传 CSV 以后工号前面的零没了，字段映射该怎么设？',
    [['csv', 'employee_no 指定 Text'], ['csv', '关闭“推断数字类型”']]],
  ['en05', 'Under the North Line addendum, does the outage credit cover setup and shipping or just part of the invoice?',
    [['rebates', 'recurring platform charge only'], ['rebates', 'shipping remain payable in full']]],
  ['zh06', '漪舟手持终端跌落试验后缝隙刚好是 0.35 mm，能入库吗？', [['pack', '不大于 0.35 mm 时准予入库']]],
  ['en06', 'What cancellation notice period did we sign for Maproom renewals? Is the day notice arrives included?',
    [['renewal', 'at least 21 calendar days'], ['renewal', 'arrives counts as day one']]],
  ['zh07', '澄野发票校验遇到“重复明细”，但两行税率不同，这种情况怎么处理？', [['merge', '保留两行并补上行项目序号']]],
  ['en07', 'Does Dockyard invoice us for the average daily count of active workspaces or measure it at a particular point?',
    [['usage', 'midnight on the final day of the billing cycle']]],
  ['zh08', '岩兰回访小组碰到明确拒绝二次联系的客户，结果选哪一项？', [['survey', '记为“谢绝回拨”']]],
  ['en08', 'Where do I send an Oriole Freight damage report and which document do I attach?',
    [['insurer', 'claims@parcel-desk.invalid'], ['insurer', 'include the signed waybill']]],
  ['absent-zh1', '梧桐薪资的 CSV 一次最多能导入多少行？', []],
  ['absent-en1', 'Where does Courier Desktop show alert QX-490 after a reconnect?', []],
  ['absent-zh2', '漪舟手持终端跌落试验是从多少米高的地方落下的？', []],
  ['absent-en2', 'How many guest seats does the Maproom subscription include?', []],
  ['absent-zh3', '青沚驻场组住宿的每晚报销上限是多少元？', []],
  ['absent-en3', 'Which insurance provider handles losses for the Orchard robotics team?', []],
  ['absent-zh4', '镜屿检索集群演练实测的峰值吞吐量是多少？', []],
]
