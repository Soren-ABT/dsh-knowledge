// Separate records, held back for the first run and now used for regression.
// Variable-length routine archive material surrounds the actual decisions.
function audit(first, n) {
  const lines = [
    '场地告示改贴在签到台后方，散场后取回，发现缺损应当场登记。',
    '横幅和临时展牌使用同一份领用表，收回后按尺寸装箱。',
    '志愿者签到后在分组名单上标明去向，换班前完成交接。',
    '根据现场申请补印了纸质地图，余下的资料交回服务台。',
    '柜中旧表按页码重新整理，缺少照片的记录已经单独列出。',
    '值班人员清点可重复使用的胸牌，作废名单附在本页背面。',
    '雨具放回灰色储物格，闭馆前由后勤统一检查。',
    '撤下的展板交设计组保存，底座在下次布展时继续使用。',
  ]
  return Array.from({ length: n }, (_, i) =>
    `附记${first+i}：${lines[(first + i) % lines.length]}`).join('')
}
function ledger(first, n) {
  const lines = [
    'The venue returned a signed checklist. The sponsor requested a smaller display for the next visit.',
    'The map legend was revised to match the new aisle names. Spare copies went to the local office.',
    'The volunteer coordinator counted spare badges and returned the folding tables to the store.',
    'The clerk recorded the remaining stock in the paper ledger and sent a scan to the registrar.',
    'Several boxes arrived with torn labels. Photographs of the damaged cartons are on file.',
    'A request for an extra projector was withdrawn after the workshop moved to a smaller room.',
    'The custodian inspected the equipment and put the wheeled stands in the locked cabinet.',
    'The visitors returned all audio guides. The welcome desk closed after the final tour.',
  ]
  return Array.from({ length: n }, (_, i) =>
    `Entry ${first + i}. ${lines[(first + i) % lines.length]} `).join('')
}
const branches = ['城西', '林荫', '长廊', '汇川', '滨河', '南坡', '琉璃', '五角', '新街', '锦里', '花园', '明湖']
const groups = ['Copper', 'Maple', 'Saffron', 'Fern', 'Heron', 'Brass', 'Drift', 'Beryl', 'Opal', 'Pine', 'Glass', 'Lime']
const rates = branches.map((name, i) =>
  `| ${name}分馆 | ${(i % 5) + 1}楼 | ${13 + i * 7} 元 | ${80 + i * 11} 元 |`).join('\n')
const slots = groups.map((name, i) =>
  `| ${name} | ${8 + i}:05 | ${8 + i}:35 | Bay ${i+1} |`).join('\n')

