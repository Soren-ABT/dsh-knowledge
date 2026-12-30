// Automatic excerpts should have a plausible answer to an explicit measurement
// question. Match a family of units, without interpreting or converting values.
// The patterns are fixed and compiled once. Never interpolate user input.
const number = String.raw`[0-9０-９零〇一二三四五六七八九十百千万两半]{1,16}`
const bareValue = new RegExp(String.raw`^[+-]?${number}(?:[.．点]${number})?$`, 'u')

// A bare number in another column is not evidence for a missing value.
// Keep empty columns, including the last cell before a trailing pipe.
function tableValue(text: string, unit: RegExp): boolean {
  if (!/[|｜]/u.test(text)) return false
  let columns: boolean[] | undefined
  for (const line of text.split(/\r?\n/u)) {
    if (!/[|｜]/u.test(line)) {
      columns = undefined
      continue
    }
    const cells = line.trim().replace(/^[|｜]|[|｜]$/gu, '').split(/[|｜]/u).map(cell => cell.trim())
    if (cells.every(cell => /^:?-+:?$/u.test(cell))) continue
    const active = columns
    if (active && active.length === cells.length
      && cells.some((cell, i) => active[i] && bareValue.test(cell))) return true
    // Also accept a vertical two-column property/value record.
    if (cells.length === 2 && unit.test(cells[0]) && bareValue.test(cells[1])) return true
    const labels = cells.map(cell => unit.test(cell))
    if (labels.some(Boolean)) columns = labels
    else if (columns?.length !== cells.length) columns = undefined
  }
  return false
}

type Measurement = (text: string) => boolean
function measuredIn(units: string, alternative?: string): Measurement {
  const direct = new RegExp([
    String.raw`(?<![a-z0-9_])${number}\s*(?:${units})`,
    String.raw`(?<![a-z0-9_])(?:${units})[）)]?\s*[:：]\s*${number}`,
    ...(alternative ? [alternative] : []),
  ].join('|'), 'iu')
  const header = new RegExp(String.raw`(?<![a-z0-9_])(?:${units})[）)]?$`, 'iu')
  return text => direct.test(text) || tableValue(text, header)
}

const families: ReadonlyArray<readonly [RegExp, Measurement]> = [
  [/(?:几|多少)(?:个)?(?:工作|自然)?(?:天|小时|分钟|毫秒|秒|周|月|年|日)/u,
    measuredIn(String.raw`(?:个)?(?:工作|自然)?(?:天|小时|分钟|刻钟|毫秒|秒|周|月|年|日)|(?:ms|s|mins?|hrs?|h)\b`,
      '当天|当日|次日|隔天|即时|立即|一夜|永久|每[日周月季年]')],
  [/几点(?!建议|意见|要求|注意|说明|原因|区别|不同|变化|思考|启示|结论)/u,
    text => /[0-2０-２]?[0-9０-９][:：][0-5０-５][0-9０-９]|[0-9０-９零〇一二三四五六七八九十两]{1,3}[点时]|正午|午夜|全天|通宵/u.test(text)],
  [/(?:几|多少)(?:公里|千米|厘米|毫米|微米|米|公分)/u,
    measuredIn(String.raw`公里|(?:千|厘|毫|微)?米|公分|(?:km|cm|mm|μm|m)\b`)],
  [/(?:几|多少)(?:公斤|千克|毫克|斤|克|吨)/u,
    measuredIn(String.raw`(?:千|毫)?克|公斤|斤|吨|(?:kg|mg|g)\b`)],
  [/(?:几|多少)帧/u, measuredIn(String.raw`帧|fps\b`)],
  [/(?:几|多少)[千兆吉]?赫/u, measuredIn(String.raw`[千兆吉]?赫|[kmg]?hz\b`)],
  [/(?:几|多少)流明/u, measuredIn(String.raw`流明|lm\b`)],
  [/(?:几|多少)(?:千|毫)?瓦(?!时)/u, measuredIn(String.raw`[千毫]?瓦(?!时)|[km]?w\b`)],
  [/(?:几|多少)\s*(?:[千毫]?瓦时|[km]?wh\b)/iu, measuredIn(String.raw`[千毫]?瓦时|[km]?wh\b`)],
  [/(?:几|多少)\s*(?:[千兆吉太]?字节|[kmgt]i?b\b)(?!\s*\/\s*[秒s])/iu,
    measuredIn(String.raw`(?:[千兆吉太]?字节|[kmgt]i?b\b)(?!\s*\/\s*[秒s])`)],
  [/(?:几|多少)(?:千|毫)?伏/u, measuredIn(String.raw`[千毫]?伏|[km]?v\b`)],
  [/(?:几|多少)(?:万|亿)?像素/u, measuredIn(String.raw`[万亿]?像素|(?:mp|px)\b`, '[0-9]{2,5} *[x×*] *[0-9]{2,5}')],
  [/百分之几|百分之多少|几成/u, measuredIn('[%％成]|个百分点', '百分之|过半|一半|全部|全数')],
  [/(?:几|多少)(?:万|亿)?(?:元|块钱)|多少钱/u,
    measuredIn(String.raw`[美港欧]?元|块|角|(?:cny|rmb)\b`, '[¥￥$] *[0-9]|免费|免收|不收费')],
  [/(?<!第)(?:几|多少)(?:人|位(?!数|小数|字|密|编|二进制)|名(?!称))/u, measuredIn('人|位|名|个人|名额|席', '单人|双人|独自|全员')],
  [/(?:几|多少)份/u, measuredIn('份|套|件|张|副本')],
  [/(?:几|多少)次/u, measuredIn('次|回|遍|轮', '首次|末次|反复|重试至成功')],
]

/** Accept a passage supporting either measurement of a multi-part request.
 * Skip ambiguous demonstratives ("这几天") and lists ("哪几位"). */
export function quantityChecks(query: string): Measurement[] {
  if (!/几|多少/u.test(query)) return []
  const question = query.replace(/(?:[哪这那近好]几|[一二三四五六七八九十百千万]几)/gu, '')
  return families.filter(([intent]) => intent.test(question)).map(([, check]) => check)
}

export function quantityConstraint(query: string, checks = quantityChecks(query)): Measurement | undefined {
  if (!checks.length) return
  return text => /不限|无限制|无上限|没有限制/u.test(text) || checks.some(check => check(text))
}
