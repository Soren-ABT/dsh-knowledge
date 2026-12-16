// Only the public research turn and the small tool vocabulary from
// modelDecisions cross this boundary. The chat model still writes the answer.
import { readFile } from 'node:fs/promises'
import { request as plain } from 'node:http'
import { request as secure } from 'node:https'

export function serviceOrigin(value) {
  const url = new URL(value)
  if (
    url.origin !== value ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))
    )
  ) {
    throw new Error('Use a canonical HTTPS service origin or loopback HTTP.')
  }
  return url
}

export async function jsonRequest(url, options, data) {
  return new Promise((resolve, reject) => {
    const send = url.protocol === 'https:' ? secure : plain
    const req = send(url, options, (res) => {
      const chunks = []
      let bytes = 0
      res.on('error', reject)
      res.on('data', (chunk) => {
        bytes += chunk.length
        if (bytes > 1024 * 1024) return res.destroy(new Error('Service response exceeded 1 MiB'))
        chunks.push(chunk)
      })
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) throw new Error('Service status ' + res.statusCode)
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch {
          reject(new Error('Invalid service response (HTTP ' + res.statusCode + ')'))
        }
      })
    })
    req.on('error', reject)
    req.end(data)
  })
}

export function planner(config) {
  if (!config.model || !config.tokenFile)
    throw new Error('A planner needs a model and router token file.')
  const endpoint = new URL('/v1/chat/completions', serviceOrigin(config.origin))
  return {
    async *stream(options) {
      if (options.provider !== 'private-router' || options.model !== config.model)
        throw new Error('Unconfigured planning route')
      const secret = (await readFile(config.tokenFile, 'utf8')).trim()
      if (!secret) throw new Error('Empty router credential')
      const body = JSON.stringify({
        model: config.model,
        stream: false,
        max_tokens: options.maxTokens,
        messages: [
          { role: 'system', content: options.system },
          ...options.messages.map((m) => ({
            role: m.role,
            content: m.content.map((part) => part.text).join(' '),
          })),
        ],
        tools: options.tools.map(({ name, description, parameters }) => ({
          type: 'function',
          function: { name, description, parameters },
        })),
        tool_choice: 'required',
      })
      const result = await jsonRequest(
        endpoint,
        {
          method: 'POST',
          signal: options.signal,
          ca: config.caFile ? await readFile(config.caFile) : undefined,
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer ' + secret,
            'x-inference-user': 'knowledge-planner',
            'x-inference-capabilities': 'research',
            'x-inference-policy': 'pinned',
            'x-inference-priority': 'background',
          },
        },
        body,
      )
      const choice = result?.choices?.[0]
      const calls = choice?.message?.tool_calls
      if (choice?.finish_reason === 'length') {
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
        return
      }
      if (
        calls?.length !== 1 ||
        !options.tools.some((t) => t.name === calls[0]?.function?.name) ||
        typeof calls[0].function.arguments !== 'string'
      )
        throw new Error('Expected a single research action')
      yield {
        type: 'block-end',
        index: 0,
        block: {
          type: 'tool-call',
          id: 'kb-action',
          name: calls[0].function.name,
          arguments: calls[0].function.arguments,
        },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    },
  }
}
