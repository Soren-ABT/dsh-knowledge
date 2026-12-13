/** Render a narrow, data-only subset of chart fences. Unsupported diagrams
 * stay readable as code, including their exact data and units. */
interface Series { title: string; labels: string[]; values: number[] }

function series(language: string, source: string): Series | undefined {
  if (language === 'mermaid') {
    const lines = source.split('\n').map(line => line.trim()).filter(Boolean)
    const pie = /^pie(?:\s+showData)?(?:\s+title\s+(.+))?$/i.exec(lines.shift() ?? '')
    if (!pie) return undefined
    const data: Series = { title: pie[1] ?? '', labels: [], values: [] }
    if (!data.title && /^title\s+/i.test(lines[0] ?? '')) data.title = lines.shift()!.slice(6).trim()
    for (const line of lines) {
      const entry = /^"([^"]+)"\s*:\s*(\d+(?:\.\d+)?)$/.exec(line)
      if (!entry) return undefined
      data.labels.push(entry[1]!)
      data.values.push(Number(entry[2]))
    }
    return data
  }
  if (language !== 'chart') return undefined
  try {
    const spec = JSON.parse(source)
    if (spec.type && spec.type !== 'bar') return undefined
    const data = spec.data ?? spec
    if (data.datasets && data.datasets.length !== 1) return undefined
    return { title: spec.title ?? data.datasets?.[0]?.label ?? '', labels: data.labels, values: data.datasets?.[0]?.data ?? data.values }
  } catch { return undefined }
}

export function sourceChart(language: string, source: string, escape: (s: string) => string): string | undefined {
  const data = series(language, source)
  if (!data || !Array.isArray(data.labels) || !Array.isArray(data.values) || typeof data.title !== 'string') return undefined
  const { labels, values, title } = data
  if (!labels.length || labels.length > 64 || labels.length !== values.length ||
    labels.some(label => typeof label !== 'string' || !label.trim()) || values.some(n => !Number.isFinite(n) || n < 0)) return undefined
  const max = Math.max(...values)
  if (!max) return undefined
  const rows = labels.map((label, i) => {
    const value = values[i]!
    return '<tr><th scope="row">' + escape(label) + '</th><td><span aria-hidden="true" style="width:' +
      (value / max * 100) + '%"></span></td><td>' + value + '</td></tr>'
  })
  return '<table class="kb-source-chart">' + (title ? '<caption>' + escape(title) + '</caption>' : '') +
    '<tbody>' + rows.join('') + '</tbody></table>'
}
