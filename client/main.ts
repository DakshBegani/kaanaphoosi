// Phase 1 placeholder: a text console over the API. The 3D world arrives in Phase 3.
const app = document.getElementById('app')!;
app.innerHTML = `<pre id="out" style="padding:16px;white-space:pre-wrap"></pre>`;
const out = document.getElementById('out')!;
async function main() {
  const r = await fetch('/api/world', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const s = await r.json();
  out.textContent = `Kaanaphoosi: Rockstar Crossroads\nworld loaded: ${s.world}, ${s.npcs.length} NPCs, mode=${s.mode}\n(3D client arrives in Phase 3)`;
}
main().catch((e) => (out.textContent = String(e)));
