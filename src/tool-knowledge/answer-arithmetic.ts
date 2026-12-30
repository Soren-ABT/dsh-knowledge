/** Check explicit decimal equations in a draft without evaluating code or
 * silently rounding. Units, time-of-day, word problems and approximations
 * remain the semantic auditor's responsibility. */
type Fraction = [bigint, bigint]
function decimal(token: string): Fraction {
  const [integer, fraction = ''] = token.split('.')
  return [BigInt(integer + fraction), 10n ** BigInt(fraction.length)]
}

function expression(input: string): Fraction | undefined {
  const tokens = input.match(/\d+(?:\.\d+)?|[^\s]/gu) ?? []
  if (!tokens.length || tokens.length > 64) return
  let index = 0
  function parse(priority: number): Fraction | undefined {
    const negative = tokens[index] === '-'
    if (negative) index++
    const token = tokens[index++]
    let value: Fraction
    if (token === '(') {
      const nested = parse(1)
      if (!nested || tokens[index++] !== ')') return
      value = nested
    } else if (token && /^\d/u.test(token)) value = decimal(token)
    else return
    let [a, b] = value
    if (negative) a = -a
    while (index < tokens.length) {
      const op = tokens[index]
      const level = op === '+' || op === '-' ? 1 : op === '*' || op === '/' ? 2 : 0
      if (priority > level) break
      index++
      const other = parse(level + 1)
      if (!other) return
      const [c, d] = other
      if (!b || !d) return [0n, 0n]
      if (op === '*') [a, b] = [a * c, b * d]
      else if (op === '/') [a, b] = [a * d, b * c]
      else [a, b] = [a * d + (op === '+' ? b * c : -b * c), b * d]
    }
    return [a, b]
  }
  const value = parse(1)
  return index === tokens.length ? value : undefined
}

export function contradictsArithmetic(text: string): boolean {
  const normalized = text.replace(/[０-９＋－＝＊／．（）]/gu, ch => ch.normalize('NFKC'))
    .replaceAll('×', '*').replaceAll('÷', '/').replaceAll('−', '-').replace(/\.(?=\s)/gu, '。')
  for (const match of normalized.matchAll(/[\d.()+*/=\s-]+/gu)) {
    const equation = match[0].trim().replace(/\.$/u, '')
    if (equation.length > 160 || !equation.includes('=') || !/\d\s*[+*/-]/u.test(equation)) continue
    // Do not compare a proper substring of a time, a percentage or a
    // comma-separated quantity as though it were the complete equation.
    const before = normalized.slice(0, match.index)
    const after = normalized.slice(match.index + match[0].length)
    if (/(?:\d[:,]|[A-Za-z_$%≈²³^])$/u.test(before) || /^(?:[:,]\d|[%²³^]|[Ee][+-]?\d)/u.test(after)) continue
    const sides = equation.split('=').map(expression)
    if (sides.some(side => !side)) continue
    const [a, b] = sides[0]!
    if (sides.some(side => !side![1] || a * side![1] !== side![0] * b)) return true
  }
  return false
}
