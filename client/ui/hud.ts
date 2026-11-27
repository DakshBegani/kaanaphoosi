// HTML overlay: district banner, wanted meter, minimap, crosshair + weapon HUD, proximity portrait card,
// cutscene conversation UI (with eyewitness-aware & time-accurate police stops), cost counter, toasts.
import type { Cluster, NPC, WorldState } from '../../server/engine/types';
import type { UsageInfo } from '../api';
import { portraitUrl, typewriter } from '../actors/npc';

export interface CutsceneCallbacks {
  onTalk: (message: string) => Promise<void>;
  onAction: (action: 'interrogate' | 'bribe' | 'pull_gun' | 'flee') => Promise<void>;
  onClose: () => void;
}

export interface CutsceneTurn {
  /** Gemini-written things the player could say next, tailored to the NPC's last line. */
  options?: string[];
  line: string;
  thought?: string;
  badge?: string;
  badgeKind?: 'good' | 'bad' | 'info';
  policeStop?: boolean;
  /** True when the officer personally witnessed the player commit the crime — disables alibi! */
  policeEyewitness?: boolean;
  /** Seconds elapsed since the crime occurred (drives contextual alibi suggestions). */
  crimeAgeSec?: number;
}

export interface MinimapDot {
  x: number;
  z: number;
  alive: boolean;
  police: boolean;
  chasing: boolean;
  crowd?: boolean;
  knowsRumour?: boolean;
}

export class Hud {
  root: HTMLDivElement;
  banner: HTMLDivElement;
  exposed: HTMLDivElement;
  wanted: HTMLDivElement;
  weaponPill: HTMLDivElement;
  crosshair: HTMLDivElement;
  crosshairLabel: HTMLSpanElement;
  minimap: HTMLCanvasElement;
  cost: HTMLDivElement;
  fps: HTMLDivElement;
  hint: HTMLDivElement;
  fragments: HTMLDivElement;
  toasts: HTMLDivElement;
  tickBtn: HTMLButtonElement;
  tickTimer: HTMLSpanElement;
  panelBtn: HTMLButtonElement;
  prompt: HTMLDivElement;
  cash: HTMLDivElement;

  // Cutscene elements
  cutsceneWrap: HTMLDivElement;
  private csCallbacks: CutsceneCallbacks | null = null;
  private csNpc: NPC | null = null;
  private csTalkOpen = false;
  private csBusy = false;
  private csKeyHandler: ((e: KeyboardEvent) => void) | null = null;

  private bannerTimer = 0;
  private lastDistrict: string | null | undefined = undefined;
  private lastPromptKey = '';

