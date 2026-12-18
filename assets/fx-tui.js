// assets/fx-tui.js — the full-screen fx terminal in the host pseudo-shell.
// The fx terminal speaks the AI Gateway v4 protocol; this module intercepts
// that request via the terminal's `fetch` option, calls the site's
// OpenAI-compatible Worker, and translates the stream back to gateway parts.
// Native OpenAI tool_calls become gateway tool-call parts (no text tags).
import { setMode, setFxAbortHandler, getTerm } from '../js/terminal.js';

const WORKER_BASE = 'https://0.supernovadkb.workers.dev/ai/v1';
// Qwen3.8 answers chat well but often misuses the shell tool; Groq's gpt-oss
// emits correct native tool_calls off-stream, so coding turns use it.
const TOOL_MODEL = 'openai/gpt-oss-120b';
const FX_MUTED = '\x1b[38;2;140;140;155m';
const FX_ERR = '\x1b[38;2;220;80;100m';
const RESET = '\x1b[0m';

function isLoopbackBase(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
  } catch {
    return false;
  }
}

function providerBase() {
  const override = new URLSearchParams(window.location.search).get('fx-base');
  return (override && isLoopbackBase(override) ? override : WORKER_BASE).replace(/\/$/, '');
}

function providerChatUrl() {
  return `${providerBase()}/chat/completions`;
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('');
  }
  return '';
}

function toOpenAiMessages(prompt) {
  const messages = [];
  for (const message of Array.isArray(prompt) ? prompt : []) {
    if (message.role === 'system' || message.role === 'user') {
      messages.push({ role: message.role, content: messageText(message.content) });
    } else if (message.role === 'assistant') {
      const text = messageText(message.content);
      const toolCalls = Array.isArray(message.content) ? message.content.filter((part) => part?.type === 'tool-call') : [];
      if (toolCalls.length === 0) {
        messages.push({ role: 'assistant', content: text });
      } else {
        messages.push({
          role: 'assistant',
          content: text || null,
          tool_calls: toolCalls.map((part) => ({
            id: part.toolCallId,
            type: 'function',
            function: {
              name: part.toolName,
              arguments: typeof part.input === 'string' ? part.input : JSON.stringify(part.input ?? {}),
            },
          })),
        });
      }
    } else if (message.role === 'tool') {
      for (const part of Array.isArray(message.content) ? message.content : []) {
        if (part?.type !== 'tool-result') continue;
        const output = part.output?.type === 'text'
          ? part.output.value
          : (typeof part.output?.value === 'string' ? part.output.value : JSON.stringify(part.output?.value ?? ''));
        messages.push({ role: 'tool', tool_call_id: part.toolCallId, content: output });
      }
    }
  }
  return messages;
}

const SHELL_TOOL_DESCRIPTION = 'Run one shell command in a real 64-bit Alpine Linux VM (x86_64, bash 5 + busybox ash). Python 3.12, bash, apk, git, and standard POSIX utilities are installed; HTTP networking works through the Worker (apk/curl), but TLS/SSH is unavailable. Use absolute paths under /workspace and create files with shell redirection, for example: printf \'%s\\n\' \'hello\' > /workspace/hello.txt. Set action="run" and put the whole command in "command". The tool has no stdin and never prompts: use printf or a here-document inside the single command; never run a bare cat that waits for input.';

const SHELL_RUNTIME_CONTEXT = 'Workspace runtime override: the shell tool executes in a real x86_64 Alpine Linux VM, not a wasi/just-bash sandbox. Python 3.12, bash 5, apk, git, and standard POSIX tools are installed; HTTP works through the Worker (apk/curl), but TLS/SSH is unavailable. Use normal Linux shell syntax, absolute paths under /workspace, and shell redirection to create or edit files. Every command must be non-interactive: there is no stdin, so use printf or here-documents and never a bare cat waiting for input.';

function addShellRuntimeContext(messages, tools) {
  if (!Array.isArray(tools) || !tools.some((tool) => tool?.function?.name === 'shell')) return messages;
  let insertAt = 0;
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index].role === 'system') insertAt = index + 1;
  }
  messages.splice(insertAt, 0, { role: 'system', content: SHELL_RUNTIME_CONTEXT });
  return messages;
}

function toOpenAiTools(tools) {
  if (!Array.isArray(tools)) return undefined;
  const converted = tools
    .filter((tool) => tool?.type === 'function' && tool.name)
    .map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.name === 'shell' ? SHELL_TOOL_DESCRIPTION : (tool.description ?? ''),
        parameters: tool.inputSchema ?? tool.parameters ?? { type: 'object', properties: {} },
      },
    }));
  return converted.length > 0 ? converted : undefined;
}

