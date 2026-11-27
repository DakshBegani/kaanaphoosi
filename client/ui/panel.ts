// Side panel (Tab): Inspector, Agent log, Rumour map, API, Settings. Cost counter stays in the HUD.
import type { Claim, NPC, WorldState } from '../../server/engine/types';
import { api, type FullState } from '../api';

type Tab = 'inspector' | 'log' | 'rumours' | 'api' | 'settings';

export class Panel {
  root: HTMLDivElement;
  body: HTMLDivElement;
  tabs: HTMLDivElement;
  tab: Tab = 'inspector';
  state: FullState | null = null;
  selected: string | null = null;
  onReset: (() => void) | null = null;
  onState: ((s: FullState) => void) | null = null;

  constructor(parent: HTMLElement) {
    this.root = document.createElement('div');
    this.root.className = 'panel';
    this.tabs = document.createElement('div');
    this.tabs.className = 'panel-tabs';
    this.body = document.createElement('div');
    this.body.className = 'panel-body';
    this.root.append(this.tabs, this.body);
    parent.appendChild(this.root);
    const names: [Tab, string][] = [['inspector', 'Inspector'], ['log', 'Agent log'], ['rumours', 'Rumour map'], ['api', 'API'], ['settings', 'Settings']];
    for (const [id, label] of names) {
      const b = document.createElement('button');
      b.textContent = label;
      b.onclick = () => { this.tab = id; this.render(); };
      b.dataset.tab = id;
      this.tabs.appendChild(b);
    }
  }

  toggle(open: boolean) { this.root.classList.toggle('open', open); if (open) this.render(); }
  isOpen() { return this.root.classList.contains('open'); }

  update(s: FullState) { this.state = s; if (this.isOpen()) this.render(); }
  select(id: string | null) { this.selected = id; if (this.isOpen() && this.tab === 'inspector') this.render(); }

  render() {
    for (const b of Array.from(this.tabs.children) as HTMLButtonElement[]) b.classList.toggle('on', b.dataset.tab === this.tab);
    const s = this.state;
    if (!s) { this.body.innerHTML = '<p>loading…</p>'; return; }
    this.body.innerHTML = '';
    switch (this.tab) {
      case 'inspector': this.renderInspector(s); break;
      case 'log': this.renderLog(s); break;
      case 'rumours': this.renderRumours(s); break;
      case 'api': this.renderApi(s); break;
      case 'settings': this.renderSettings(s); break;
    }
  }

  private renderInspector(s: FullState) {
    const sel = document.createElement('select');
    for (const n of s.npcs) { const o = document.createElement('option'); o.value = n.id; o.textContent = `${n.name}${n.alive ? '' : ' (dead)'}`; sel.appendChild(o); }
    sel.value = this.selected ?? s.npcs[0]?.id ?? '';
    sel.onchange = () => { this.selected = sel.value; this.render(); };
    this.body.appendChild(sel);
    const npc = s.npcs.find((n) => n.id === sel.value);
    if (!npc) return;
    const cluster = s.clusters.find((c) => c.id === npc.cluster)?.name ?? npc.cluster;
    const head = document.createElement('div');
    head.className = 'insp-head';
    head.innerHTML = `<div class="portrait" style="background:${npc.colour}" id="portrait-${npc.id}"></div><div><b>${npc.name}</b><br><small>${npc.role} · ${cluster}</small><br><small>opinion of you: <b>${npc.opinion_of_player > 0 ? '+' : ''}${npc.opinion_of_player}</b> · mood: ${npc.mood}${npc.is_police ? ` · wanted level ${npc.wanted_level}` : ''}</small>${npc.bribed ? '<br><small class="tag">bribed</small>' : ''}${npc.threatened ? '<br><small class="tag">threatened</small>' : ''}</div>`;
    this.body.appendChild(head);
    const img = new Image();
    img.src = `/assets/portraits/${npc.id}.png`;
    img.onload = () => { const p = head.querySelector('.portrait') as HTMLDivElement; p.style.backgroundImage = `url(${img.src})`; p.style.backgroundSize = 'cover'; };
    this.body.appendChild(bars('Traits', Object.entries(npc.traits), 5, '#ffd24f'));
    this.body.appendChild(bars('Emotions', Object.entries(npc.emotions), 5, '#ff6a6a'));
    const h = document.createElement('h4'); h.textContent = `Beliefs (${npc.beliefs.length})`; this.body.appendChild(h);
    const list = document.createElement('div'); list.className = 'beliefs';
    for (const b of [...npc.beliefs].sort((a, b) => b.last_heard - a.last_heard)) {
      const c = s.claims[b.claim_id];
      if (!c) continue;
      const row = document.createElement('div');
      row.className = `belief ${b.status}`;
      const src = b.sources.map((x) => x === 'witness' ? 'saw it' : x === 'player' ? 'you' : s.npcs.find((n) => n.id === x)?.name ?? x).join(', ');
      row.innerHTML = `<div class="strength"><i style="width:${Math.round(b.strength * 100)}%"></i></div><div><span class="status">${b.status}</span> ${esc(c.text)}<br><small>from ${src} · tick ${b.tick_heard} · distortion ${c.distortion}${c.accused_id ? ` · accuses ${c.accused_id}` : ''}${b.reason ? ` · <i>${esc(b.reason)}</i>` : ''}</small></div>`;
      list.appendChild(row);
    }
    this.body.appendChild(list);
    if (npc.last_thought) { const t = document.createElement('p'); t.className = 'muted'; t.innerHTML = `Last thought: <i>${esc(npc.last_thought)}</i>${npc.model ? ` <small>(${npc.model})</small>` : ''}`; this.body.appendChild(t); }
  }