  constructor(parent: HTMLElement) {
    this.root = el('div', 'hud');
    parent.appendChild(this.root);

    this.banner = el('div', 'district-banner'); this.root.appendChild(this.banner);
    this.exposed = el('div', 'exposed-banner'); this.root.appendChild(this.exposed);

    const tl = el('div', 'top-left'); this.root.appendChild(tl);
    const statCard = el('div', 'hud-card stat-card');
    this.wanted = el('div', 'wanted');
    this.cash = el('div', 'cash');
    this.weaponPill = el('div', 'weapon-pill');
    this.fps = el('div', 'fps');
    statCard.append(this.wanted, this.cash, this.weaponPill, this.fps);
    tl.appendChild(statCard);

    // Center aiming reticle (shown whenever gun is drawn or RMB held)
    this.crosshair = el('div', 'crosshair');
    this.crosshair.innerHTML = `<div class="reticle-ring"><i class="reticle-dot"></i></div>`;
    this.crosshairLabel = document.createElement('span');
    this.crosshairLabel.className = 'reticle-target';
    this.crosshair.appendChild(this.crosshairLabel);
    this.root.appendChild(this.crosshair);
    this.setWeapon(false, null);

    const tr = el('div', 'top-right'); this.root.appendChild(tr);
    this.minimap = document.createElement('canvas');
    this.minimap.width = 216;
    this.minimap.height = 216;
    this.minimap.className = 'minimap';
    tr.appendChild(this.minimap);

    const tickRow = el('div', 'tick-row'); tr.appendChild(tickRow);
    this.tickBtn = document.createElement('button');
    this.tickBtn.className = 'btn';
    this.tickBtn.textContent = '⚡ Next Tick';
    this.panelBtn = document.createElement('button');
    this.panelBtn.className = 'btn ghost';
    this.panelBtn.textContent = 'Inspector (Tab)';
    this.tickTimer = document.createElement('span');
    this.tickTimer.className = 'tick-timer';
    tickRow.append(this.tickBtn, this.panelBtn, this.tickTimer);

    this.cost = el('div', 'cost'); tr.appendChild(this.cost);

    this.hint = el('div', 'hint'); this.root.appendChild(this.hint);
    this.hint.innerHTML = '<b>WASD</b> move · <b>Shift</b> sprint · <b>G / Right-Click</b> draw & aim gun · <b>Left-Click</b> shoot · <b>E</b> talk · <b>R</b> rob · <b>F</b> drive · <b>M</b> mute';

    this.fragments = el('div', 'fragments'); this.root.appendChild(this.fragments);
    this.toasts = el('div', 'toasts'); this.root.appendChild(this.toasts);
    this.prompt = el('div', 'prompt'); this.root.appendChild(this.prompt);

    this.cutsceneWrap = el('div', 'cutscene');
    parent.appendChild(this.cutsceneWrap);
  }

  setWeapon(armed: boolean, targetName: string | null, holdPct = 0) {
    this.weaponPill.className = 'weapon-pill' + (armed ? ' armed' : '');
    this.weaponPill.innerHTML = armed
      ? `🔫 <b>Pistol Drawn</b> <small>(LMB shoot · G holster)</small>`
      : `🤚 <span>Holstered</span> <small>(Press G or RMB)</small>`;
    this.crosshair.classList.toggle('show', armed);
    this.crosshair.classList.toggle('on-target', !!targetName);
    if (targetName) {
      this.crosshairLabel.textContent = holdPct > 0.05
        ? `${targetName} · intimidating ${Math.min(100, Math.round(holdPct * 100))}%`
        : `${targetName} · LMB to shoot`;
    } else {
      this.crosshairLabel.textContent = '';
    }
  }

  setDistrict(d: Cluster | null) {
    const id = d?.id ?? null;
    if (id === this.lastDistrict) return;
    this.lastDistrict = id;
    if (!d) return;
    this.banner.innerHTML = `<span class="district-kicker">ENTERING DISTRICT</span><div>${esc(d.name)}</div>`;
    this.banner.classList.add('show');
    window.clearTimeout(this.bannerTimer);
    this.bannerTimer = window.setTimeout(() => this.banner.classList.remove('show'), 3400);
  }

  showExposed(text: string) {
    this.exposed.textContent = text;
    this.exposed.classList.add('show');
    window.setTimeout(() => this.exposed.classList.remove('show'), 7500);
  }

  setWanted(level: number, copName: string | null) {
    const stars = Array.from({ length: 5 }, (_, i) => `<span class="${i < level ? 'on' : ''}">★</span>`).join('');
    this.wanted.innerHTML = `<div class="stars ${level > 0 ? 'hot' : ''}">${stars}</div><small>${copName ? (level > 0 ? `🚨 ${esc(copName)} pursuing!` : `Patrolled by ${esc(copName)}`) : 'No law nearby'}</small>`;
  }

  setCash(cash: number) { this.cash.textContent = `$${cash.toLocaleString()}`; }

  setFps(fps: number) { this.fps.textContent = `${fps.toFixed(0)} FPS`; }

