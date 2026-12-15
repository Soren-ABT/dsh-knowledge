import { parentPort, threadId } from 'node:worker_threads'

parentPort.on('message', ({ id, data }) => {
  if (data[0] === 0xff) return
  if (data[0] === 0xfe) process.exit(86)
  const text = `${threadId}:${data.buffer.byteLength}:${Buffer.from(data).toString('hex')}`
  parentPort.postMessage({ id, ok: true, text })
})
