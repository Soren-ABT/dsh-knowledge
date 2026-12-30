// @ts-check
// The viewer bundle and the Node evaluation tools must agree on complete quantities.
// Text may wrap across rows, but an adjacent pair of numbers on separate
// rows or columns is not a single grouped amount. Keep offsets in PDF/OCR runs stable.
/** @param {string} text */
export function joinCitationRows(text) {
  // A decimal continuation (.01) or a tolerance (±1) can wrap across
  // lines. Preserve a break before a new number with its own sign or price.
  return text.replace(/(?<![\p{N}%‰‱٪])\n|\n(?!\p{N}|(?:[+−\p{Pd}] *\p{Sc}?|\p{Sc} *[+−\p{Pd}]?) *[.,]?\p{N})/gu, ' ')
}

/** @param {string} text */
export function foldCitationWhitespace(text) {
  if (!/[\t\r\n\u2028\u2029]/u.test(text)) return text.replace(/\s+/gu, ' ')
  return joinCitationRows(text.replace(/\s+/gu, gap => /[\r\n\u2028\u2029]/u.test(gap) ? '\n' : gap.includes('\t') ? '\t' : ' '))
}

// Preserve the whole-number boundary when NFKC expands 5½ to 51⁄2.
// Only use this in matching copies, never for original source offsets.
/** @param {string} text */
export function normalizeCitationGlyphs(text) {
  // Superscripts and subscripts carry mathematical meaning. Compatibility
  // folding would turn 10² into 102 or the subscript in H₂O into a digit.
  const separated = text.replace(/(\p{N})(?=[¼½¾⅐-⅞↉])/gu, '$1 ')
  return separated.replace(/[^¹²³⁰-₟]+/gu, run => run.normalize('NFKC'))
}

// Boundary tests care whether a sign is present. The quote comparison
// still distinguishes the actual glyphs in the source.
/** @param {string} value */
function boundarySigns(value) {
  return value.replace(/[\p{Pd}−]/gu, '-').replace(/∓/gu, '±')
}

/** @param {string} value */
function boundaryText(value) {
  return boundarySigns(value.normalize('NFKC'))
}