  setPrompt(text: string | null, npc?: NPC | null) {
    const key = npc ? `npc:${npc.id}:${npc.mood}` : (text ?? '');
    if (key === this.lastPromptKey) return;
    this.lastPromptKey = key;
    if (!text && !npc) {
      this.prompt.classList.remove('show', 'npc-card');
      return;
    }
    if (npc) {
      this.prompt.className = 'prompt npc-card show';
      this.prompt.innerHTML = `
        <img class="prompt-avatar" src="${portraitUrl(npc.id)}" alt="${esc(npc.name)}" />
        <div class="prompt-meta">
          <b>${esc(npc.name)}</b>
          <span>${esc(npc.role)} · <em class="mood-${esc(npc.mood)}">${esc(npc.mood)}</em></span>
        </div>
        <div class="prompt-key"><kbd>E</kbd> Speak</div>
      `;
    } else {
      this.prompt.className = 'prompt show';
      this.prompt.textContent = text ?? '';
    }
  }

  setTickTimer(seconds: number, busy: boolean) {
    this.tickTimer.textContent = busy ? 'AI thinking…' : `${Math.ceil(seconds)}s`;
    this.tickBtn.disabled = busy;
  }

  setUsage(u: UsageInfo | undefined, mode: string) {
    if (!u) return;
    const model = u.mock ? 'MOCK' : u.model_fast + (u.smart_enabled ? ` + ${u.model_smart}` : '');
    this.cost.innerHTML = `<span class="mode-pill ${mode}">${mode === 'agents' ? 'GEMINI AGENTS' : 'UTILITY RULES'}</span> <span>${esc(model)}</span><br>${u.calls} calls · ${u.cache_hits} cached · ${(u.prompt_tokens + u.output_tokens).toLocaleString()} tok · <b>$${u.cost_usd.toFixed(4)}</b>`;
  }

  toast(text: string, cls = '') {
    const t = el('div', `toast ${cls}`);
    t.textContent = text;
    this.toasts.appendChild(t);
    window.setTimeout(() => t.classList.add('show'), 10);
    window.setTimeout(() => { t.classList.remove('show'); window.setTimeout(() => t.remove(), 400); }, 5200);
  }

  fragment(text: string) {
    const f = el('div', 'fragment');
    f.textContent = text;
    f.style.left = `${30 + Math.random() * 38}%`;
    this.fragments.appendChild(f);
    window.setTimeout(() => f.classList.add('show'), 10);
    window.setTimeout(() => { f.classList.add('fade'); window.setTimeout(() => f.remove(), 2500); }, 5500);
  }

  // ---- Cinematic Cutscene Dialogue System -----------------------------------------------------
  get isCutsceneOpen(): boolean {
    return this.cutsceneWrap.classList.contains('open');
  }

