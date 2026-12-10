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
    const slow = Array.isArray(request.texts) && request.texts[0] === 'slow'
    const delay = slow ? 5_000 : 200
    setTimeout(() => {
      const vectors = request.texts.map(() => Array.from({ length: 1024 }, (_, index) => index === 0 ? 1 : 0))
      process.stdout.write(JSON.stringify({ id: request.id, vectors, dims: 1024, device: 'CPU' }) + '\n')
    }, delay)
  }
})
