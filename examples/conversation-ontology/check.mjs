// Verify the structure of a handoff without putting transcript text into rules.
import assert from 'node:assert/strict';
import { LinkNetwork } from 'meta-language';
import { loadKernel } from 'meta-ontology-kernel';
import { conversation } from '../../js/src/index.mjs';

const transcript = [
  { type: 'user', message: { role: 'user', content: 'Private request' } },
  { type: 'assistant', message: { role: 'assistant', content: 'Private answer' } },
];
const archive = await conversation(
  ['export', 'claude', '-', '@.lino'],
  JSON.stringify(transcript)
);
const facts = await conversation(['ontology', '@.lino'], archive);
assert.doesNotMatch(facts, /Private/);

// Preserve the kernel's named references. Meta-Language's fromLino expects
// numeric link IDs in its own serialization.
const links = LinkNetwork.parseLosslessText(facts, 'lino');
const network = links.reconstructText();
assert.equal(network, facts);
const kernel = await loadKernel();
assert.equal(kernel.run({ command: 'lint', network }).clean, true);
for (const goal of [
  'record0 (contains record1)',
  'record1 (role user)',
  'record1 (precedes record2)',
  'record1 (reply_to record2)',
  'record2 (role assistant)',
]) {
  const proof = kernel.run({ command: 'prove', network, goal });
  assert.equal(proof.verdict, 'proven', JSON.stringify(proof));
  console.log(proof.verdict, goal);
}
