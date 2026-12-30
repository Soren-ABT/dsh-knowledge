import { quantityConstraint } from './quantity-evidence.js'

/** Automatic evidence can share every subject word and still describe the
 * wrong period. Only reject an explicit conflict. A generic procedure or
 * a second part of a comparison need not repeat every qualifier. */
const seasons = [
  /春季|春天|\bspring\b(?![- ](?:boot|framework|security|cloud|mvc|data)\b)/iu,
  /夏季|夏天|\bsummer\b/iu,
  /秋季|秋天|\bautumn\b|\bfall (?=term|semester|season|schedule|20\d\d)|\b(?:during|this|next|last|in the) fall\b/iu,
  /冬季|冬天|\bwinter\b/iu,
]
const allSeasons = /全年|四季|每季|\b(?:year[- ]round|all seasons|every season|all year)\b/iu

// Open-ended validity and date ranges need interval reasoning. Ignore
// ambiguous cases and never treat a code suffix as a year.
function calendarYear(text: string): string | undefined {
  const years = /(?<![a-z0-9_.:/-])(?:19|20)\d{2}(?=年)|\b(?:in|during|the|for|year|fy)\s+((?:19|20)\d{2})\b(?!\s*(?:dollars?|credits?|euros?|yuan|usd|cny|gbp)\b)/giu
  let year: string | undefined
  for (const match of text.matchAll(years)) {
    const current = match[1] ?? match[0]
    if (year && year !== current) return
    year = current
  }
  return year
}
const periodRange = /年(?:起|至|到|以来)|\d{4}\s*(?:[-–—~至到]|to\b|through\b)|\b(?:from|since|until|through|starting|effective|onwards)\b/iu

