// HTML overlay: district banner, wanted meter, minimap, overheard fragments, radial menu, cost counter, toasts.
import type { Cluster, NPC, WorldState } from '../../server/engine/types';
import type { UsageInfo } from '../api';

export class Hud {
  root: HTMLDivElement;
  banner: HTMLDivElement;
  exposed: HTMLDivElement;
  wanted: HTMLDivElement;
  minimap: HTMLCanvasElement;
  cost: HTMLDivElement;
  fps: HTMLDivElement;
  hint: HTMLDivElement;
  fragments: HTMLDivElement;
  toasts: HTMLDivElement;
  tickBtn: HTMLButtonElement;
  tickTimer: HTMLSpanElement;
  prompt: HTMLDivElement;
  cash: HTMLDivElement;
  private bannerTimer = 0;
  private lastDistrict: string | null | undefined = undefined;

  constructor(parent: HTMLElement) {
    this.root = el('div', 'hud');
    parent.appendChild(this.root);
    this.banner = el('div', 'district-banner'); this.root.appendChild(this.banner);
    this.exposed = el('div', 'exposed-banner'); this.root.appendChild(this.exposed);
    const tl = el('div', 'top-left'); this.root.appendChild(tl);
    this.wanted = el('div', 'wanted'); tl.appendChild(this.wanted);
    this.cash = el('div', 'cash'); tl.appendChild(this.cash);
    this.fps = el('div', 'fps'); tl.appendChild(this.fps);
    const tr = el('div', 'top-right'); this.root.appendChild(tr);
    this.minimap = document.createElement('canvas'); this.minimap.width = 220; this.minimap.height = 220; this.minimap.className = 'minimap'; tr.appendChild(this.minimap);
    const tickRow = el('div', 'tick-row'); tr.appendChild(tickRow);
    this.tickBtn = document.createElement('button'); this.tickBtn.className = 'btn'; this.tickBtn.textContent = 'Next tick'; tickRow.appendChild(this.tickBtn);
    this.tickTimer = document.createElement('span'); this.tickTimer.className = 'tick-timer'; tickRow.appendChild(this.tickTimer);
    this.cost = el('div', 'cost'); tr.appendChild(this.cost);
    this.hint = el('div', 'hint'); this.root.appendChild(this.hint);
    this.hint.innerHTML = '<b>WASD</b> move · <b>Shift</b> sprint · <b>mouse</b> look (click to capture) · <b>E</b> talk · <b>R</b> rob · <b>F</b> drive · <b>Tab</b> panel · <b>N</b> tick · <b>M</b> sound';
    this.fragments = el('div', 'fragments'); this.root.appendChild(this.fragments);
    this.toasts = el('div', 'toasts'); this.root.appendChild(this.toasts);
    this.prompt = el('div', 'prompt'); this.root.appendChild(this.prompt);
  }

  setDistrict(d: Cluster | null) {
    const id = d?.id ?? null;
    if (id === this.lastDistrict) return;
    this.lastDistrict = id;
    if (!d) return;
    this.banner.textContent = d.name;
    this.banner.classList.add('show');
    window.clearTimeout(this.bannerTimer);
    this.bannerTimer = window.setTimeout(() => this.banner.classList.remove('show'), 3200);
  }

  showExposed(text: string) {
    this.exposed.textContent = text;
    this.exposed.classList.add('show');
    window.setTimeout(() => this.exposed.classList.remove('show'), 7000);
  }

  setWanted(level: number, copName: string | null) {
    const stars = Array.from({ length: 5 }, (_, i) => `<span class="${i < level ? 'on' : ''}">★</span>`).join('');
    this.wanted.innerHTML = `${stars}<small>${copName ? `wanted by ${copName}` : 'no police here'}</small>`;
  }

  setCash(cash: number) { this.cash.textContent = `$${cash.toLocaleString()}`; }

  setFps(fps: number) { this.fps.textContent = `${fps.toFixed(0)} fps`; }

  setPrompt(text: string | null) { this.prompt.textContent = text ?? ''; this.prompt.classList.toggle('show', !!text); }

  setTickTimer(seconds: number, busy: boolean) { this.tickTimer.textContent = busy ? 'thinking…' : `auto in ${Math.ceil(seconds)}s`; this.tickBtn.disabled = busy; }

  setUsage(u: UsageInfo | undefined, mode: string) {
    if (!u) return;
    const model = u.mock ? 'MOCK' : u.model_fast + (u.smart_enabled ? ` + ${u.model_smart}` : '');
    this.cost.innerHTML = `<b>${mode === 'agents' ? 'Agents' : 'Rules'}</b> · ${model}<br>${u.calls} calls · ${u.cache_hits} cached · ${(u.prompt_tokens + u.output_tokens).toLocaleString()} tok · <b>$${u.cost_usd.toFixed(4)}</b>`;
  }

  toast(text: string, cls = '') {
    const t = el('div', `toast ${cls}`);
    t.textContent = text;
    this.toasts.appendChild(t);
    window.setTimeout(() => t.classList.add('show'), 10);
    window.setTimeout(() => { t.classList.remove('show'); window.setTimeout(() => t.remove(), 400); }, 5000);
  }

  fragment(text: string) {
    const f = el('div', 'fragment');
    f.textContent = text;
    f.style.left = `${35 + Math.random() * 30}%`;
    this.fragments.appendChild(f);
    window.setTimeout(() => f.classList.add('show'), 10);
    window.setTimeout(() => { f.classList.add('fade'); window.setTimeout(() => f.remove(), 2500); }, 5500);
  }

