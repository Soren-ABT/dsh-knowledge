// Minimal stand-in for ov_embed.py: line-delimited {id,texts} in, vectors out.
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  let newline = buffer.indexOf('\n')
  while (newline >= 0) {
    const line = buffer.slice(0, newline)
    buffer = buffer.slice(newline + 1)
    newline = buffer.indexOf('\n')
    if (line.trim() === '') continue
    const request = JSON.parse(line)
    if (request.texts[0] === 'null') { process.stdout.write('null\n'); continue }
    const slow = Array.isArray(request.texts) && request.texts[0] === 'slow'
    const delay = slow ? 5_000 : 200
    setTimeout(() => {
      const vectors = request.texts.map(() => Array.from({ length: 1024 }, (_, index) => index === 0 ? 1 : 0))
      const payload = { id: request.id, vectors, dims: 1024, device: 'CPU' }
      if (request.format === 'f32le' && request.texts[0].startsWith('binary')) {
        const bytes = Buffer.alloc(request.texts.length * 8)
        request.texts.forEach((_, index) => bytes.writeFloatLE(index + 0.25, index * 8))
        if (request.texts[0] === 'binary-nan') bytes.writeFloatLE(Number.NaN)
        delete payload.vectors
        payload.dims = 2
        payload.vectorsF32 = request.texts[0] === 'binary-short' ? 'AA==' : bytes.toString('base64')
      }
      process.stdout.write(JSON.stringify(payload) + '\n')
    }, delay)
  }
})