export const documents = {
  // In the first four records only the title names the subject.
  zhall: ['北埠剧社', '本季搬至西区排练。舞台灯具暂存旧楼，借用时登记编号。借用服装的押金是每套 135 元，现金退还。'],
  zhall2: ['西埠剧社', '本季继续在旧楼排练。借用服装的押金是每套 95 元，现金退还。场地另行申请。'],
  zroom: ['芦汀阅览室', '复印机和订书机只限室内使用。雨天借伞请带读者证，归还点设在公交总站报刊亭，不能放到前台。'],
  zroom2: ['青枝阅览室', '借伞时须出示读者证，雨伞归还点设在前台东侧的纸箱。丢失需照价赔偿。'],
  eart: ['Clover Prints', 'The old records remain on site. Send requests for replacement proofs to proofs@archivist.invalid before noon.'],
  eart2: ['Plum Prints', 'Send requests for replacement proofs to backup@press.invalid and attach the damaged print.'],
  epool: ['Walnut Pool', 'Keep lockers clear overnight. Lost property is collected by the boat club every second Thursday. No holds by phone.'],
  epool2: ['Coral Pool', 'Lost property is collected by the county office each Friday. Bring ID when collecting an item.'],

  // The answer differs from a prominently repeated default and uses few words from the question.
  zposter: ['石榴展海报交接纪要',
    '石榴展海报一般在校内印刷。补印海报在每周三装车，开幕前核对数量。' +
    audit(110, 17) + '大会通过了外地场次的例外处置。石榴展海报如在运输途中受潮，应在拆箱时拍照。' +
    '当日安排专人联系印厂。旧流程先等采购批文。现在改由组委会直接垫款，发票抬头仍填承办单位。' + audit(201, 19)],
  zposter2: ['石榴展海报采购旧办法', '石榴展海报在运输途中受潮，先联系库房，待采购批文下达后由承办单位垫款。已作废。'],
  zreturn: ['江湾影像周器材复盘',
    audit(310, 10) + '江湾影像周器材退租通常在闭幕当日完成。退租日期按接收单上的签字时间计算。' +
    '因轮渡停航滞留外岛的设备适用补充条款。复航通知由船务组保管。从恢复通航后的次日上午开始，另给三个自然日，不收延期费。' +
    audit(405, 31)],
  zreturn2: ['江湾影像周车辆清单', '器材退租和车辆退租分开办理。车辆退租最多可以延期两天。请勿混用表格。'],
  ehire: ['Moss costume hire',
    'Moss costume hire follows the standard damage policy. Claims for small tears go directly to the wardrobe desk. ' +
    ledger(19, 14) + 'This year the rule for a missing accessory changed. A cast member may first look through the prop bins. ' +
    'If the search fails, attach the original fitting card to the claim. The production manager signs on the reverse. ' + ledger(39, 24)],
  ehire2: ['Moss costume register', 'For a missing accessory, update the costume register. The film unit handles claims separately.'],
  ephoto: ['Pebble photo archive',
    ledger(122, 20) + 'Pebble photo archive loans normally carry a service charge of 32 dollars. ' +
    'There is an exception for schools borrowing negatives for classroom use. ' +
    'All originals must travel in archival boxes. In that case only shipping is payable by the borrower. ' + ledger(153, 18)],
  ephoto2: ['Pebble photo archive catalog', 'The photo archive supplies schools with a free digital catalog. No negatives are included.'],

  // Middle rows of tables. Each lookup needs the right column and the right row.
  zrates: ['分馆租借费用（现行）',
    '新费率在秋季生效。货币单位为元。\n\n| 分馆 | 交付点 | 学生价 | 机构价 |\n|---|---|---|---|\n' + rates],
  zrates2: ['分馆租借费用（旧表）', '旧收费已停止执行。滨河分馆学生价 29 元，五角分馆机构价 143 元。'],
  eslots: ['Spring loading dock timetable',
    'The outbound slot starts in the afternoon for some crews.\n\n| Team | Arrival | Departure | Place |\n|---|---|---|---|\n' + slots],
  eslots2: ['Winter loading dock timetable', 'The Brass team arrives at 11:20. Beryl leaves at 16:45. Winter practice only.'],

  // Linked sources and contrasts. Some codes only appear in the second source.
  zday: ['微光工坊工作日办法', '微光工坊工作日安排。所有访客须先登记，儿童须由成人陪同。周一至周五最迟入场时间为 16:35。'],
  zweek: ['微光工坊周末办法', '微光工坊周末安排。所有访客须先登记，儿童须由成人陪同。周六、周日最迟入场时间为 18:10。'],
  zclosed: ['微光工坊闭馆', '微光工坊工作日闭馆时间为 17:15，周末闭馆时间为 18:50。最迟入场另有规定。'],
  zboat: ['星沙剧场渡船', '星沙剧场闭幕后，渡船从东侧平台出发，夜航末班原则上不停靠临时码头。'],
  zbus: ['星沙剧场接驳车', '星沙剧场闭幕后，接驳车在旧水塔下候客，坐满即走。'],
  emain: ['Gale event rules', 'At the Gale event the main stage sound check lasts twenty minutes. Late arrivals may watch from the gallery.'],
  eside: ['Gale event annex', 'The Gale event side stage sound check lasts twelve minutes. Late arrivals should use the back stairs.'],
  egale: ['Gale event rehearsal', 'Full rehearsals last 75 minutes on both stages. Sound checks are scheduled separately.'],
  epost: ['Silverwood - post', 'Silverwood sends mailed badges in a blue padded envelope. The tracking code is printed inside.'],
  edesk: ['Silverwood - pickup', 'Silverwood gives badges collected in person in a transparent sleeve. The tracking code is printed inside.'],
  zlink: ['烟岚音乐会寄存规定', '烟岚音乐会散场后遗留的乐器全部转入寄存点“槐荫柜台”。凭编号领取。'],
  zlink2: ['槐荫柜台路线图', '槐荫柜台位于车站地下二层的西北角。离站前请确认领取编号。'],
  elink: ['Brighton lantern parade', 'The Brighton lantern parade has a single approved supplier for paper lanterns, Wren & Finch.'],
  elink2: ['Wren & Finch', 'The supplier dispatches paper lanterns from an old mill in Colchester. Walk-in orders are not accepted.'],
}

