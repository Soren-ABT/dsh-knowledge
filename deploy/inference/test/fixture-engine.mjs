import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';

const [port, modelPath, model] = process.argv.slice(2);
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
  const completion = `${label}/${device}`;
  const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };
  if (!request.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    if(request.tools?.[0]?.function?.name==='lookup_plan'){
      res.end(JSON.stringify({model,choices:[{message:{role:'assistant',tool_calls:[{id:'plan',type:'function',function:{name:'lookup_plan',arguments:'{}'}}]},finish_reason:'tool_calls'}],usage}))
      return
    }
    res.end(JSON.stringify({ model, choices: [{ message: { role: 'assistant', content: completion }, finish_reason: 'stop' }], usage }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: 'test', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  send(content === 'crash' ? { tool_calls: [{ index: 0, id: 'fixture', type: 'function', function: { name: 'record', arguments: '{}' } }] } : { content: completion });
  const timer = setTimeout(() => {
    if (content === 'crash') process.exit(3);
    send({ content: ' done' });
    send({}, 'stop');
    res.end(`data: ${JSON.stringify({ model, choices: [], usage })}\n\ndata: [DONE]\n\n`);
  }, content === 'hold' ? 400 : content === 'crash' ? 100 : 35);
  res.on('close', () => clearTimeout(timer));
}).listen(Number(port), '127.0.0.1');
