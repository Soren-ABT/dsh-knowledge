/** Automatic background should not answer an address question with a
 * document that merely names the service. Recognise only direct requests
 * for concrete values. Policies, comparisons and procedural questions can
 * legitimately be answered by multiple passages without those literals. */
interface ValueType {
  ask: RegExp
  value: RegExp
  field: RegExp
}

const number = String.raw`(?:\d+(?:[.,]\d+)?|[零〇一二两三四五六七八九十百千万亿半]+)`
const quantity = (unit: string) => new RegExp(number + String.raw`\s*(?:个)?(?:` + unit + ')', 'iu')
const money = /[¥￥$€£]\s*\d|(?:\d|[一二两三四五六七八九十百千万亿半])\s*(?:元|块钱|人民币|美元|欧元|港币|USD|RMB|CNY)|免费|免收|全免|不收费|不收取|无需缴|另议|面议|按实结算|实报实销|零费用/iu

// Compile regexes once. Keep I/O destinations separate, and distinguish
// duration, calendar dates and times of day even in numeric tables.
const types: readonly ValueType[] = [
  {
    ask: /(?:邮箱|电子邮件地址|邮件地址|电邮地址|e-?mail地址)(?:是|为|填|写|用|具体是)?(?:哪个|什么|多少|啥|哪里)?$|(?:哪个|什么|哪个电子|哪个工作)邮箱|\bwhat(?:'s| is) (?:the |their )?.{0,60}e-?mail address$/iu,
    field: /邮箱|邮件|电邮|e-?mail/iu,
    value: /[\w.+-]+@(?:[\w-]+\.)+[a-z]{2,}|同一邮箱|原邮箱|回复原邮件/iu,
  },
  {
    ask: /(?:电话|热线|手机|传真|分机)(?:号码?)?(?:是|为|拨|打|具体是)?(?:多少|什么|哪个|几号|几)?$|(?:打|拨)(?:什么|哪个|几号)(?:电话|号码)|(?:电话|热线|传真).{0,20}号码(?:是|为)?多少$|\bwhat(?:'s| is) (?:the |their )?.{0,60}(?:phone|fax) number$/iu,
    field: /电话|手机|热线|传真|分机|联系号码|phone|fax/iu,
    value: /(?<!\d)\+?\d(?:[ ()-]?\d){6,14}(?!\d)|(?:拨打?|热线|传真|分机|短号|电话|转接?|ext\.?)[号码为是：:\s]{0,6}\d{2,6}\b/iu,
  },
  {
    ask: /(?:网址|网站地址|链接地址|域名|URL)(?:是|为|具体是)?(?:哪个|什么|多少|啥)?$/iu,
    field: /网址|网站|链接|域名|URL/iu,
    value: /https?:\/\/|www\.|\b[a-z0-9-]+\.(?:cn|com|net|edu|org|gov|io|example)\b/iu,
  },
  {
    ask: /(?:多少钱|几块钱|多少元|几元|付多少|交多少|花多少|收多少|赔多少|补多少|报销多少|(?:费用?|价格|价钱|单价|总价|售价|押金|保证金|赔偿金|违约金|罚款|租金|定金|预算|补贴|金额|款项|额度|限额|上限金额)(?:应当|具体|最[高低]|一共|总共|大概|要|还要|需要|得|可|能|是|为|收|交|缴|支付|退|补){0,4}(?:多少|几块|什么价))$/u,
    field: /费用?|价格|价钱|金额|押金|保证金|补贴|预算|赔偿|违约金|罚款|租金|额度|收费/u,
    value: money,
  },
  {
    ask: /百分之(?:多少|几)|(?:几成|几折|(?:比例|占比|比率|费率|折扣|利率|税率|报销率|百分比)(?:是|为|占|达到|最高|最低){0,3}多少)$/u,
    field: /比例|占比|比率|费率|折扣|利率|税率|报销率|百分比/u,
    value: /\d\s*[%％‰]|百分之|[零一二两三四五六七八九十\d][成折]|一半|全额|减半|对半|[三四五六七八九十]分之|\d\s*[:：/]\s*\d/u,
  },
  {
    ask: /(?:几|多少)(?:名|位|个)?(?:人|员工|成员|学员|学生|旅客|乘客|客人|访客|代表|家属|用户|名额)(?:同时|一起|同行|入内|参加|参与|进入|到场)?$|(?:几|多少)(?:名|位).{1,12}(?:人|人员|员工|成员|代表|家属|学员)$/u,
    field: /名额|人数|人员|人次|限员|成员|参加|同行/u,
    value: /(?:\d|[零一二两三四五六七八九十百千万])\s*(?:名|位|人|个名额)|双人|单人|独自|全员|不限人数|人数不限|名额不限|无上限|人满为止|额满为止/u,
  },
  {
    ask: /(?:几|多少)(?:个)?(?:工作日|自然日|天|年|小时|钟头|分钟|秒钟?|个月|星期|周)(?:内|后|以前|才能|有效|到期|到账|完成|$)|(?:多长时间|多久)(?:内|后|以前|有效|到期|到账|完成)?$/u,
    field: /时间|期限|时限|时长|期间|有效期|周期|届满|到期|延时/u,
    value: new RegExp(quantity('工作日|自然日|年|月|周|天|日|晚|小时|钟头|分钟|秒|星期|季度').source
      + '|即刻|即时|立即|实时|当[日天场晚]|次[日天]|翌日|永久|长期|无限期|随时|终身|半个?月|[0-2]?\\d[:：]\\d{2}|至.{0,15}为止|视.{0,8}而定', 'iu'),
  },
  {
    ask: /(?:几月几[号日]|哪一?天|哪一?日|哪一?年|几号|几月|哪一?个月|星期几|周几|礼拜几)(?:开始|截止|到期|生效|结束|开放|公布|办理|提交|发放|举行|发车|开会)?$/u,
    field: /日期|日程|时间|截止|到期|生效|举办|开会|开放/u,
    value: /(?:\d|[一二三四五六七八九十])\s*(?:月|号|日|年)|\d{1,4}[-/.]\d{1,2}[-/.]\d{1,2}|(?:周|星期|礼拜)[一二三四五六日天]|明天|今天|当天|次日|每日|每天|节假日|工作日|周末|月底|月初|全年|随时|另行通知/u,
  },
  {
    ask: /(?:几|多少)\s*(?:[KMGT]i?B|兆字节|吉字节)(?![a-z])/iu,
    field: /容量|空间|存储|大小|内存|磁盘/u,
    value: quantity('[KMGT]i?B|兆字节|吉字节|兆|字节'),
  },
  {
    ask: /(?:多少|几)(?:摄氏|华氏)度|(?:温度|气温|零下|水温|室温).{0,16}(?:多少|几)度/u,
    field: /温度|气温|水温|室温|温控/u,
    value: quantity('(?:摄氏|华氏)?度|℃|℉|°[CF]?'),
  },
  {
    ask: /(?:几点(?:几分)?|什么时刻)(?:钟|开始|开|关|截止|停止|结束|入场|下班|上班|出发|启|到|发|接|闭|停|$)/u,
    field: /时间|时刻|营业|开放|停机|关门/u,
    value: /[0-2]?\d[:：]\d{2}|(?:\d|[一二三四五六七八九十两零])\s*(?:点|时(?!间|长))|正午|中午|午夜|全天|随时|日出|日落|通宵|不固定|另行通知/u,
  },
  {
    ask: /(?:几次|多少次|几回|多少回)(?:机会|操作|申请|修改|提交|重试|续借|补办)?$/u,
    field: /次数|频次|频率|上限|机会/u,
    value: /(?:\d|[零一二两三四五六七八九十百千])\s*(?:次|回|趟|遍)|重复|不限次|无限次|不得再次|仅限首次|不可重复/u,
  },
]

const denied = /不提供|未提供|不设|没有|暂无|无须|暂不|不支持|停用|取消|不公开|未公布|未确定|待定|暂未|未设|不对外|不接受|不予|不得|未开放|另行通知|不可用|未开通|\b(?:none|unavailable|not (?:available|provided))\b/iu

// Opposing events may sit in separate clauses of one schedule. If the
// request and the document both distinguish them, keep the time with the
// event it describes. A simple range such as 09:00–18:00 remains valid.
const events = [
  /开机|开门|启动|开启|开馆|开放|上班|开场/u,
  /关机|关门|停机|关闭|闭馆|下班|断电|散场/u,
]
const timeRange = /\d{1,2}[:：]\d{2}\s*(?:[-–—~至到])\s*\d{1,2}[:：]\d{2}/u
const variants = /[甲乙丙丁戊己庚辛壬癸](?:型|类|组|级|线|区|班|队)|[东西南北](?:区|门|侧)|[\d零一二三四五六七八九十两]{1,3}号(?:楼|线|厅|间|机|车|门|仓|库)/gu

export function requestedValue(query: string): ((body: string) => boolean) | undefined {
  if (query.length > 300 || /分别|各自|比较|对比|以及|另外|同时还|区别|差异|还是|或者|除外|几个要点/u.test(query)) return
  const text = query.trim().replace(/[吗呢啊呀吧？?。！!\s]+$/u, '')
  if (/[？?；;]|怎么|如何|为什么|怎样|是否需要|能否修改|如何修改/u.test(text)) return
  const matches = types.filter(t => t.ask.test(text))
  if (matches.length !== 1) return
  const [type] = matches
  const fax = /传真/u.test(text)
  // A fee rate can be a flat price per unit or a percentage.
  const rate = text.includes('费率')
  const event = /几点|时刻/u.test(text) ? events.find(e => e.test(text)) : undefined
  const containsValue = (line: string) => type.value.test(line) || (rate && money.test(line))
    || (type.field.test(line) && denied.test(line))
  const terms = new Set<string>()
  for (const phrase of text.match(/\p{Script=Han}{2,}/gu) ?? []) {
    for (let i = 1; i < phrase.length; i++) {
      const pair = phrase.slice(i - 1, i + 1)
      if (!type.field.test(pair) && !/[的哪什几是了多少]/u.test(pair)) terms.add(pair)
    }
  }
  // Distinct numbered or lettered variants may share the very same
  // attribute. When the text names both, require the value on the right one.
  const labels = [...new Set(text.match(variants))]
  return body => {
    const target = labels.length === 1 && body.includes(labels[0])
      && body.match(variants)?.some(s => s !== labels[0] && s.at(-1) === labels[0].at(-1)) ? labels[0] : undefined
    const lines = body.split(/[。！？；\n]/u)
    let strongTopic = false
    let found = false
    for (const line of lines) {
      const hasValue = containsValue(line)
      let overlap = 0
      for (const term of terms) if (line.includes(term) && ++overlap === 2) break
      strongTopic ||= overlap >= 2
      if (!hasValue || (fax && !/传真|fax/iu.test(line))) continue
      if (target || event) {
        const parts = line.split(/[，,]/u)
        if (!parts.some(part => containsValue(part) && (!target || part.includes(target))
          && (!event || !event.test(body) || event.test(part) || timeRange.test(part)))) continue
      }
      if (overlap || /^[\s\d¥￥$€£+]|^\S+@/u.test(line)) return true
      found = true
    }
    // A title plus a single short answer often has no lexical overlap.
    // With strong topic evidence elsewhere, an unrelated value is unsafe.
    return found && !strongTopic
  }
}