  private renderLog(s: FullState) {
    const wrap = document.createElement('div'); wrap.className = 'log';
    const entries = [...s.log].reverse();
    let lastTick = -1;
    for (const e of entries) {
      if (e.tick !== lastTick) { const h = document.createElement('div'); h.className = 'log-tick'; h.textContent = `Tick ${e.tick}`; wrap.appendChild(h); lastTick = e.tick; }
      const row = document.createElement('div');
      row.className = `log-row ${e.source}`;
      const target = e.target ? s.npcs.find((n) => n.id === e.target)?.name ?? e.target : '';
      row.innerHTML = `<b>${esc(e.npc_name)}</b> <span class="act">${e.action}</span>${target ? ` → ${esc(target)}` : ''}${e.line ? `<br>“${esc(e.line)}”` : ''}${e.thought ? `<br><i>${esc(e.thought)}</i>` : ''}<small>${e.model ?? e.source}</small>`;
      wrap.appendChild(row);
    }
    if (!entries.length) wrap.innerHTML = '<p class="muted">Nothing yet. Rob the law office and press Next tick.</p>';
    this.body.appendChild(wrap);
  }

  private renderRumours(s: FullState) {
    const claims = Object.values(s.claims);
    const roots = claims.filter((c) => !c.parent || !s.claims[c.parent]);
    const byParent = new Map<string, Claim[]>();
    for (const c of claims) if (c.parent && s.claims[c.parent]) { const l = byParent.get(c.parent) ?? []; l.push(c); byParent.set(c.parent, l); }
    const holders = (id: string) => s.npcs.filter((n) => n.beliefs.some((b) => b.claim_id === id)).map((n) => n.name.split(' ')[0]);
    const wrap = document.createElement('div'); wrap.className = 'tree';
    const node = (c: Claim, depth: number) => {
      const el = document.createElement('div');
      el.className = 'claim';
      el.style.marginLeft = `${depth * 14}px`;
      const teller = c.teller === 'witness' ? 'witnessed' : c.teller === 'truth' ? 'the truth' : c.teller === 'player' ? 'you' : s.npcs.find((n) => n.id === c.teller)?.name ?? c.teller;
      const h = holders(c.id);
      el.innerHTML = `<div class="dist"><i style="width:${c.distortion * 25}%"></i></div><div><b>${esc(teller)}</b> <small>t${c.tick}${c.accused_id ? ` · accuses ${c.accused_id}` : ''}${h.length ? ` · held by ${h.join(', ')}` : ''}</small><br>${esc(c.text)}</div>`;
      wrap.appendChild(el);
      for (const ch of byParent.get(c.id) ?? []) node(ch, depth + 1);
    };
    for (const r of roots.sort((a, b) => b.tick - a.tick)) node(r, 0);
    if (!claims.length) wrap.innerHTML = '<p class="muted">No rumours yet.</p>';
    this.body.appendChild(wrap);
  }

  private renderApi(s: FullState) {
    const pre = document.createElement('pre');
    pre.textContent = JSON.stringify(s.last_api ?? { note: 'no calls yet' }, null, 2);
    this.body.appendChild(pre);
  }

  private renderSettings(s: FullState) {
    const w = document.createElement('div'); w.className = 'settings';
    const modeRow = document.createElement('div'); modeRow.className = 'row';
    modeRow.innerHTML = `<label>Decision maker</label>`;
    const seg = document.createElement('div'); seg.className = 'seg';
    for (const m of ['agents', 'rules'] as const) {
      const b = document.createElement('button'); b.textContent = m === 'agents' ? 'Agents (Gemini)' : 'Rules (utility AI)'; b.classList.toggle('on', s.mode === m);
      b.onclick = async () => { const ns = await api.settings({ mode: m }); this.state = ns; this.onState?.(ns); this.render(); };
      seg.appendChild(b);
    }
    modeRow.appendChild(seg); w.appendChild(modeRow);
    for (const k of ['npc_interaction', 'player_engagement', 'cross_cluster'] as const) {
      const row = document.createElement('div'); row.className = 'row';
      row.innerHTML = `<label>${k.replace('_', ' ')} <b>${s.engine[k]}</b></label>`;
      const r = document.createElement('input'); r.type = 'range'; r.min = '1'; r.max = '5'; r.value = String(s.engine[k]);
      r.onchange = async () => { const ns = await api.settings({ engine: { [k]: Number(r.value) } }); this.state = ns; this.onState?.(ns); this.render(); };
      row.appendChild(r); w.appendChild(row);
    }
    const info = document.createElement('p'); info.className = 'muted';
    info.innerHTML = `Seed ${s.seed} · tick ${s.tick} · hour ${s.hour}:00 · ${s.usage?.mock ? 'MOCK mode (no API calls)' : `models: ${s.usage?.model_fast}${s.usage?.smart_enabled ? ` + ${s.usage?.model_smart}` : ''}`}`;
    w.appendChild(info);
    const reset = document.createElement('button'); reset.className = 'btn'; reset.textContent = 'Reset world';
    reset.onclick = () => this.onReset?.();
    w.appendChild(reset);
    this.body.appendChild(w);
  }
}

function bars(title: string, entries: [string, number][], max: number, colour: string): HTMLElement {
  const w = document.createElement('div'); w.className = 'bars';
  const h = document.createElement('h4'); h.textContent = title; w.appendChild(h);
  for (const [k, v] of entries) {
    const r = document.createElement('div'); r.className = 'bar';
    r.innerHTML = `<span>${k}</span><div><i style="width:${(v / max) * 100}%;background:${colour}"></i></div><b>${v}</b>`;
    w.appendChild(r);
  }
  return w;
}

function esc(s: string): string { return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!)); }

export type { NPC, WorldState };
