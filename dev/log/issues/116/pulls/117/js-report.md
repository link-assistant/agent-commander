While comparing release checks for [agent-commander 117](https://github.com/link-assistant/agent-commander/pull/117), I found an ambiguous write case in [publishWithRetry](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/blob/454b633e495d842b9911106d26b712f3a43e50f6/scripts/publish-retry.mjs#L185-L225). Success and staged conflicts already enter read-only verification. A connection reset after npm accepts the write enters the publish loop again before any verification.

Run from the template root with Node. All operations are simulated.

```sh
node --input-type=module <<'JS'
import { publishWithRetry } from './scripts/publish-retry.mjs'
const events = []
await publishWithRetry({
  publish: async () => events.push('publish') === 1
    ? {success:false, error:new Error('ECONNRESET')}
    : {success:false, output:'Cannot publish over previously staged version'},
  verify: async () => { events.push('verify'); return true },
  sleepFn: async () => {}
})
console.log(events)
JS
```

At 454b633 this produces publish, publish, verify even though the first read would have confirmed the version. This is a synthetic regression case, separate from the downstream 404 incident.

Workaround is to set maxRetries to one and inspect the exact version before retrying. Consider distinguishing pre-connect failures from a lost response, entering bounded verification for ambiguous writes, and reporting unknown on exhaustion. Add a test expecting one write in this case.