// A compound unit may span several OCR words. Match the whole expression
// around a proposed boundary, including powers in the numerator or denominator.
// Whitespace between ordinary words still separates units from nearby prose.
const unitPower = /(?:\d+|\s*(?:[⁺⁻]\s*)?[⁰¹²³⁴⁵⁶⁷⁸⁹]+|\s*(?:\^|\*\*)\s*[({]?\s*[+-]?\s*\d+(?:\s*[)}])?)?/u.source
// A run of Han, Kana or Thai letters can be an entire clause, including
// ordinary text after an article number. Keep explicit multi-letter units
// together without treating the following prose as more of the same unit.
const unsegmented = /[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u.source
// A multiplier and its following unit belong to the same quantity.
const hanScale = /(?:(?!千瓦时)[十百千万萬亿億兆]){1,4}/u.source
const simpleUnit = /(?:平方|立方)(?:千米|厘米|毫米|微米|纳米|公里|公尺|米)|厘米|毫米|微米|纳米|公里|公尺|米|公斤|毫克|微克|克|公吨|吨|噸|斤|磅|毫升|公升|升|小时|小時|分钟|分鐘|毫秒|秒|天|日|月|年|周|週|摄氏度|華氏度|攝氏度|华氏度|度|千瓦时|瓦|毫安|安培|伏特|美元|港元|澳元|欧元|歐元|加元|日元|人民币|人民幣|元|倍|件|人|ミリ|キロ/u.source
const spacedHanUnit = /(?:千米|千克|千瓦)/u.source
const countedDuration = /(?:(?:个|個)?(?:工作日|工作天|工作小时|工作小時|自然日|日历日|日曆日|交易日|营业日|營業日|星期天|星期|季度)|(?:个|個)(?:月|小时|小時))/u.source
const unitName = '(?:' + countedDuration + '|' + hanScale + '(?:\\s+(?:' + simpleUnit + '|' + spacedHanUnit + ')|' + simpleUnit + ')?|' + simpleUnit + ')'
const recognizedUnit = new RegExp('^' + unitName, 'u')
// Separated symbols must be complete tokens. Do not consume the first
// letter of ordinary prose such as "Page", "secondsLater" or "Section".
const scaleWord = /(?:hundred|thousand|million|billion|trillion|quadrillion|lakh|crore)s?|mn|bn/iu.source
const scaleWordEnd = new RegExp('(?:[\\p{N}\\s])(?:' + scaleWord + ')$', 'iu')
// OCR can separate a currency prefix and symbol. Limit spaced forms
// to multi-letter prefixes so ordinary articles like "a $500 deposit" stay intact.
const currencyPrefix = /(?:US|CA|AU|NZ|HK|SG|NT|MX|BR|CN|JP|IN|TW|USD|CAD|AUD|HKD|NZD|SGD)\s+\p{Sc}/iu.source
const currencySymbol = '(?:' + currencyPrefix + '|' + /[a-z]{1,3}\p{Sc}/iu.source + ')'
const currencyCode = /(?:USD|EUR|GBP|CAD|AUD|JPY|CNY|INR|RMB|CHF|HKD|SGD|NZD|KRW|BRL|ZAR|SEK|NOK|DKK|MXN|TWD|dollars?|euros?|pounds?|rupees?|yuan|yen)/iu.source
const currencyWord = '(?:' + currencySymbol + '|' + currencyCode + ')'
const currencyEnd = new RegExp(currencyWord + '$', 'iu')
const denomination = new RegExp('^' + currencyWord + /(?![\p{L}\p{M}])/u.source, 'iu')
const denominationBefore = new RegExp(/(?:^|[^\p{L}\p{M}])/u.source + currencyWord + '$', 'iu')
const rangeOperator = new RegExp(/(?:±|\+ ?[/⁄∕] ?-|- ?[/⁄∕] ?\+|[~∼至到-]|\.{2,3}|to) ?[+±-]? ?/u.source
  + '(?:' + currencyWord + '|\\p{Sc})?' + / ?[+±-]? ?(?=[.,]? ?\p{N})/u.source, 'giu')
const scaledCurrency = '(?:(?:' + scaleWord + ')\\s+' + currencyWord + '|' + currencyWord + '\\s+(?:' + scaleWord + '))(?![\\p{L}\\p{M}])'
const magnitude = new RegExp('^(?:' + scaleWord + '|' + scaledCurrency + ')(?![\\p{L}\\p{M}])', 'iu')
// A sign can precede a currency name or sit between the currency and
// the digits. Require whitespace between an alphabetic code and a sign so
// hyphenated identifiers like "CAD-250" are not misread as negative currency.
// Keep whitespace quantifiers non-overlapping so malformed inputs stay linear.
const currencySignedPrefix = '(?:' + currencySymbol + '(?:\\s*[+±-])?\\s*|' + currencyCode + '(?:\\s+[+±-]\\s*|\\s+))'
const currencyAmount = new RegExp('^' + currencySignedPrefix + /(?:[.,]\s*)?\p{N}/u.source, 'iu')
const signedCurrencyEnd = new RegExp(/[+±<>=~∼-≿⩦-⪯-]\s*/u.source + currencyWord + '$', 'iu')
const spacedUnit = /^(?:°(?:\s*[CFK])?|(?:[qryzafpnμumcdhkMGTPEZYRQ]|da)?(?:g|m|s|A|K|mol|cd|Hz|N|Pa|J|W|C|V|F|Ω|S|Wb|T|H|lm|lx|Bq|Gy|Sv|kat|L|l|Wh|Ah|eV)|min|hr|h|ft|lb[s]?|oz|yd|mi|mph|rpm|ppm|kph|bar|psi)(?![\p{L}\p{M}])/u
const duration = /(?:business|working|calendar|banking|trading|school|fiscal)(?:\s+|\s*-\s*)(?:hours?|days?|weeks?|months?|quarters?|years?)(?![\p{L}\p{M}])/iu.source
const percentageMultiWord = /(?:per(?:\s*-\s*|\s+)cent(?:age)?(?:(?:\s+|\s*-\s*)points?)?|percent(?:age)?(?:\s+|\s*-\s*)points?|basis(?:\s+|\s*-\s*)points?)(?![\p{L}\p{M}])/iu.source
const percentage = '(?:' + percentageMultiWord + '|(?:percent(?:age)?|bp)(?![\\p{L}\\p{M}]))'
// Hours turn watts into energy and amperes into charge. Prefer the full unit over
// the generic word matcher, including a hyphen split across OCR tokens.
const electricalMultiWord = /(?:pico|nano|micro|milli|centi|deci|kilo|mega|giga|tera|peta|exa)?(?:watts?|amp(?:ere)?s?)(?:\s*-\s*|\s+)hours?(?![\p{L}\p{M}])/iu.source
const electricalUnit = /(?:pico|nano|micro|milli|centi|deci|kilo|mega|giga|tera|peta|exa)?(?:watts?|amp(?:ere)?s?)(?:(?:\s*-\s*|\s+)hours?)?(?![\p{L}\p{M}])/iu.source
// Recognize decimal and binary storage/rate symbols before the generic
// word matcher. A unit may be a single token (Mbps) or start a ratio (Mb/s).
const dataUnit = /(?:(?:[kmgtpezyrq]i?)?(?:bps|b|bits?|bytes?)|(?:kilo|mega|giga|tera|peta|exa|zetta|yotta|ronna|quetta|kibi|mebi|gibi|tebi|pebi|exbi|zebi|yobi|robi|quebi)(?:bits?|bytes?))(?![\p{L}\p{M}])/iu.source
const geometricOrTemperatureUnit = /(?:degrees?(?:\s+|\s*-\s*)(?:fahrenheit|celsius|centigrade|kelvin|[CFK])|(?:square|cubic)(?:\s+|\s*-\s*)(?:(?:kilo|deci|centi|milli|micro|nano)?met(?:er|re)s?|inch(?:es)?|foot|feet|yards?|miles?|[kcdm]?m|in|ft|yd|mi))(?![\p{L}\p{M}])/iu.source
const measurePhrase = '(?:' + electricalUnit + '|' + dataUnit + '|' + geometricOrTemperatureUnit + ')'
const namedUnitBase = /(?:(?:kilo|milli|centi|micro)?(?:grams?|met(?:er|re)s?|lit(?:er|re)s?|seconds?)|ounces?|(?:metric\s+)?tons?|tonnes?|hours?|minutes?|days?|weeks?|months?|quarters?|years?|inch(?:es)?|foot|feet|yards?|miles?|acres?|hectares?|degrees?|volts?|joules?|pascals?|hertz|gallons?)(?![\p{L}\p{M}])/iu.source
const namedUnit = new RegExp('^(?:' + measurePhrase + '|' + percentage + '|' + duration + '|pounds?(?![\\p{L}\\p{M}])|' + namedUnitBase + ')', 'iu')
// Case-insensitive deduplicated copy of spacedUnit for use inside `scaledMeasure`
// (which compiles with the `iu` flag). Eliminates `L`/`l`, `H`/`h`, `pA`/`Pa`,
// `aH`/`Ah`, `eV`/`eV`, `fT`/`ft`, and `da`+`h`/`d`+`ah` collisions.
const spacedUnitCI = /(?:°(?:\s*[cfk])?|(?:[acdefghkmnpqrtuyzμ]|da)(?:g|m|s|a|k|mol|cd|hz|n|j|w|c|v|f|Ω|wb|t|h|lm|lx|bq|gy|sv|kat|l|wh)|(?:da)(?:pa|ah|ev)|(?:[acdefghkmnpqrtuyzμ])(?:pa|ev)|(?:[acefghkmnpqrtuyzμ])ah|(?:g|m|s|a|k|mol|cd|hz|n|j|w|c|v|f|Ω|wb|t|h|lm|lx|bq|gy|sv|kat|l|wh|min|hr|lbs?|oz|yd|mi|mph|rpm|ppm|kph|bar|psi))(?![\p{L}\p{M}])/iu.source
const wordUnit = '(?!' + unsegmented + ')' + /[°\p{L}]/u.source + '(?:(?!' + unsegmented + ')' + /[°\p{L}\p{M}]/u.source + ')*'
// Magnitudes also qualify physical measures, not just currency. Only
// consume a recognized unit so "5 million people" can still end at million.
// Exclude `pounds?` here because `scaledCurrency` already matches it.
const scaledMeasure = '(?:' + scaleWord + ')\\s+(?:' + measurePhrase + '|' + percentage + '|' + duration + '|' + namedUnitBase + '|' + spacedUnitCI + ')'
// Keep every branch of unitFactor pairwise disjoint from wordUnit so repeated
// compound chains (`unitChain`) never backtrack exponentially. Single-token
// Latin/Greek units (including `b`, `bps`, `watt`, `percent`, `°C`) are matched
// once by `wordUnit`; only multi-word phrases requiring whitespace/hyphen,
// symbol units, and unsegmented-script units sit alongside it.
const multiWordMeasure = '(?:' + electricalMultiWord + '|' + geometricOrTemperatureUnit + '|' + duration + '|' + percentageMultiWord + '|metric\\s+tons?(?![\\p{L}\\p{M}]))'
const unitFactor = '(?:' + scaledMeasure + '|[%‰‱٪]|°\\s+[CFK]|' + scaledCurrency + '|' + multiWordMeasure + '|' + unitName + '|' + wordUnit + ')' + unitPower
// A denominator may include a scale, as in mg/100 mL or % per 30 days.
// Keep the scale next to the unit, separate from ordinary numeric fractions.
const denominatorScale = /(?:\p{N}+(?:[.,]\p{N}+)*\s*)?/u.source
const unitOperator = /(?:\s*[/⁄∕·⋅×*]\s*|\s+per\s+)/u.source + denominatorScale
/** @param {string} factor */
const unitChain = (factor) => factor + '(?:' + unitOperator + factor + '){0,8}'
const groupedUnit = String.raw`(?:\(\s*${unitChain(unitFactor)}\s*\)|\[\s*${unitChain(unitFactor)}\s*\])` + unitPower
const compoundUnit = unitChain('(?:' + unitFactor + '|' + groupedUnit + ')')
// An amount can have a denominator without a named numerator ($50/month).
// Keep a grouped measurement together without consuming a trailing [K1].
const rate = /(?:[/⁄∕]\s*|per\s+)/u.source + denominatorScale + compoundUnit
const measuredUnit = '(?:' + rate + '|' + compoundUnit + ')'
const startsRate = new RegExp('^' + rate, 'iu')
const startsGroup = new RegExp(/^(?=[([][^\])]*?(?:[/⁄∕·⋅×*]|\sper\s))/u.source + groupedUnit, 'iu')
const unitExpression = new RegExp(/\p{N}\s*(?:-\s*)?/u.source + measuredUnit, 'giu')
// At a range or tolerance sign, the entire preceding measure belongs to
// the same quantity, including grouped denominators and symbolic suffixes.
const quantityEnd = new RegExp(String.raw`\p{N}(?:\s*(?:-\s*)?(?:${measuredUnit}|[%‰‱٪′″\p{Sc}]+))?$`, 'iu')

// Look for a numeric operator first. A compound unit can occupy many OCR
// boxes, so a quote may stop well before the sign (5 mg/kg/day ± 1 mg/kg/day).
// Keep the scan bounded and preserve original offsets for the viewer.
/** @param {string} source @param {number} left @param {number} right */
function splitsQuantity(source, left, right) {
  const tail = source.slice(right, right + 96)
  if (!/[±∓+/⁄∕−\p{Pd}~∼.to至到\p{Sc}]$/iu.test(source.slice(Math.max(0, left - 2), left).normalize('NFKC'))
    && !/[±∓+−\p{Pd}~∼.～…至到]|to/iu.test(tail)
    && !currencyEnd.test(source.slice(Math.max(0, left - 12), left))) return false
  // Preserve spaces between words and digits. Otherwise a page label on
  // the next line ("Revenue 42\nPage 1-2") looks like a unit on 42.
  /** @param {string} s */
  const normalized = (s) => boundarySigns(normalizeCitationGlyphs(s)).replace(/\s+/gu, ' ')
  const prefix = normalized(source.slice(Math.max(0, left - 96), left))
  const value = prefix + (left < right ? ' ' : '') + normalized(tail)
  for (const sign of value.matchAll(rangeOperator)) {
    if (sign.index + sign[0].length < prefix.length) continue
    const amount = quantityEnd.exec(value.slice(0, sign.index).trimEnd())
    if (amount && amount.index < prefix.length) return true
  }
  return false
}

/** @param {string} source @param {number} left @param {number} right @param {string} before @param {string} suffix */
function splitsUnit(source, left, right, before, suffix) {
  if (!/[%‰‱٪\p{L}\p{M}\p{N}°/⁄∕·⋅×*^+±(){}\[\]-]$/u.test(before)) return false
  const next = boundarySigns(normalizeCitationGlyphs(suffix))
  // Match compatibility units such as ℃ and ㎎ in the same form as PDF and OCR.
  const unit = next.replace(/^-\s*/u, '')
  if (/\p{N}$/u.test(before) && (startsRate.test(unit) || startsGroup.test(unit) || recognizedUnit.test(unit) || spacedUnit.test(unit) || namedUnit.test(unit) || magnitude.test(unit)
    || (left === right && /^[°\p{Script=Latin}\p{Script=Greek}]/u.test(next)))) return true
  if (!/^[\p{L}\p{M}\p{N}°/⁄∕·⋅×*^⁺⁻+(){}\[\]-]/u.test(next)) return false
  const prefix = boundarySigns(normalizeCitationGlyphs(source.slice(Math.max(0, left - 96), left)))
  // Keep indices in this bounded copy. Never move the actual source offsets.
  const end = prefix.length + Number(left !== right)
  const sample = prefix + (left === right ? '' : ' ') + next
  for (const match of sample.matchAll(unitExpression)) {
    // Require part of the unit before the break. A number followed by a
    // separate line of prose (e.g. "Revenue 42\nPage 1") is still complete.
    if (match.index + 1 < prefix.length && match.index + match[0].length > end) return true
  }
  return false
}

const namedDateEnd = /\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{1,2},?\s+\d{4}$/i

// A literal substring can reverse the meaning of a number. Check both
// edges against the original source, including signs split by PDF spacing.
// Bookkeeping parentheses carry no sign: "(500)" means minus 500. Only the
// amount, its sign and its currency belong inside such a pair.
// Keep quantifiers non-overlapping (`(?:\s*[\p{N}.,])*`) so whitespace runs
// never backtrack quadratically.
const MAX_ENCLOSED_AMOUNT_SCAN = 96
const bareAmount = new RegExp(
  '^(?:\\(+\\s*)?(?:[+±\\-]\\s*)?(?:' + currencySignedPrefix + '|\\p{Sc}(?:\\s*[+±\\-])?\\s*)?'
  + '\\p{N}(?:\\s*[\\p{N}.,])*(?:\\s*(?:[%‰‱٪′″]|' + scaledCurrency + '|' + scaleWord + '|' + currencyWord + '))?$',
  'iu',
)

/** Whether the bracket closed at `end` holds an amount alone, on one row.
 * @param {string} source @param {number} end */
function enclosesAmount(source, end) {
  const windowStart = Math.max(0, end - MAX_ENCLOSED_AMOUNT_SCAN)
  const slice = source.slice(windowStart, end)
  const open = slice.lastIndexOf('(')
  if (open < 0) return false
  const content = slice.slice(open + 1)
  return !/[\r\n\u2028\u2029]/u.test(content) && bareAmount.test(boundaryText(content.trim()))
}

/** Whether the bracket opened just before `start` holds an amount alone, on one row.
 * @param {string} source @param {number} start */
function enclosesAmountFrom(source, start) {
  const slice = source.slice(start, start + MAX_ENCLOSED_AMOUNT_SCAN + 1)
  const close = slice.indexOf(')')
  if (close < 0) return false
  const content = slice.slice(0, close)
  return !/[\r\n\u2028\u2029]/u.test(content) && bareAmount.test(boundaryText(content.trim()))
}

/** @param {string} source @param {number} at */
export function splitsNumber(source, at) {
  if (!at || at === source.length) return false
  let left = at, right = at
  while (left && /\s/u.test(source[left - 1])) left--
  while (right < source.length && /\s/u.test(source[right])) right++
  // Office extraction uses tabs between cells. A sign, unit or currency
  // in a neighboring column cannot qualify the value in this cell.
  const gap = source.slice(left, right)
  if (gap.includes('\t')) return false
  // Only numeric row breaks survive whitespace folding. Raw PDF and OCR
  // runs can still contain ordinary wraps, so use the same test here.
  if (/[\r\n\u2028\u2029]/u.test(gap)) {
    const prior = source.slice(Math.max(0, left - 2), left)
    if (joinCitationRows(prior + '\n' + source.slice(right, right + 24))[prior.length] === '\n') return false
  }
  const start = Math.max(0, left - 96)
  const prefix = source.slice(start, left)
  const columnStart = Math.max(prefix.lastIndexOf('\t'), prefix.lastIndexOf('\n'))
  const columnEnd = source.slice(right, right + 96).search(/[\n\t]/u)
  if (columnStart >= 0 || columnEnd >= 0) {
    const offset = columnStart < 0 ? 0 : start + columnStart + 1
    source = source.slice(offset, columnEnd < 0 ? undefined : right + columnEnd)
    left -= offset
    right -= offset
  }
  const before = boundaryText(source.slice(Math.max(0, left - 4), left))
  const suffix = source.slice(right, right + 96)
  // A date ending a sentence often runs into a numbered paragraph in
  // flattened court records. Require both a named calendar date and a
  // complete list marker before relaxing the split-decimal guard.
  const stop = source[left - 1] === '.' ? left - 1 : left
  if (/^\.\s+\d{1,3}[.)]\s+\p{L}/u.test(source.slice(stop, right + 24)) &&
      namedDateEnd.test(prefix.endsWith('.') ? prefix.slice(0, -1) : prefix)) return false
  // An em dash between dated clauses is not a hyphenated unit. Keep
  // numeric ranges and signed amounts subject to the normal rules.
  if (prefix.endsWith('—') && /^\p{Lu}\p{Ll}{2,}\b/u.test(suffix) && namedDateEnd.test(prefix.slice(0, -1))) return false
  // Inspect raised and lowered signs before NFKC makes them ordinary signs.
  if (/\p{N}$/u.test(before) && /^(?:[⁺⁻₊₋]\s*)?[⁰¹²³⁴⁵⁶⁷⁸⁹₀-₉]/u.test(suffix)) return true
  if (splitsUnit(source, left, right, before, suffix)) return true
  const after = boundaryText(suffix)
  // A standalone currency code may follow this price or prefix the next.
  // Leave the preceding amount independent when a new price starts here.
  if (/\p{N}$/u.test(before) && denomination.test(after) && !currencyAmount.test(after)) return true
  if (/^[+±-]?\s*(?:[.,]\s*)?\p{N}/u.test(after) &&
    denominationBefore.test(boundaryText(source.slice(Math.max(0, left - 24), left)))) return true
  // A cut anywhere inside US$, USD or another currency prefix can
  // change the denomination as well as drop the leading sign.
  if (/[a-z]$/iu.test(before) && /^[a-z\p{Sc}]/iu.test(after)) {
    const context = boundaryText(source.slice(Math.max(0, left - 32), left))
    const prefix = context.match(/[a-z]+$/iu)?.[0]
    if (prefix && currencyAmount.test(prefix + (left === right ? '' : ' ') + after)) return true
    if (/[+±-]\s*[a-z]{1,3}$/iu.test(context) && /^\p{Sc}\s*[+±-]?\s*(?:[.,]\s*)?\p{N}/u.test(after)) return true
  }
  if (/[+±<>=~∼-≿⩦-⪯-]$/u.test(before) && currencyAmount.test(after)) return true
  if (/^(?:[.,]\s*)?\p{N}/u.test(after) && signedCurrencyEnd.test(boundaryText(source.slice(Math.max(0, left - 96), left)))) return true
  if (/^[+±-]\s*(?:[.,]\s*)?\p{N}/u.test(after) && currencyEnd.test(boundaryText(source.slice(Math.max(0, left - 12), left)))) return true
  // Parentheses can mark negative amounts, but only around the amount
  // itself. Both opening and closing brackets around an aside or identifier,
  // as in "(2026 audit report)", "(SN-9941-K8)", or "(CAD-250)", split nothing.
  // Comparisons and unit signs change the meaning even when a PDF puts them
  // in separate text runs. Unicode has several families of comparison,
  // equality and approximation operators. NFKC leaves both single-bar and
  // double-bar variants intact.
  if (before.endsWith('(') && enclosesAmountFrom(source, right)) return true
  if (/[!<>=~∼-≿⩦-⪯]$/u.test(before) && /^(?:[+±-]|\p{Sc}|(?:[.,]\s*)?\p{N}|[=<>∼-≿⩦-⪯])/u.test(after)) return true
  const closeTail = boundaryText(source.slice(Math.max(0, left - 24), left))
  if ((/[\p{N}%‰‱٪\p{Sc}]$/u.test(before) || currencyEnd.test(closeTail) || scaleWordEnd.test(closeTail))
    && /^\)/u.test(after) && enclosesAmount(source, left)) return true
  // A mixed fraction can span distinct words, lines or PDF runs.
  if (/\p{N}$/u.test(before) && /^\p{N}+\s*[/⁄∕]\s*\p{N}/u.test(after)) return true
  // PDF and OCR normalization can turn thin digit-group separators into
  // ordinary spaces. A three-digit group is ambiguous, so decline the box.
  if (/\p{N}$/u.test(before) && /^\p{N}{3}(?!\p{N})/u.test(after)
    && !/[\t\r\n\u2028\u2029]/u.test(source.slice(left, right))) return true
  // Numeric separators may be isolated in a PDF run. Apostrophes and
  // Arabic separators, fractions, times and ratios join adjacent digits.
  if (/\p{N}$/u.test(before) && /^['’ʼ٬٫/⁄∕:∶]\s*\p{N}/u.test(after)) return true
  if (/^['’ʼ٬٫/⁄∕:∶]$/u.test(before.slice(-1)) && /^\p{N}/u.test(after)
    && /\p{N}$/u.test(source.slice(Math.max(0, left - 96), left - 1).trimEnd())) return true
  // Some ledgers put the debit sign after the amount, on the same row. A
  // sign that starts a later line is a list marker or a hyphenated clause.
  // A multiplication by a power of ten is also part of the value, even in
  // separate runs.
  if (/^[+±-](?=$|[\s.,;:)\]])/u.test(after) && !/[\r\n\u2028\u2029]/u.test(gap) && quantityEnd.test(
    boundarySigns(normalizeCitationGlyphs(source.slice(Math.max(0, left - 96), left)))
  )) return true
  const scale = /^10\s*(?:(?:[⁺⁻]\s*)?[⁰¹²³⁴⁵⁶⁷⁸⁹]|(?:\^|\*\*)\s*[({]?\s*[+±-]?\s*\p{N})/u
  // Check both boundaries, including a quote that starts at the sign.
  if (splitsQuantity(source, left, right)) return true
  if (/\p{N}$/u.test(before) && /^[×·⋅•xX*]/u.test(suffix) && scale.test(boundarySigns(suffix.slice(1).trimStart()))) return true
  if (/[×·⋅•xX*]$/u.test(before) && scale.test(boundarySigns(suffix))
    && /\p{N}$/u.test(source.slice(Math.max(0, left - 96), left - 1).trimEnd())) return true
  // Keep a scientific or caret exponent attached even across PDF runs.
  if (/\p{N}$/u.test(before) && /^(?:[Ee^]|\*\*)\s*(?:[({]\s*)?(?:[+±-]\s*)?\p{N}/u.test(after)) return true
  if (/(?:[Ee^]|\*\*)$/u.test(before) && /^(?:[({]\s*)?(?:[+±-]\s*)?\p{N}/u.test(after)
    && /\p{N}$/u.test(source.slice(Math.max(0, left - 96), left - (before.endsWith('**') ? 2 : 1)).trimEnd())) return true
  // TeX can wrap the exponent in braces. A quote must include the
  // base and closing delimiter even when individual runs are spaced apart.
  if (before.endsWith('{') && /^(?:[+±-]\s*)?\p{N}/u.test(after)
    && /(?:\^|\*\*)$/u.test(source.slice(Math.max(0, left - 96), left - 1).trimEnd())) return true
  if (/\p{N}$/u.test(before) && after.startsWith('}')
    && /(?:\^|\*\*)\s*\{\s*(?:[+±-]\s*)?[\p{N}.,]+$/u.test(boundaryText(source.slice(Math.max(0, left - 64), left)))) return true
  // The separator and the following digits can occupy separate boxes.
  if (/[.,]$/u.test(before) && /^\p{N}/u.test(after)) {
    const prefix = boundaryText(source.slice(Math.max(0, left - 32), left - 1))
    if (left === right || !prefix || /\s$/u.test(prefix) || /[\p{N}+±\p{Sc}-]$/u.test(prefix.trimEnd())) return true
  }
  if (/^[.,]/u.test(after) && /[+±\p{Sc}-]$/u.test(before)
    && /^\p{N}/u.test(source.slice(right + 1, right + 32).trimStart().normalize('NFKC'))) return true
  if (/\p{N}$/u.test(before) && /^[.,]/.test(after)
    && /^\p{N}/u.test(source.slice(right + 1, right + 32).trimStart().normalize('NFKC'))) return true
  if (/^\p{N}/u.test(after)) {
    if (/[+±\p{Sc}-]$/u.test(before) || /\p{N}[.,]$/u.test(before)) return true
    if (left === right && /\p{N}$/u.test(before)) return true
  }
  if (/^[.,]\p{N}|^[%‰‱٪]/u.test(after) && /\p{N}$/u.test(before)) return true
  // A trailing currency belongs to this amount unless it prefixes the
  // next number. Match the OCR tokenizer's currency suffix rule.
  if (/\p{N}$/u.test(before) && /^\p{Sc}(?![ \t]*(?:[+±-][ \t]*)?(?:[.,][ \t]*)?\p{N})/u.test(after)) return true
  // The minus, currency, decimal separator and digits may each be their
  // own run. Never detach a leading sign from a currency symbol.
  return (/^\p{Sc}/u.test(after) && /[+±-]$/u.test(before))
    || (/^[+±-]/u.test(after) && /\p{Sc}$/u.test(before))
}

/** @param {string} source @param {number} start @param {number} end */
export function completeCitationRange(source, start, end) {
  return !splitsNumber(source, start) && !splitsNumber(source, end)
}