function toOpenAiToolChoice(choice) {
  if (!choice) return undefined;
  if (choice.type === 'auto' || choice.type === 'required' || choice.type === 'none') return choice.type;
  if (choice.type === 'tool' && choice.toolName) return { type: 'function', function: { name: choice.toolName } };
  return undefined;
}

async function readRequestBody(init) {
  const body = init?.body;
  if (!body) return null;
  if (typeof body === 'string') return JSON.parse(body);
  if (body instanceof Uint8Array) return JSON.parse(new TextDecoder().decode(body));
  if (body instanceof ArrayBuffer) return JSON.parse(new TextDecoder().decode(new Uint8Array(body)));
  if (typeof body.getReader === 'function') return JSON.parse(await new Response(body).text());
  throw new Error('unsupported gateway request body');
}

function ssePart(part) {
  return `data: ${JSON.stringify(part)}\n\n`;
}

function mapFinishReason(reason) {
  switch (reason) {
    case 'length': return 'length';
    case 'tool_calls': return 'tool-calls';
    case 'content_filter': return 'content-filter';
    case 'stop':
    default: return 'stop';
  }
}

function toolInput(accumulated) {
  if (!accumulated) return {};
  try {
    return JSON.parse(accumulated);
  } catch {
    return { raw: accumulated };
  }
}

function gatewayStream(upstream) {
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  let finishReason = 'stop';
  let usage = null;
  const textId = 'text-0';
  const toolCalls = new Map();
  const toolOrder = [];
  return new ReadableStream({
    async start(controller) {
      const emit = (part) => controller.enqueue(encoder.encode(ssePart(part)));
      const handleDelta = (delta) => {
        if (typeof delta?.content === 'string' && delta.content.length > 0) {
          emit({ type: 'text-delta', id: textId, delta: delta.content });
        }
        if (!Array.isArray(delta?.tool_calls)) return;
        for (const call of delta.tool_calls) {
          const index = Number.isInteger(call?.index) ? call.index : 0;
          let accumulated = toolCalls.get(index);
          if (!accumulated) {
            accumulated = { id: call.id || `call-${index}`, name: '', args: '', started: false };
            toolCalls.set(index, accumulated);
            toolOrder.push(accumulated);
          }
          if (call.id) accumulated.id = call.id;
          if (typeof call.function?.name === 'string' && call.function.name.length > 0) {
            accumulated.name += call.function.name;
          }
          if (typeof call.function?.arguments === 'string' && call.function.arguments.length > 0) {
            if (!accumulated.started) {
              accumulated.started = true;
              emit({ type: 'tool-input-start', id: accumulated.id, toolName: accumulated.name });
            }
            accumulated.args += call.function.arguments;
            emit({ type: 'tool-input-delta', id: accumulated.id, delta: call.function.arguments });
          }
        }
      };
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary = -1;
          while ((boundary = buffer.indexOf('\n\n')) >= 0) {
            const event = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            for (const line of event.split('\n')) {
              if (!line.startsWith('data:')) continue;
              const data = line.slice(5).trim();
              if (!data || data === '[DONE]') continue;
              let chunk = null;
              try { chunk = JSON.parse(data); } catch { continue; }
              const choice = chunk.choices?.[0];
              handleDelta(choice?.delta);
              if (choice?.finish_reason) finishReason = choice.finish_reason;
              if (chunk.usage) usage = chunk.usage;
            }
          }
        }
        for (const accumulated of toolOrder) {
          if (!accumulated.name) continue;
          if (!accumulated.started) {
            accumulated.started = true;
            emit({ type: 'tool-input-start', id: accumulated.id, toolName: accumulated.name });
          }
          emit({
            type: 'tool-call',
            toolCallId: accumulated.id,
            toolName: accumulated.name,
            input: toolInput(accumulated.args),
          });
        }
        const hasTools = toolOrder.some((call) => call.name);
        const finish = {
          type: 'finish',
          finishReason: {
            unified: hasTools ? 'tool-calls' : mapFinishReason(finishReason),
            raw: hasTools ? 'tool_calls' : finishReason,
          },
        };
        if (usage) {
          finish.usage = {
            inputTokens: { total: usage.prompt_tokens ?? 0 },
            outputTokens: { total: usage.completion_tokens ?? 0 },
          };
        }
        emit(finish);
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      } catch (error) {
        controller.error(error);
      } finally {
        try { reader.releaseLock(); } catch { /* reader already released */ }
      }
    },
    cancel() {
      return reader.cancel();
    },
  });
}