// English price questions often retrieve identically named policies that
// only state e.g. a retention period. Accept non-numeric answers, currency
// aliases and alternative billing units. Leave compound requests alone.
const priceQuestion = /\b(?:what(?:'s| is| are| was| were)|how much)\b.{0,160}\b(?:prices?|fees?|fares?|surcharges?|costs?)\b(?:\s+(?:of|for|per)\b.{0,100})?\s*[.?!]*$/iu
const currency = /\p{Sc}|\d\s*(?:元|块)|免费|免收|\b(?:dollars?|euros?|yuan|pounds?|cents?|coins?|credits?|usd|eur|cny|rmb|gbp|jpy)\b/iu
const billing = /\b(?:prices?|pricing|fees?|fares?|tariffs?|surcharges?|costs?|charg(?:e[ds]?|ing)|rates?|billing|free|waived|complimentary|quotes?|negotiable)\b/iu
const alternative = /\b(?:pay|payable|paid|payment|donation|at no expense|no extra|included (?:in|with) (?:your |the )?(?:plan|subscription|package))\b|\d\s*(?:\/|per )\s*(?:month|year|week|day|hour|user|seat|person|unit)\b/iu
const barePrice = /(?:^|[:|=]\s*|\bis\s+)\d{1,9}(?:[.,]\d+)?\s*(?:\.(?=\s|$)|[|]|$)/imu

// A weekday or holiday can be decisive for a timetable. Restrict this
// check to explicit schedules, preserving daily service, ranges and aliases.
const schedule = /几点|时刻表|营业|开门|闭馆|入场时间|开放时间|发车|末班|首班|\b(?:timetables?|schedules?|what time|opening hours|business hours|departure times?|arrival times?|opens?|closes?|departs?|arrives?)\b/iu
const daily = /每天|每日|全周|全年|天天|一周七天|\b(?:daily|every day|all week|(?:7|seven) days a week|24\/7|year[- ]round)\b/iu
const holiday = /(\p{Script=Han}节)(?:当天|当日|期间|假期)|元旦|除夕|节假日|法定假日|\b(?:holidays?|christmas|new year'?s day)\b/iu
const special = /假日|假期|节日|节假|新春|大年|正月|过年|农历新年|\b(?:holidays?|festive|lunar new year)\b/iu

/** Bits 0 to 6 stand for Monday to Sunday. Accept ranges that wrap at Monday. */
function dayMask(text: string): number {
  text = text.replace(/((?:周|星期|礼拜)[一二三四五六日天][-–—至到])([一二三四五六日天])/gu, '$1周$2')
  let mask = /工作日|平日|\b(?:weekdays?|business days?|workdays?)\b/iu.test(text) ? 31 : 0
  if (/周末|\bweekends?\b/iu.test(text)) mask |= 96
  const days = /\b(?:mon(?:days?)?|tue(?:s(?:days?)?)?|wed(?:nesdays?)?|thu(?:rs?(?:days?)?)?|fri(?:days?)?|sat(?:urdays?)?|sun(?:days?)?)\b|(?:周|星期|礼拜)[一二三四五六日天]/giu
  let last = -1, end = 0
  for (const match of text.matchAll(days)) {
    const day = /^[a-z]/iu.test(match[0])
      ? ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].indexOf(match[0].toLowerCase().slice(0, 3))
      : Math.min(6, '一二三四五六日天'.indexOf(match[0].at(-1)!))
    if (day < 0) continue
    if (last >= 0 && /^\.?\s*(?:[-–—至到]|to|through)\s*$/iu.test(text.slice(end, match.index))) {
      for (let i = last; i !== day; i = (i + 1) % 7) mask |= 1 << i
    }
    mask |= 1 << day
    last = day
    end = match.index + match[0].length
  }
  return mask
}

// For a directly named activity, do not use dates or study periods in
// unrelated earlier sentences as the time taken by that activity. When
// the name is paraphrased, retain the ordinary quantity check.
function durationConstraint(query: string) {
  const match = query.match(/(\p{Script=Han}{2,16}?)(?:一共|总共|合计)?(?:用了|花了|历时|用时|耗时|持续了?)(?:多少|几)(?:个)?(?:工作|自然)?(?:天|日|周|月|年|小时|分钟|秒)/u)
  const activity = match?.[1].split('的').at(-1)
  if (!activity || activity.length < 2) return
  const measured = quantityConstraint(query)
  if (!measured) return
  return (visible: string) => {
    if (!visible.includes(activity)) return true
    const sentences = visible.split(/[。！？\n]+/u)
    return sentences.some((line, i) => line.includes(activity)
      && (measured(line) || measured(sentences[i + 1] ?? '')
        || /^\s*(?:共计?|总共|累计)?(?:历时|用时|耗时|为期)/u.test(sentences[i - 1] ?? '')))
  }
}

// A direct after-sales question needs policy or remedy evidence. The
// answer need not use the same noun or even mention the product name.
const policyQuestion = /\b(?:what|which|is there|how long is)\s+(?:an? |the )?(?:warrant(?:y|ies)|after[- ]sales (?:policy|service)|returns? polic(?:y|ies)|refund polic(?:y|ies))\b/iu
const remedy = /保修|质保|退换|退款|维修|\b(?:warrant\w*|guarantee\w*|repair\w*|refund\w*|replac\w*|exchang\w*|no returns?|returns? (?:accepted|within|are)|returnable|be returned|covered|coverage|liability|defects?|reimburse\w*|after[- ]sales|service plan|as[- ]is|final sale|lifetime)\b/iu
const policyPeriod = /\b(?:[a-z]+|\d+)[ -](?:days?|weeks?|months?|years?)\b/iu
const genericPolicyWords = /^(?:damag\w*|brok\w*|fault\w*|defect\w*|claims?|offer\w*|provid\w*|polic\w*|service\w*|products?|items?|returns?|long|there|any|after|sales?)$/iu

// A nearby count and its unit must belong together. A numbered log line,
// version or date elsewhere in the paragraph is not a capacity statement.
// All patterns are compiled from fixed literals, never from the query.
const numerals = String.raw`[0-9０-９][0-9０-９,，.]{0,16}[万亿]?|[零一二三四五六七八九十百千万亿两]{1,12}`
const numberWords = String.raw`\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|(?:thir|four|fif|six|seven|eigh|nine)teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|unlimited)\b`
const count = '(?:' + numerals + '|' + numberWords + ')'
const countCell = new RegExp('^' + count + '$', 'iu')
const capacity = /无限制|无上限|不限|\b(?:uncapped|no (?:upper )?limit|without limits?|none included|includes? no (?:guest )?seats?)\b/iu
function counted(unit: string) {
  const label = '(?:' + unit + ')'
  const direct = new RegExp(String.raw`(?<![第\p{N}零一二三四五六七八九十百千万亿两])` + count
    + String.raw`\s*(?:个|名)?` + label + '|' + label
    + String.raw`\s*(?:数|数量|上限|count|limit|capacity)?\s*(?:为|是|[:：=]|is|of)\s*` + count, 'iu')
  const column = new RegExp(label + '$', 'iu')
  return (visible: string) => {
    if (direct.test(visible) || capacity.test(visible)) return true
    if (!/[|｜]/u.test(visible)) return false
    let headers: boolean[] = []
    for (const line of visible.split(/\r?\n/u)) {
      const cells = line.trim().replace(/^[|｜]|[|｜]$/gu, '').split(/[|｜]/u).map(cell => cell.trim())
      if (cells.length !== headers.length) headers = []
      if (cells.length < 2) continue
      if (cells.some((cell, i) => headers[i] && countCell.test(cell))) return true
      if (cells.length === 2 && column.test(cells[0]) && countCell.test(cells[1])) return true
      if (cells.some(cell => column.test(cell))) headers = cells.map(cell => column.test(cell))
    }
    return false
  }
}
const rows = counted(String.raw`行|条(?:记录|数据)?|笔(?:记录|数据)|(?:data )?(?:rows?|records?|lines?|entries)\b`)
const seats = counted(String.raw`(?:访客|外部|并发)?(?:席位?|座位?|名额|用户|账[号户]|人)|(?:(?:guest|active|concurrent|named|additional|licensed) )?(?:seats?|users?|accounts?|licen[cs]es?|members?|participants?|slots?)\b`)
const rate = /吞吐|处理速率|传输速率|每(?:毫?秒|分钟|小时)|(?<![a-z])(?:throughput|[kmgt]?bps|[kmgt]?i?b\/s|[qrt]ps|iops)\b|\/(?:秒|分钟)|\bper (?:second|minute|hour)\b/iu
const dimensions = [
  /高度|高差|落高|离地|距地|米高|从\s*[\d一二三四五六七八九十两]{1,12}(?:\.\d{1,8})?\s*(?:[厘毫]?米|[cm]?m\b)|\b(?:height|high|altitude)\b/iu,
  /宽度|米宽|\b(?:width|wide)\b/iu, /长度|米长|\b(?:length|long)\b/iu,
  /深度|米深|\b(?:depth|deep)\b/iu, /厚度|米厚|\b(?:thickness|thick)\b/iu,
  /间距|间隙|缝隙|公差|\b(?:gap|spacing|tolerance|clearance)\b/iu,
]

function quantityField(query: string): ((visible: string) => boolean) | undefined {
  const unit = /(?<![第哪这那前后好])(?:几|多少)行(?!业|程|为|李|政|动)|\bhow many (?:data )?(?:rows|lines|records|entries)\b/iu.test(query) ? rows
    : /(?<![第哪这那])(?:几|多少)(?:个)?(?:席位?|座位|账号|名额)|\bhow many (?:[a-z]+ ){0,3}(?:seats|accounts|licen[cs]es|users|slots|members)\b/iu.test(query) ? seats : undefined
  if (unit) return unit
  if (/(?:吞吐[量率]?|传输速率|处理速率).{0,12}多少|\b(?:what|which)\b.{0,60}\bthroughput\b/iu.test(query)) return visible => rate.test(visible)
  if (!/(?:几|多少)(?:公里|公分|[千厘毫微]?米)|\bhow (?:high|wide|deep|thick)\b/iu.test(query)) return
  // Different units can describe the same dimension. Only withhold a
  // measurement if an incompatible dimension is explicitly named.
  const asked = dimensions.filter(d => d.test(query))
  if (asked.length === 1) return visible => asked[0].test(visible) || !dimensions.some(d => d.test(visible))
}

const genericEnglish = /^(?:team|group|project|office|department|company|service|desk|staff|work|request|report|document|include|provide|handle|offer|manage|show|use|need|take|send|give|make|list|attach|type|part|after|before|under|into|many|much|every)(?:s|d|ed|ing)?$/iu

// A named subject can be present without the requested transaction or
// timetable. Also accept relative times, unavailable services and denials.
const clockAnswer = /(?:[0-2]?\d[:.][0-5]\d|\b\d{1,2}\s*(?:[ap]\.?m\.?|o['’]clock)|\b(?:noon|midnight|sunrise|sunset|dawn|dusk|all day|any time|on request|no fixed time|cancelled|canceled|closed)\b|\b(?:at|by|from|until|around|before|after) (?:[0-2]?\d|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b|\b(?:minutes|hours) (?:before|after|later)\b|[点时]|正午|午夜)/iu
const saleAnswer = /\b(?:buy|purchase\w*|sale|sell\w*|sold|available|unavailable|availability|out of stock|in stock|orders?|ordering|supplied|retail\w*|discontinued|not offered|no longer made)\b|购买|出售|订购|缺货|停售/iu

/** Compile only from the current unmodified request. Never borrow a
 * previous turn's date or use a generated citation id to satisfy it. */
export function qualifierConstraint(query: string, primary: string): (visible: string) => boolean {
  const requested = seasons.filter(season => season.test(query))
  const year = !periodRange.test(query) ? calendarYear(query) : undefined
  const compound = /分别|各自|比较|对比|以及|另[外有]|和|与|\b(?:and|or|compare|vs|versus)\b/iu.test(query)
  const timetable = !compound && schedule.test(query)
  const asksClock = timetable && /\bwhat time (?:do|does|did|is|are|will|should|can)\b/iu.test(query)
    && !/\b(?:time zone|time complexity|time limit)\b/iu.test(query)
  const asksSale = !compound && /\b(?:(?:(?:can|could|may) (?:i|we|you)|(?:i|we|you) can) (?:buy|order|purchase)|for sale|available to buy)\b/iu.test(query)
  const day = timetable && /(?:周|星期|礼拜)[一二三四五六天日]|\b(?:mon|tues|wednes|thurs|fri|satur|sun)days?\b/iu.test(query)
    ? dayMask(query) : 0
  const occasion = timetable ? query.match(holiday) : undefined
  const duration = !compound && durationConstraint(query)
  const field = !compound && quantityField(query)
  const policy = !compound && policyQuestion.test(query)
  const asksPeriod = policy && /\b(?:how long|period|duration)\b/iu.test(query)
  // One accidental bigram in an unrelated subject is insufficient for
  // an explicit feature question. Keep direct answers and paraphrases.
  const feature = query.slice(-64).match(/(\p{Script=Han}{4,32}?)(?:有没有|有|支持)(\p{Script=Han}{3,8})吗[？?。!！\s]*$/u)
  const anchors = feature ? [...feature[1].matchAll(/(?=(\p{Script=Han}{2}))/gu)].map(m => m[1]) : []
  const price = !compound && priceQuestion.test(query)
    && !/\b(?:time|memory|cpu|storage space|computational|energy) costs?\b/iu.test(query)
  // Words about the service itself (e.g. a fee or a fault) do not link
  // one product's tariff or repair policy to a different product.
  const words = [...new Set(primary.toLowerCase().match(/[a-z]{3,}/gu))]
  const subject = price || policy ? words
    .filter(term => price ? !billing.test(term) && !/^(?:much|per)$/u.test(term)
      : !remedy.test(term) && !genericPolicyWords.test(term)) : []
  const minimum = price && subject.length >= 3 ? 2 : policy && subject.length >= 2 ? 1 : 0
  // Long English requests should not cross projects solely because both
  // mention a generic action or organization. Preserve short and code queries.
  const topics = words.length >= 5 && !/[\p{Script=Han}\d_]|\w[.:/-]\w/u.test(primary)
    ? words.filter(word => !genericEnglish.test(word)) : []
  return visible => {
    if (requested.length && !requested.some(season => season.test(visible))
      && seasons.some(season => season.test(visible)) && !allSeasons.test(visible)) return false
    if (year && !visible.includes(year) && !periodRange.test(visible) && calendarYear(visible)) return false
    if (day && !(day & dayMask(visible)) && !daily.test(visible)) return false
    if (occasion && !visible.includes(occasion[1] ?? occasion[0]) && !special.test(visible)
      && !daily.test(visible) && dayMask(visible)) return false
    if (duration && !duration(visible)) return false
    if (asksClock && !clockAnswer.test(visible)) return false
    if (asksSale && !saleAnswer.test(visible) && !currency.test(visible)) return false
    if (field && !field(visible)) return false
    if (policy && !remedy.test(visible) && !(asksPeriod && policyPeriod.test(visible))) return false
    if (feature && !visible.includes(feature[2]) && !anchors.some(term => visible.includes(term))
      && !/提供|支持|享受|可享|优惠|折扣|半价|免费|不适用|不允许|禁止/u.test(visible)) return false
    if (price && !currency.test(visible) && !billing.test(visible) && !alternative.test(visible) && !barePrice.test(visible)) return false
    if (minimum || topics.length >= 3) {
      const lower = visible.toLowerCase()
      if (minimum && subject.filter(term => lower.includes(term)).length < minimum) return false
      if (topics.length >= 3 && !lower.match(/[a-z]{3,}/gu)?.some(word =>
        topics.some(term => term === word || word === term + 's' || term === word + 's'))) return false
    }
    return true
  }
}
