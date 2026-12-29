// Only preloaded inside the disposable DSH host. No live model or API key.
import { Socket } from 'node:net'
const connect = Socket.prototype.connect
Socket.prototype.connect = function (...args) {
  const opt = Array.isArray(args[0]) ? args[0][0] : args[0]
  if (opt?.host && !['127.0.0.1', 'localhost', '::1'].includes(opt.host))
    throw Error('isolated fixture: blocked')
  return connect.apply(this, args)
}
const original = globalThis.fetch
globalThis.fetch = async (resource, options = {}) => {
  const url = new URL(resource?.url || resource)
  if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return original(resource, options)
  if (url.pathname === '/models')
    return Response.json({ data: [{ id: 'deepseek-v4-pro', api_capabilities: { anthropic_messages: {} } }] })
  if (!url.pathname.endsWith('/messages')) throw Error('isolated fixture: blocked')
  const body = JSON.parse(options.body ?? (await resource.text()))
  const sdk = [...JSON.stringify(body.system ?? '').matchAll(/tools\.(\w+): \(args:/g)].map(m => m[1])
  console.log('MOCK SDK:', JSON.stringify(sdk))
  console.log('MOCK TOOLS:', JSON.stringify(body.tools?.map(tool => tool.name)))
  const message = {
    type: 'message',
    id: crypto.randomUUID(),
    role: 'assistant',
    model: body.model,
    content: [],
    usage: { input_tokens: 10, output_tokens: 0 },
    stop_reason: null,
    stop_sequence: null,
  }
  const parts = body.messages.flatMap(m => m.content)
  const prompts = parts.filter(p => p.type === 'text' && p.text.includes('[A2A inbound'))
  const prompt = prompts.at(-1)?.text || ''
  const reading = prompt.includes('probe-read')
  const target = reading ? 'read' : /probe-denied:(\w+)/.exec(prompt)?.[1]
  const input = reading ? { file_path: 'fixture.txt' } : {}
  const id = `fixture-${prompts.length}`
  const toolResult = parts.find(p => p.type === 'tool_result' && p.tool_use_id === id)
  let text = 'DSH fixture reply'
  if (prompt.includes('probe-wait')) {
    const signal = options.signal ?? resource.signal
    console.log('FIXTURE_WAIT')
    return new Promise((_, reject) => {
      const abort = () => {
        console.log('FIXTURE_ABORT')
        reject(signal.reason)
      }
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    })
  }
  if (prompt.includes('probe-clarify')) text = '[INPUT_REQUIRED] fixture clarification'
  if (prompt.includes('probe-follow') && parts.some(p => p.text?.includes('fixture clarification')))
    text = 'history confirmed'
  if (prompt.includes('probe-resume') && parts.some(p => p.text === 'history confirmed'))
    text = 'persisted history confirmed'
  if (toolResult) {
    const evidence = JSON.stringify(toolResult.content)
    if (reading && !toolResult.is_error) text = evidence.match(/fixture-[\da-f-]{36}/)?.[0] || 'missing fixture'
    else if (
      toolResult.is_error &&
      target === 'todo_write' &&
      evidence.includes('Timeline replaces Todo. Use timeline_tree and timeline_tasks.')
    )
      text = 'Timeline denied todo_write'
    else if (toolResult.is_error && evidence.includes('Blocked by A2A inbound policy'))
      text = 'host denied ' + target
    else text = /unknown.tool/i.test(evidence) ? 'unknown tool' : 'unexpected tool result'
  }
  const attempt = target && !toolResult
  const block = attempt
    ? { type: 'tool_use', id, name: target, input }
    : { type: 'text', text: '' }
  const delta = attempt ? { type: 'input_json_delta', partial_json: JSON.stringify(input) } : { type: 'text_delta', text }
  const stop_reason = attempt ? 'tool_use' : 'end_turn'
  const content = attempt ? [block] : [{ type: 'text', text }]
  if (!body.stream) return Response.json({ ...message, content, stop_reason })
  const events = [
    { type: 'message_start', message },
    { type: 'content_block_start', index: 0, content_block: block },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 4 } },
    { type: 'message_stop' },
  ]
  return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}
