# Check the shape of an archived dialogue

Install the Commander dependencies under `js` as usual. From this example directory run the following commands. The kernel comes from the [upstream release](https://github.com/link-foundation/meta-ontology/releases/tag/v0.21.0).

```sh
sha=83a4dae274c517e57aa95b2ea1f87a99fdff1d79e400294fdbb5f07cb1c714a5
file=meta-ontology-kernel-0.21.0-sha256-$sha.tgz
gh release download v0.21.0 --repo link-foundation/meta-ontology --pattern "$file"
echo "$sha  $file" | sha256sum --check
npm install --prefix . --ignore-scripts --no-save meta-language@0.46.0 "./$file"
node check.mjs
```

The example exports two messages using Conversation v1. The `ontology` operation in both Commander packages emits a separate LiNo network. Meta-Language reconstructs the named facts and the Meta-Ontology kernel checks their definitions and proves five assertions about the dialogue.

Use `conversation-agent ontology session.lino` to inspect your own archive. Record 0 is the root. The remaining records follow archive order. The projection preserves roles, membership, sequence and reply edges. It omits identifiers, native records and content. The shape itself can still reveal information. Keep the original archive for replay.