function localStreamResponse(body, ai, init) {
  const encoder = new TextEncoder();
  const base = {
    id: 'chatcmpl-local',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: body.model,
  };
  return new Response(new ReadableStream({
    async start(controller) {
      const send = (delta, finish = null) => controller.enqueue(encoder.encode(`data: ${JSON.stringify({
        ...base,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`));
      send({ role: 'assistant', content: '' });
      try {
        const result = await ai.streamLocalChatCompletion(body.messages, {
          signal: init.signal,
          tools: body.tools,
        });
        if (result === null) throw new Error('the on-device model is not ready');
        if (Array.isArray(result.toolCalls) && result.toolCalls.length > 0) {
          result.toolCalls.forEach((call, index) => {
            send({
              tool_calls: [{
                index,
                id: call.id,
                type: 'function',
                function: { name: call.function.name, arguments: call.function.arguments },
              }],
            });
          });
          send({}, 'tool_calls');
        } else {
          if (result.text) send({ content: result.text });
          send({}, 'stop');
        }
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  }), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function createGatewayFetch() {
  return async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    if (!String(url).includes('/v4/ai/language-model')) {
      return new Response(JSON.stringify({ error: 'not available in the browser fx terminal' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }
    const request = await readRequestBody(init);
    const ai = await import('../js/ai.js');
    const backend = ai.getAiBackendInfo();
    const tools = toOpenAiTools(request?.tools);
    const openAiBody = {
      model: backend.mode === 'local' ? backend.model : (tools ? (backend.toolModel ?? TOOL_MODEL) : backend.model),
      messages: toOpenAiMessages(request?.prompt),
      stream: true,
      max_tokens: Number.isFinite(request?.maxOutputTokens) ? request.maxOutputTokens : 2048,
      temperature: Number.isFinite(request?.temperature) ? request.temperature : 0.2,
    };
    if (tools) openAiBody.tools = tools;
    if (backend.mode !== 'local') addShellRuntimeContext(openAiBody.messages, openAiBody.tools);
    const toolChoice = toOpenAiToolChoice(request?.toolChoice);
    if (toolChoice !== undefined) openAiBody.tool_choice = toolChoice;
    if (backend.mode === 'local') return localStreamResponse(openAiBody, ai, init);
    const upstream = await fetch(providerChatUrl(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(openAiBody),
      signal: init.signal,
    });
    if (!upstream.ok) return upstream;
    return new Response(gatewayStream(upstream), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  };
}

async function runFxTui(term, runSignal, { workspace = null, prompt = '' } = {}) {
  const { createFxTerminal, xtermAdapter, supportsJspi } = await import('./libfx/browser.js');
  if (!supportsJspi()) throw new Error('WebAssembly JSPI is unavailable in this browser.');
  const xterm = getTerm();
  if (!xterm) throw new Error('terminal is not ready');
  const aiModule = await import('../js/ai.js');
  const backend = aiModule.getAiBackendInfo();
  if (backend.mode === 'local') {
    term.writeln(`${FX_MUTED}fx: on-device model ${backend.name} (${backend.size}); local tool calls use a constrained JSON adapter.${RESET}`);
  }
  setMode('fx');
  let runtime = null;
  const abort = () => { try { runtime?.abort(); } catch { /* abort is best-effort */ } };
  const onAbort = () => abort();
  runSignal?.addEventListener('abort', onAbort, { once: true });
  setFxAbortHandler(abort);
  try {
    runtime = await createFxTerminal({
      terminal: xtermAdapter(xterm),
      workspace,
      env: {
        AI_GATEWAY_API_KEY: 'dvxb-worker',
        FX_PROVIDER: 'gateway',
        FX_MODEL: backend.mode === 'local' ? backend.name : (backend.toolModel ?? TOOL_MODEL),
      },
      fetch: createGatewayFetch(),
      configStore: {
        get(id) { try { return localStorage.getItem(`fx.core.config.${id}`); } catch { return null; } },
        set(id, value) { try { localStorage.setItem(`fx.core.config.${id}`, value); } catch { /* storage unavailable */ } },
      },
      openUrl: () => false,
      onEvent(event) {
        if (event?.error) console.error('fx-tui event:', event.type, event.error?.message ?? event.error);
      },
    });
    await runtime.interactive;
    if (prompt) runtime.write(`${prompt}\r`);
    await runtime.exited;
  } catch (error) {
    const message = Array.from(String(error?.message ?? error))
      .filter((character) => {
        if (character === '\t' || character === '\n' || character === '\r') return true;
        const code = character.charCodeAt(0);
        return code >= 0x20 && code !== 0x7f;
      })
      .join('');
    console.error('fx-tui:', message);
    term.writeln(`${FX_ERR}fx: ${message}${RESET}`);
  } finally {
    runSignal?.removeEventListener('abort', onAbort);
    setFxAbortHandler(null);
    setMode('local');
  }
  term.writeln(`${FX_MUTED}fx: TUI closed${RESET}`);
  return true;
}

export { runFxTui, createGatewayFetch, gatewayStream, localStreamResponse, toOpenAiMessages, toOpenAiTools };
