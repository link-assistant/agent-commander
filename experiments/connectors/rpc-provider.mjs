// A minimal streaming reply for local OpenAI-compatible provider tests.
export function answer(response) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const choice of [
    {
      delta: { role: 'assistant', content: 'Fixture reply.' },
      finish_reason: null,
    },
    { delta: {}, finish_reason: 'stop' },
  ]) {
    const frame = {
      id: 'chatcmpl-fixture',
      created: 1,
      model: 'echo',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, ...choice }],
    };
    response.write(`data: ${JSON.stringify(frame)}\n\n`);
  }
  response.end('data: [DONE]\n\n');
}
