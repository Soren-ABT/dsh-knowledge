// Only the public research turn and the small tool vocabulary from
// modelDecisions cross this boundary. The chat model still writes the answer.
import { readFile } from 'node:fs/promises'
import { request as plain } from 'node:http'
import { request as secure } from 'node:https'

const MAX_ACTION_CHARACTERS = 48_000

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

export async function jsonRequest(url, options, data, onOutput, onUsage) {
  return new Promise((resolve, reject) => {
    const send = url.protocol === 'https:' ? secure : plain
    const req = send(url, options, (res) => {
      const queueMs = queueDelay(res)
      if (queueMs !== undefined) onUsage?.({ queueMs })
      if (onOutput && res.statusCode === 200 && /^text\/event-stream\b/i.test(res.headers['content-type'] ?? '')) {
        return readAction(res, onOutput).then(resolve, reject)
      }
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
    if (onUsage) {
      const sent = performance.now()
      req.on('information', info => {
        if (info.statusCode === 102) onUsage({ queued: true, queueMs: Math.round(performance.now() - sent) })
      })
    }
    req.end(data)
  })
}

function queueDelay(res) {
  const delay = Number(res.headers?.['x-inference-queue-ms'])
  return Number.isSafeInteger(delay) && delay >= 0 ? delay : undefined
}

// Consume just the structured action. Only a count leaves the stream while
// the model is generating. No private model text goes into activity records.
export async function readAction(res, onOutput) {
  const decoder = new TextDecoder()
  let pending = '', name = '', args = '', finish, ended = false, size = 0, count = 0, usage
  let invalid
  for await (const bytes of res) {
    size += bytes.length
    if (size > 8 * 1024 * 1024) throw Error('Planner stream exceeds the response limit')
    pending += decoder.decode(bytes, { stream: true })
    let end
    while ((end = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, end).trim()
      pending = pending.slice(end + 1)
      if (!line.startsWith('data:')) continue
      if (ended) throw Error('Unexpected planner data')
      const data = line.slice(5).trim()
      if (data === '[DONE]') { ended = true; continue }
      const frame = JSON.parse(data)
      // OpenAI-compatible engines can put the counters in a separate final
      // frame with an empty choices array.
      if (frame.usage) usage = frame.usage
      const choice = frame.choices?.[0]
      if (!choice) continue
      const delta = choice.delta ?? {}
      const text = delta.reasoning_content ?? delta.reasoning ?? delta.content
      if (typeof text === 'string') count += text.length
      for (const call of delta.tool_calls ?? []) {
        // Consume the bounded stream for usage without retaining invalid
        // actions or executing a prefix, even with parallel_tool_calls=false.
        if (invalid) continue
        const namePart = call.function?.name ?? ''
        const fragment = call.function?.arguments ?? ''
        if (call.index !== 0 || typeof namePart !== 'string' || typeof fragment !== 'string') {
          invalid = call.index > 0 ? 'multiple calls' : 'malformed call'
          continue
        }
        count += fragment.length
        if (args.length + fragment.length > MAX_ACTION_CHARACTERS || name.length + namePart.length > 128) {
          invalid = 'oversized call'
          continue
        }
        name += namePart
        args += fragment
      }
      if (count) onOutput(count)
      if (choice.finish_reason) finish = choice.finish_reason
    }
  }
  if (invalid) {
    const error = new Error('Expected one planner action')
    error.code = 'INVALID_PLANNER_ACTION'
    error.reason = invalid
    error.usage = usage
    throw error
  }
  if (!ended || (pending + decoder.decode()).trim() || !['tool_calls', 'stop', 'length'].includes(finish))
    throw Error('Incomplete planner response')
  return { queueMs: queueDelay(res), usage, choices: [{ finish_reason: finish, message: { tool_calls: [{ function: { name, arguments: args } }] } }] }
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
        stream: Boolean(options.onOutput),
        ...(options.onOutput && options.onUsage && { stream_options: { include_usage: true } }),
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
        parallel_tool_calls: false,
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
            'x-inference-user': options.plannerPrincipal ? 'research-' + options.plannerPrincipal : 'knowledge-planner',
            'x-inference-capabilities': 'research',
            'x-inference-policy': 'pinned',
            'x-inference-priority': 'background',
            ...(options.onUsage && { 'x-inference-queue-progress': '1' }),
          },
        },
        body,
        options.onOutput,
        options.onUsage,
      ).catch(error => {
        if (!options.signal?.aborted && error.code === 'INVALID_PLANNER_ACTION') {
          console.warn('Knowledge planner discarded ' + error.reason)
          return { usage: error.usage, choices: [] }
        }
        // Record a bounded protocol diagnosis only, never the request, tool
        // arguments, source text or the model's private reasoning.
        if (!options.signal?.aborted) {
          const known = ['Expected one planner action', 'Incomplete planner response', 'Unexpected planner data',
            'Planner stream exceeds the response limit']
          console.warn('Knowledge planner request failed', known.includes(error.message) ? error.message :
            error instanceof SyntaxError ? 'invalid frame' : 'transport or endpoint error')
        }
        throw error
      })
      options.onUsage?.({
        inputTokens: result?.usage?.prompt_tokens, outputTokens: result?.usage?.completion_tokens,
      })
      const choice = result?.choices?.[0]
      const calls = choice?.message?.tool_calls
      if (choice?.finish_reason === 'length') {
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
        return
      }
      if (
        calls?.length !== 1 ||
        !options.tools.some((t) => t.name === calls[0]?.function?.name) ||
        typeof calls[0].function.arguments !== 'string' ||
        calls[0].function.arguments.length > MAX_ACTION_CHARACTERS
      ) {
        // Use the same invalid-decision path as the in-process planner.
        // It sends corrective feedback and bounds retries, even on step 1.
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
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
