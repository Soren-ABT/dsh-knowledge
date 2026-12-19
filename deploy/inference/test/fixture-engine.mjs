import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const [port, modelPath, model, plannerGate] = process.argv.slice(2);
const label = readFileSync(modelPath, 'utf8').trim();
if (label === 'bad-engine') process.exit(2);
const device = process.env.CUDA_VISIBLE_DEVICES;

createServer(async (req, res) => {
  if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
    res.writeHead(404).end();
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks));
  if (request.model !== model) { res.writeHead(400).end(); return; }
  const content = request.messages[0]?.content;
  const completion = content === 'echo-budget' ? JSON.stringify(request) : `${label}/${device}`;
  const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };
  if (content === 'one-token' && request.max_tokens === 1) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model, choices: [{ message: { role: 'assistant', content: 'The' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } }));
    return;
  }
  if (!request.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (content === 'stall-mid-body') {
      res.write('{');
      return;
    }
    if (content === 'oversized-mid-body') {
      res.write(Buffer.alloc(16_777_217, ' '));
      return;
    }
    if(request.tools?.[0]?.function?.name==='lookup_plan'){
      res.end(JSON.stringify({model,choices:[{message:{role:'assistant',tool_calls:[{id:'plan',type:'function',function:{name:'lookup_plan',arguments:'{}'}}]},finish_reason:'tool_calls'}],usage}))
      return
    }
    res.end(JSON.stringify({ model, choices: [{ message: { role: 'assistant', content: completion }, finish_reason: 'stop' }], usage }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (content === 'stall-before-body') {
    res.flushHeaders();
    return;
  }
  const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: 'test', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  if (request.tools?.some(tool => tool.function.name === 'search_library')) {
    // Hold the first planner slot until the test has placed the other requests.
    while (!res.destroyed && plannerGate && existsSync(plannerGate)) await delay(10);
    if (res.destroyed) return;
    const turn = JSON.parse(request.messages[1].content);
    const quote = 'needle invoice policy';
    const planned = turn.plan.length > 0;
    const name = planned ? 'finish_research' : 'search_library';
    const args = planned
      ? { findings: [{ source: turn.evidence.find(row => row.text.includes(quote))?.source, quote, claim: 'Policy located' }], gaps: [] }
      : { query: quote, plan: ['Locate the invoice policy'] };
    send({ tool_calls: [{ index: 0, id: 'plan', type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
    send({}, 'tool_calls');
    res.end(`data: ${JSON.stringify({ model, choices: [], usage })}\n\ndata: [DONE]\n\n`);
    return;
  }
  send(content === 'crash' ? { tool_calls: [{ index: 0, id: 'fixture', type: 'function', function: { name: 'record', arguments: '{}' } }] } : { content: completion });
  const timer = setTimeout(() => {
    if (content === 'crash') process.exit(3);
    if (content === 'socket-loss') {
      res.destroy();
      return;
    }
    send({ content: ' done' });
    send({}, 'stop');
    res.end(`data: ${JSON.stringify({ model, choices: [], usage })}\n\ndata: [DONE]\n\n`);
  }, content === 'hold' ? 400 : content === 'crash' ? 100 : 35);
  res.on('close', () => clearTimeout(timer));
}).listen(Number(port), '127.0.0.1');