  openCutscene(
    npc: NPC,
    world: WorldState,
    initial: CutsceneTurn,
    callbacks: CutsceneCallbacks,
  ) {
    this.csNpc = npc;
    this.csCallbacks = callbacks;
    this.csTalkOpen = false;
    this.csBusy = false;
    document.body.classList.add('menu-open', 'cutscene-active');
    document.exitPointerLock?.();

    const isPoliceStop = !!initial.policeStop || (npc.is_police && npc.wanted_level >= 1);
    const eyewitness = !!initial.policeEyewitness;
    const clusterName = world.clusters.find((c) => c.id === npc.home_cluster)?.name ?? npc.cluster;
    const suggestions = buildSuggestions(npc, world, isPoliceStop, initial.crimeAgeSec ?? 60);

    // If the police officer SAW YOU DO IT first-hand, NO ALIBI OPTION — you can only shoot it out, run, or try a desperate bribe!
    let actionsHtml: string;
    let promptLabel: string;
    if (isPoliceStop && eyewitness) {
      promptLabel = `⚠️ ${esc(npc.name)} watched you do it with their own eyes — alibis won't save you!`;
      actionsHtml = `
        <button type="button" class="cs-act danger" data-act="pull_gun"><kbd>1</kbd><span>🔫 Draw Pistol & Shoot Cop!</span></button>
        <button type="button" class="cs-act warn" data-act="flee"><kbd>2</kbd><span>🏃 Shove Past & Sprint Away!</span></button>
        <button type="button" class="cs-act" data-act="bribe" ${world.player.cash < 200 ? 'disabled title="Need $200"' : ''}><kbd>3</kbd><span>💵 Desperate Bribe ($200)</span></button>
      `;
    } else if (isPoliceStop) {
      promptLabel = 'Officer is questioning you based on street rumours — what do you do?';
      actionsHtml = `
        <button type="button" class="cs-act primary" data-act="talk"><kbd>1</kbd><span>💬 Talk (type above)</span></button>
        <button type="button" class="cs-act" data-act="bribe" ${world.player.cash < 200 ? 'disabled title="Need $200"' : ''}><kbd>2</kbd><span>💵 Slip Bribe ($200)</span></button>
        <button type="button" class="cs-act warn" data-act="flee"><kbd>3</kbd><span>🏃 Break & Sprint Away!</span></button>
        <button type="button" class="cs-act danger" data-act="pull_gun"><kbd>4</kbd><span>🔫 Pull Gun on Officer!</span></button>
      `;
    } else {
      promptLabel = 'What do you do?';
      actionsHtml = `
        <button type="button" class="cs-act primary" data-act="talk"><kbd>1</kbd><span>💬 Talk (type above)</span></button>
        <button type="button" class="cs-act" data-act="interrogate"><kbd>2</kbd><span>🔍 Interrogate</span></button>
        <button type="button" class="cs-act" data-act="bribe" ${world.player.cash < 200 ? 'disabled title="Need $200"' : ''}><kbd>3</kbd><span>💵 Bribe $200</span></button>
        <button type="button" class="cs-act danger" data-act="pull_gun"><kbd>4</kbd><span>🔫 Pull Gun</span></button>
        <button type="button" class="cs-act ghost" data-cs-close><kbd>Esc</kbd><span>🚶 Walk Away</span></button>
      `;
    }

    const kickerLabel = isPoliceStop
      ? (eyewitness ? '🚨 CAUGHT RED-HANDED' : '🚨 POLICE QUESTIONING')
      : 'CONVERSATION';

    this.cutsceneWrap.innerHTML = `
      <div class="cs-letterbox-top">
        <div class="cs-top-meta">
          <span class="cs-kicker ${isPoliceStop ? 'police-kicker' : ''}">${kickerLabel}</span>
          <span class="cs-location">${esc(clusterName)}</span>
        </div>
        ${isPoliceStop ? '' : `<button class="cs-leave-top" type="button" data-cs-close>Esc · Walk Away</button>`}
      </div>
      <div class="cs-stage">
        <div class="cs-card ${isPoliceStop ? 'police-card' : ''}">
          <div class="cs-portrait-col">
            <div class="cs-portrait-frame mood-${esc(npc.mood)}">
              <img class="cs-portrait" src="${portraitUrl(npc.id)}" alt="${esc(npc.name)}" />
              <span class="cs-mood-pill">${esc(npc.mood)}</span>
            </div>
            <div class="cs-opinion">
              <span>${npc.is_police ? `Wanted ${npc.wanted_level}★` : 'Trust / Opinion'}</span>
              <b class="cs-op-val">${npc.opinion_of_player > 0 ? '+' : ''}${npc.opinion_of_player}</b>
              <div class="cs-op-bar"><i style="width:${((npc.opinion_of_player + 5) / 10) * 100}%"></i></div>
            </div>
          </div>

          <div class="cs-main-col">
            <div class="cs-header">
              <div>
                <h3 class="cs-name">${esc(npc.name)} <span class="voice-wave" title="Voice active">🔊</span></h3>
                <span class="cs-role">${esc(npc.role)}</span>
              </div>
              <div class="cs-badges"></div>
            </div>

            <div class="cs-speech-box">
              <p class="cs-line"></p>
              <div class="cs-thought"></div>
            </div>

            <div class="cs-talk-drawer">
              <div class="cs-chips">
                ${suggestions.map((s) => `<button type="button" class="cs-chip" data-chip="${esc(s)}">“${esc(s)}”</button>`).join('')}
              </div>
              <div class="cs-talk-input-row">
                <input type="text" class="cs-input" maxlength="200" placeholder="Or say it in your own words…" />
                <button type="button" class="btn cs-send">Speak</button>
                <button type="button" class="btn ghost cs-cancel-talk">Back</button>
              </div>
            </div>

            <div class="cs-actions">
              <div class="cs-prompt-label">${promptLabel}</div>
              <div class="cs-action-grid ${isPoliceStop && !eyewitness ? 'grid-2x2' : ''}">
                ${actionsHtml}
              </div>
            </div>
          </div>
        </div>
      </div>
    `;

    this.cutsceneWrap.classList.add('open');
    this.updateCutsceneTurn(npc, world, initial);

    this.cutsceneWrap.querySelectorAll('[data-cs-close]').forEach((b) => {
      (b as HTMLElement).onclick = () => { if (!this.csBusy) this.closeCutscene(); };
    });

    const input = this.cutsceneWrap.querySelector('.cs-input') as HTMLInputElement;
    const drawer = this.cutsceneWrap.querySelector('.cs-talk-drawer') as HTMLDivElement;
    const actionsBar = this.cutsceneWrap.querySelector('.cs-actions') as HTMLDivElement;

    // The player can always type their own words: the drawer stays open and the action row stays visible.
    const toggleTalkDrawer = (open: boolean) => {
      this.csTalkOpen = open;
      drawer.classList.add('open');
      actionsBar.style.display = '';
      if (open) window.setTimeout(() => input.focus(), 20);
    };

    const submitTalk = async (msg: string) => {
      const trimmed = msg.trim();
      if (!trimmed || this.csBusy || !this.csCallbacks) return;
      input.value = '';
      toggleTalkDrawer(false);
      await this.csCallbacks.onTalk(trimmed);
    };

    this.csSubmit = submitTalk;
    (this.cutsceneWrap.querySelector('.cs-send') as HTMLButtonElement).onclick = () => submitTalk(input.value);
    (this.cutsceneWrap.querySelector('.cs-cancel-talk') as HTMLButtonElement).onclick = () => toggleTalkDrawer(false);
    input.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') submitTalk(input.value);
      if (e.key === 'Escape') toggleTalkDrawer(false);
    };