  drawMinimap(world: WorldState, player: { x: number; z: number; yaw: number }, npcs: Map<string, { x: number; z: number; alive: boolean; police: boolean; chasing: boolean }>) {
    const c = this.minimap.getContext('2d')!;
    const W = this.minimap.width, H = this.minimap.height;
    c.clearRect(0, 0, W, H);
    c.fillStyle = 'rgba(10,12,20,0.78)'; c.fillRect(0, 0, W, H);
    // world extents: x -150..160, z -170..70
    const sx = (x: number) => ((x + 150) / 310) * W;
    const sz = (z: number) => ((z + 170) / 240) * H;
    c.strokeStyle = 'rgba(255,255,255,0.25)'; c.lineWidth = 3;
    const g = world.clusters.find((k) => k.id === 'grove_street')!, o = world.clusters.find((k) => k.id === 'ocean_beach')!, v = world.clusters.find((k) => k.id === 'valentine')!;
    c.beginPath(); c.moveTo(sx(g.x), sz(g.z)); c.lineTo(sx(o.x), sz(o.z)); c.moveTo(sx(0), sz(0)); c.lineTo(sx(v.x), sz(v.z)); c.stroke();
    const cols: Record<string, string> = { grove_street: '#6b9f3a', ocean_beach: '#ff6fb0', valentine: '#a08a6a' };
    for (const d of world.clusters) {
      c.fillStyle = cols[d.id] + '55'; c.beginPath(); c.arc(sx(d.x), sz(d.z), 30, 0, Math.PI * 2); c.fill();
      c.fillStyle = '#fff'; c.font = '10px system-ui'; c.textAlign = 'center';
      c.fillText(d.name.split(',')[0].split(' (')[0], sx(d.x), sz(d.z) - 34);
    }
    for (const [, n] of npcs) {
      if (!n.alive) continue;
      c.fillStyle = n.police ? (n.chasing ? '#ff2a2a' : '#ff6a6a') : '#ffe08a';
      c.beginPath(); c.arc(sx(n.x), sz(n.z), n.police ? 3.5 : 2.5, 0, Math.PI * 2); c.fill();
    }
    // player arrow
    c.save(); c.translate(sx(player.x), sz(player.z)); c.rotate(-player.yaw);
    c.fillStyle = '#4fd8ff'; c.beginPath(); c.moveTo(0, -7); c.lineTo(5, 5); c.lineTo(0, 2); c.lineTo(-5, 5); c.closePath(); c.fill(); c.restore();
  }
}

export interface RadialOption { id: string; label: string; key: string; danger?: boolean }

/** Radial action menu around the screen centre. Resolves with the chosen id or null. */
export function radialMenu(npc: NPC, options: RadialOption[]): Promise<string | null> {
  return new Promise((resolve) => {
    document.body.classList.add('menu-open');
    document.exitPointerLock?.();
    const wrap = el('div', 'radial');
    const title = el('div', 'radial-title'); title.innerHTML = `<b>${npc.name}</b><span>${npc.role}</span>`; wrap.appendChild(title);
    const n = options.length;
    const done = (id: string | null) => { wrap.remove(); document.body.classList.remove('menu-open'); window.removeEventListener('keydown', onKey); resolve(id); };
    options.forEach((o, i) => {
      const a = -Math.PI / 2 + (i / n) * Math.PI * 2;
      const b = document.createElement('button');
      b.className = 'radial-opt' + (o.danger ? ' danger' : '');
      b.innerHTML = `<kbd>${o.key}</kbd>${o.label}`;
      b.style.left = `calc(50% + ${Math.cos(a) * 150}px)`;
      b.style.top = `calc(50% + ${Math.sin(a) * 150}px)`;
      b.onclick = () => done(o.id);
      wrap.appendChild(b);
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') return done(null);
      const o = options.find((x) => x.key.toLowerCase() === e.key.toLowerCase());
      if (o) done(o.id);
    };
    window.addEventListener('keydown', onKey);
    document.body.appendChild(wrap);
  });
}

/** Inline text prompt (for Talk). Resolves with the text or null. */
export function textPrompt(title: string, placeholder: string): Promise<string | null> {
  return new Promise((resolve) => {
    document.body.classList.add('menu-open');
    document.exitPointerLock?.();
    const wrap = el('div', 'talk-box');
    wrap.innerHTML = `<div class="talk-title">${title}</div>`;
    const input = document.createElement('input');
    input.placeholder = placeholder; input.maxLength = 200;
    wrap.appendChild(input);
    const row = el('div', 'talk-row');
    const ok = document.createElement('button'); ok.className = 'btn'; ok.textContent = 'Say it (Enter)';
    const cancel = document.createElement('button'); cancel.className = 'btn ghost'; cancel.textContent = 'Cancel (Esc)';
    row.append(ok, cancel); wrap.appendChild(row);
    const done = (v: string | null) => { wrap.remove(); document.body.classList.remove('menu-open'); resolve(v); };
    ok.onclick = () => done(input.value.trim() || null);
    cancel.onclick = () => done(null);
    input.onkeydown = (e) => { if (e.key === 'Enter') done(input.value.trim() || null); if (e.key === 'Escape') done(null); e.stopPropagation(); };
    document.body.appendChild(wrap);
    input.focus();
  });
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag); e.className = cls; return e;
}