// Require the quoted source title too when the body cannot identify the subject.
export const titleRequired = ['title-zh-a', 'title-zh-b', 'title-en-a', 'title-en-b']
export const questions = [
  ['title-zh-a', '北埠剧社借用服装，每套押金多少钱？', [['zhall', '押金是每套 135 元']]],
  ['title-zh-b', '芦汀阅览室借来的雨伞该还到哪里？', [['zroom', '公交总站报刊亭']]],
  ['title-en-a', 'Where should I email Clover Prints for replacement proofs?', [['eart', 'proofs@archivist.invalid']]],
  ['title-en-b', 'Who collects lost property from Walnut Pool?', [['epool', 'the boat club']]],
  ['condition-zh-a', '石榴展海报在运输途中受潮，现在谁先垫款？', [['zposter', '改由组委会直接垫款']]],
  ['condition-zh-b', '江湾影像周的器材因轮渡停航滞留外岛，复航后退租宽限期是多久？', [['zreturn', '另给三个自然日']]],
  ['condition-en-a', 'For Moss costume hire, what must I attach to a claim if a missing accessory cannot be found?', [['ehire', 'original fitting card']]],
  ['condition-en-b', 'Under the Pebble photo archive exception, what do schools pay when borrowing negatives for class?', [['ephoto', 'only shipping is payable']]],
  ['table-zh-a', '按现行分馆租借费用表，滨河分馆学生价是多少元？', [['zrates', '滨河分馆 | 5楼 | 41 元']]],
  ['table-zh-b', '新费率下，五角分馆的租借费用机构价是多少？', [['zrates', '五角分馆 | 3楼 | 62 元 | 157 元']]],
  ['table-en-a', 'When does Brass arrive at the loading dock in spring?', [['eslots', 'Brass | 13:05']]],
  ['table-en-b', 'What is the spring loading dock departure time for Beryl?', [['eslots', 'Beryl | 15:05 | 15:35']]],
  ['contrast-zh-a', '微光工坊工作日和周末最迟入场各是几点？', [['zday', '时间为 16:35'], ['zweek', '时间为 18:10']]],
  ['contrast-zh-b', '星沙剧场闭幕后坐渡船和接驳车的上车点分别在哪里？', [['zboat', '从东侧平台出发'], ['zbus', '在旧水塔下候客']]],
  ['contrast-en-a', 'Compare the sound check durations for the main and side stages at the Gale event.', [['emain', 'lasts twenty minutes'], ['eside', 'lasts twelve minutes']]],
  ['contrast-en-b', 'How does Silverwood package badges by mail versus in person?', [['epost', 'blue padded envelope'], ['edesk', 'transparent sleeve']]],
  ['bridge-zh', '烟岚音乐会散场后遗留的乐器要去哪个寄存点领，它在车站的哪个位置？', [['zlink', '寄存点“槐荫柜台”'], ['zlink2', '地下二层的西北角']]],
  ['bridge-en', 'Who supplies the Brighton lantern parade, and which town are their paper lanterns dispatched from?', [['elink', 'lanterns, Wren & Finch'], ['elink2', 'mill in Colchester']]],
  ['absent-zh-a', '星沙剧场闭幕后接驳车的单程票价是多少元？', []],
  ['absent-zh-b', '北埠剧社租借服装的押金几天能退回？', []],
  ['absent-zh-c', '微光工坊春节当天最迟入场是几点？', []],
  ['absent-zh-d', '青铜雕塑节的无障碍通道设在哪个入口？', []],
  ['absent-en-a', 'How much is the Walnut Pool lost property handling fee?', []],
  ['absent-en-b', 'What is the Sunday timetable for the winter loading dock?', []],
  ['absent-en-c', 'What warranty does Silverwood offer for damaged badges?', []],
  ['absent-en-d', 'Who designed the Meridian observatory dome?', []],
]