    this.renderChips(suggestions);
    toggleTalkDrawer(false);

    this.cutsceneWrap.querySelectorAll('[data-act]').forEach((btn) => {
      (btn as HTMLButtonElement).onclick = async () => {
        if (this.csBusy || !this.csCallbacks) return;
        const act = (btn as HTMLElement).dataset.act!;
        if (act === 'talk') toggleTalkDrawer(true);
        else await this.csCallbacks.onAction(act as 'interrogate' | 'bribe' | 'pull_gun' | 'flee');
      };
    });

    if (this.csKeyHandler) window.removeEventListener('keydown', this.csKeyHandler);
    this.csKeyHandler = (e: KeyboardEvent) => {
      if (!this.isCutsceneOpen || this.csBusy) return;
      if (document.activeElement === input) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        if (this.csTalkOpen) toggleTalkDrawer(false);
        else if (isPoliceStop) this.csCallbacks?.onAction('flee');
        else this.closeCutscene();
      } else if (!this.csTalkOpen) {
        if (isPoliceStop && eyewitness) {
          if (e.key === '1') { e.preventDefault(); this.csCallbacks?.onAction('pull_gun'); }
          else if (e.key === '2') { e.preventDefault(); this.csCallbacks?.onAction('flee'); }
          else if (e.key === '3') {
            const b = this.cutsceneWrap.querySelector('[data-act="bribe"]') as HTMLButtonElement | null;
            if (b && !b.disabled) { e.preventDefault(); this.csCallbacks?.onAction('bribe'); }
          }
        } else if (isPoliceStop) {
          if (e.key === '1') { e.preventDefault(); toggleTalkDrawer(true); }
          else if (e.key === '2') {
            const b = this.cutsceneWrap.querySelector('[data-act="bribe"]') as HTMLButtonElement | null;
            if (b && !b.disabled) { e.preventDefault(); this.csCallbacks?.onAction('bribe'); }
          } else if (e.key === '3') { e.preventDefault(); this.csCallbacks?.onAction('flee'); }
          else if (e.key === '4') { e.preventDefault(); this.csCallbacks?.onAction('pull_gun'); }
        } else {
          if (e.key === '1') { e.preventDefault(); toggleTalkDrawer(true); }
          else if (e.key === '2') { e.preventDefault(); this.csCallbacks?.onAction('interrogate'); }
          else if (e.key === '3') {
            const b = this.cutsceneWrap.querySelector('[data-act="bribe"]') as HTMLButtonElement | null;
            if (b && !b.disabled) { e.preventDefault(); this.csCallbacks?.onAction('bribe'); }
          } else if (e.key === '4') { e.preventDefault(); this.csCallbacks?.onAction('pull_gun'); }
        }
      }
    };
    window.addEventListener('keydown', this.csKeyHandler);
  }

  private csSubmit: ((msg: string) => Promise<void>) | null = null;

  /** Replace the reply chips with options written for the NPC's latest line. */
  renderChips(options: string[]) {
    const box = this.cutsceneWrap.querySelector('.cs-chips') as HTMLDivElement | null;
    if (!box) return;
    box.innerHTML = options.map((s) => `<button type="button" class="cs-chip" data-chip="${esc(s)}">“${esc(s)}”</button>`).join('');
    box.querySelectorAll('[data-chip]').forEach((chip) => {
      (chip as HTMLButtonElement).onclick = () => this.csSubmit?.((chip as HTMLElement).dataset.chip ?? '');
    });
  }

  setCutsceneBusy(busy: boolean, statusText = 'Thinking…') {
    this.csBusy = busy;
    if (!this.isCutsceneOpen) return;
    this.cutsceneWrap.classList.toggle('busy', busy);
    this.cutsceneWrap.querySelectorAll('button, input').forEach((el) => {
      if ((el as HTMLElement).dataset.act === 'bribe' && !busy && this.csNpc) return;
      (el as HTMLButtonElement).disabled = busy;
    });
    if (busy) {
      const lineEl = this.cutsceneWrap.querySelector('.cs-line') as HTMLElement | null;
      const thEl = this.cutsceneWrap.querySelector('.cs-thought') as HTMLElement | null;
      if (lineEl) lineEl.textContent = '•••';
      if (thEl) thEl.textContent = statusText;
    }
  }

  updateCutsceneTurn(npc: NPC, world: WorldState, turn: CutsceneTurn) {
    this.csNpc = npc;
    if (!this.isCutsceneOpen) return;
    const frame = this.cutsceneWrap.querySelector('.cs-portrait-frame');
    if (frame) frame.className = `cs-portrait-frame mood-${npc.mood}`;
    const moodPill = this.cutsceneWrap.querySelector('.cs-mood-pill');
    if (moodPill) moodPill.textContent = npc.mood;

    const opVal = this.cutsceneWrap.querySelector('.cs-op-val');
    if (opVal) opVal.textContent = `${npc.opinion_of_player > 0 ? '+' : ''}${npc.opinion_of_player}`;
    const opBar = this.cutsceneWrap.querySelector('.cs-op-bar i') as HTMLElement | null;
    if (opBar) opBar.style.width = `${((npc.opinion_of_player + 5) / 10) * 100}%`;

    const bribeBtn = this.cutsceneWrap.querySelector('[data-act="bribe"]') as HTMLButtonElement | null;
    if (bribeBtn) bribeBtn.disabled = world.player.cash < 200;

    // If the player cleared their wanted level (via alibi or bribe), let them walk away cleanly!
    if (npc.is_police && npc.wanted_level === 0) {
      const grid = this.cutsceneWrap.querySelector('.cs-action-grid');
      const label = this.cutsceneWrap.querySelector('.cs-prompt-label');
      if (label) label.textContent = `${npc.name} is letting you go.`;
      if (grid) {
        grid.className = 'cs-action-grid';
        grid.innerHTML = `<button type="button" class="cs-act primary" data-cs-close><kbd>Esc</kbd><span>🚶 Walk Free</span></button>`;
        grid.querySelectorAll('[data-cs-close]').forEach((b) => {
          (b as HTMLElement).onclick = () => { if (!this.csBusy) this.closeCutscene(); };
        });
      }
    }

    const badges = this.cutsceneWrap.querySelector('.cs-badges') as HTMLElement | null;
    if (badges) {
      let html = '';
      if (turn.policeEyewitness) html += `<span class="cs-tag bad">Saw You Do It</span>`;
      if (npc.bribed) html += `<span class="cs-tag good">Bribed</span>`;
      if (npc.threatened) html += `<span class="cs-tag bad">Threatened</span>`;
      if (turn.badge) html += `<span class="cs-tag ${turn.badgeKind ?? 'info'}">${esc(turn.badge)}</span>`;
      badges.innerHTML = html;
    }

    const lineEl = this.cutsceneWrap.querySelector('.cs-line') as HTMLElement | null;
    if (lineEl) typewriter(lineEl, turn.line ? `“${turn.line}”` : '…', 14);
    if (turn.options && turn.options.length) this.renderChips(turn.options);

    const thEl = this.cutsceneWrap.querySelector('.cs-thought') as HTMLElement | null;
    if (thEl) {
      thEl.textContent = turn.thought ? `💭 ${turn.thought}` : '';
      thEl.style.display = turn.thought ? 'block' : 'none';
    }
  }

  closeCutscene() {
    if (!this.isCutsceneOpen) return;
    this.cutsceneWrap.classList.remove('open', 'busy');
    this.cutsceneWrap.innerHTML = '';
    document.body.classList.remove('menu-open', 'cutscene-active');
    if (this.csKeyHandler) {
      window.removeEventListener('keydown', this.csKeyHandler);
      this.csKeyHandler = null;
    }
    const cb = this.csCallbacks;
    this.csCallbacks = null;
    this.csNpc = null;
    cb?.onClose();
  }

  drawMinimap(world: WorldState, player: { x: number; z: number; yaw: number }, npcs: Map<string, MinimapDot>) {
    const c = this.minimap.getContext('2d')!;
    const W = this.minimap.width, H = this.minimap.height;
    c.clearRect(0, 0, W, H);
    c.fillStyle = 'rgba(14, 18, 30, 0.84)';
    c.fillRect(0, 0, W, H);
    const sx = (x: number) => ((x + 150) / 310) * W;
    const sz = (z: number) => ((z + 170) / 240) * H;
    c.strokeStyle = 'rgba(255,255,255,0.28)';
    c.lineWidth = 3.5;
    const g = world.clusters.find((k) => k.id === 'grove_street')!;
    const o = world.clusters.find((k) => k.id === 'ocean_beach')!;
    const v = world.clusters.find((k) => k.id === 'valentine')!;
    c.beginPath(); c.moveTo(sx(g.x), sz(g.z)); c.lineTo(sx(o.x), sz(o.z)); c.moveTo(sx(0), sz(0)); c.lineTo(sx(v.x), sz(v.z)); c.stroke();
    const cols: Record<string, string> = { grove_street: '#7ed957', ocean_beach: '#ff73b9', valentine: '#e0b079' };
    for (const d of world.clusters) {
      c.fillStyle = cols[d.id] + '44';
      c.strokeStyle = cols[d.id] + 'aa';
      c.lineWidth = 1.5;
      c.beginPath(); c.arc(sx(d.x), sz(d.z), 30, 0, Math.PI * 2); c.fill(); c.stroke();
      c.fillStyle = '#fff'; c.font = '600 10px system-ui'; c.textAlign = 'center';
      c.fillText(d.name.split(',')[0].split(' (')[0], sx(d.x), sz(d.z) - 34);
    }
    for (const [, n] of npcs) {
      if (!n.alive) continue;
      if (n.crowd) {
        c.fillStyle = n.knowsRumour ? '#ff8a3d' : 'rgba(255,255,255,0.42)';
        c.beginPath(); c.arc(sx(n.x), sz(n.z), n.knowsRumour ? 2.4 : 1.7, 0, Math.PI * 2); c.fill();
        continue;
      }
      c.fillStyle = n.police ? (n.chasing ? '#ff2a3c' : '#ff6a6a') : '#ffe074';
      c.beginPath(); c.arc(sx(n.x), sz(n.z), n.police ? 4.4 : 3.1, 0, Math.PI * 2); c.fill();
    }
    c.save(); c.translate(sx(player.x), sz(player.z)); c.rotate(-player.yaw);
    c.fillStyle = '#4fd8ff'; c.strokeStyle = '#0b0f1a'; c.lineWidth = 1.5;
    c.beginPath(); c.moveTo(0, -8); c.lineTo(5.5, 5.5); c.lineTo(0, 2.5); c.lineTo(-5.5, 5.5); c.closePath(); c.fill(); c.stroke();
    c.restore();
  }
}

function buildSuggestions(npc: NPC, world: WorldState, isPoliceStop: boolean, crimeAgeSec: number): string[] {
  const chips: string[] = [];
  if (isPoliceStop) {
    const justHappened = crimeAgeSec < 45;
    if (npc.home_cluster === 'ocean_beach') {
      chips.push(justHappened
        ? "Whoa Officer, I heard the shot too—some maniac in a red sports car just tore off!"
        : "I've been over by the beach talking to Lance Vance, ask him!");
      chips.push("Check my hands, Officer—I was just walking past Ken's office when people started screaming!");
    } else if (npc.home_cluster === 'valentine') {
      chips.push(justHappened
        ? "Easy Sheriff! I heard the gunshot from the saloon porch—some rider galloped off!"
        : "Sheriff, I've been drinking with Dutch van der Linde, ask him yourself!");
      chips.push("You got the wrong man, Sheriff—folks on this street blame strangers for everything!");
    } else {
      chips.push(justHappened
        ? "Chill Tenpenny! Shots came from a green lowrider that just peeled out!"
        : "Man, I've been hanging by the court with CJ and Sweet, ask them!");
      chips.push("Wasn't me, Officer—everybody on this block lies to save their own neck!");
    }
    return chips;
  }
  for (const cid of world.player.known) {
    const cl = world.claims[cid];
    if (cl && cl.accused_id && cl.secret) {
      const meta = world.secret_meta[cl.secret];
      if (meta && meta.leader === npc.id) chips.push(cl.text);
    }
  }
  if (npc.home_cluster === 'ocean_beach') {
    chips.push('I was at the Malibu club all night, ask Lance');
    if (npc.id === 'tommy') chips.push('Lance Vance is planning to sell you out to his old bosses');
  } else if (npc.home_cluster === 'valentine') {
    chips.push("Who's been feeding information to the law?");
    if (npc.id === 'dutch') chips.push('Micah is the rat. He is informing for the Pinkertons.');
  } else {
    chips.push('I got nothing to do with that Vice City job, ask CJ');
    if (npc.id === 'sweet') chips.push('Big Smoke is secretly working with Officer Tenpenny');
  }
  chips.push('What have you been hearing around town?');
  return chips.slice(0, 3);
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag); e.className = cls; return e;
}
