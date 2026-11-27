# Kaanaphoosi: Rockstar Crossroads

**An AI gossip engine for game NPCs, powered by Gemini.**
*GTA NPCs react to what they see. Ours talk about it, and lie about it.*

A 3D open-world sandbox built for the Google Gemini 4 Sprints hackathon. Three districts from three eras
(Grove Street 1992, Ocean Beach 1986, Valentine 1899) share twelve NPCs. Every game tick, Gemini acts as
the brain of each active NPC: it picks one action from a list the code allows, writes what the NPC says in
the voice of its era, and gives a one-line private reason. Rumours spread NPC to NPC, mutate with each
retelling, and change how the world treats the player. Code validates every decision and falls back to a
utility-AI rules mode on error or timeout.

Every district hides a traitor. Overheard lines, interrogation, bribes and threats let the player trace a
rumour back to its source and expose the rat to the district leader.

## Run it

```bash
cp .env.example .env         # add GEMINI_API_KEY
npm install
npm run dev                  # Vite on :5173, API on :8080
npm test                     # engine tests, MOCK_GEMINI=1 (no API calls)
npm run build && npm start   # production: Express serves the built client on $PORT
```

Deploy:

```bash
gcloud run deploy kaanaphoosi --source . --region asia-south1 --allow-unauthenticated \
  --set-env-vars GEMINI_API_KEY=...,MODEL_FAST=gemini-3.8-flash,MODEL_SMART=gemini-4-carbon,SMART_ENABLED=0
```

Environment:

| Variable | Meaning |
| --- | --- |
| `GEMINI_API_KEY` | server-side only, never shipped to the client |
| `MODEL_FAST` | Flash model for perception, decisions and dialogue (`gemini-3.8-flash`) |
| `MODEL_SMART` | Gemini 4 Carbon, used for high-salience agents when `SMART_ENABLED=1` |
| `MOCK_GEMINI=1` | no API calls, rules mode everywhere (tests, offline demos) |
| `TTS_ENGINE` | `auto` (Gemini TTS when a key is present), `gemini`, `kokoro` (local Kokoro-82M, slow on CPU) or `macos` (`say`) |
| `MODEL_TTS` | Gemini TTS model (`gemini-3.8-flash-tts`), streamed as PCM so speech starts in about a second |

Controls: **WASD** move, **Shift** sprint, mouse look (click to capture), **E** talk/interrogate/bribe/threaten/silence,
**R** rob the briefcase, **F** drive the red car, **Tab** side panel, **N** next tick, **M** sound.
Query options for demos: `?autostart=1`, `&rules=1`, `&character=cj|tommy|arthur`, `&script=rob,tick,panel:log`.

## Architecture

```mermaid
flowchart LR
  subgraph Client [Browser: Vite + Three.js]
    W[3D world<br/>districts, props, lighting]
    A[Actors<br/>NPCs, player, car]
    U[HUD + side panel<br/>bubbles, minimap, rumour map]
  end
  subgraph Server [Node + Express]
    R[/api routes/]
    subgraph Engine [server/engine, plain TypeScript]
      P[witness.ts<br/>spatial perception]
      G[guardrails.ts<br/>allowed actions, validation,<br/>FJ beliefs, claim mutation]
      T[tick.ts<br/>active agents, apply, police, exposure]
      F[fallback.ts<br/>utility-AI rules mode]
      X[actions.ts<br/>talk, bribe, threaten,<br/>silence, interrogate]
    end
    GM[gemini.ts<br/>JSON schemas, timeout,<br/>cache, usage counter]
  end
  GEM[(Gemini API<br/>Flash / Carbon / Image)]
  U -->|positions, actions| R
  R --> X --> P
  R --> T --> G
  T -->|one call per agent| GM
  X -->|Call 1 read event<br/>Call 3 talk| GM
  GM <--> GEM
  G -. invalid / timeout .-> F
  R -->|state, decisions, overheard| U
```

### The four Gemini calls

| Call | Model | Purpose | Guardrail |
| --- | --- | --- | --- |
| 1. Read event | Flash, t=0.2 | player action text to `{action, victim, severity, facts}` | facts limited to what a bystander could see |
| 2. Agent decision | Flash (Carbon for leaders/agitated agents when enabled), t=0.8, **one isolated call per agent** | action, line, thought, new claim, belief verdicts, emotion deltas | action must be in `allowed_actions`, target reachable, distortion capped, secret-leak check, else rules fallback |
| 3. Talk and persuade | Flash, t=0.7 | in-character reply, `convinced 0-5`, `revealed` | `max_reveal` computed in code **before** the prompt; the prompt is projected so a secret the NPC may not reveal is never in the context; direct witnesses are capped at `round(5 * (1 - certainty))` |
| 4. Portraits | Image model, once per NPC | stylised original portraits cached to disk | prompt forbids real people and existing characters |
| 5. Voice | `gemini-3.8-flash-tts`, streamed | one distinct prebuilt voice and delivery style per character; every line is synthesised the moment it is written and cached | text and audio are shown together: the bubble appears when the first audio chunk plays |
| 6. Lines | Flash, t=1.0 | batches of 4 variant lines for recurring situations (police shouts, reactions to a drawn gun) | each NPC remembers its last 5 lines and is told never to reuse them |

Every response is JSON mode with a `responseSchema`, has an 8 s timeout, and is cached by
`seed + tick + input hash` so a replay of the demo costs nothing. `usageMetadata` feeds a live cost counter.

### Engine rules worth knowing

- **Perception is spatial.** `P = max(occ * (1 - d/22), 0.5 * (1 - d/R_hear))`, `certainty = P * observability/5`,
  facts caught `k = max(1, round(N * certainty))`. Ken (observability 1) at the desk catches one wrong detail;
  Ruiz down the block only hears a commotion and must learn the robbery from a report.
- **Claims are a tree** (`parent`, `root_id`) with symbol-grounded fields: `secret`, `accused_id`, `distortion`
  (monotone per hop, capped at `gossip - observability + floor(excitement/2)`). The win condition never reads text:
  a traitor is exposed when the district leader believes (strength >= 0.70) a claim with `secret = s_T`,
  `accused_id = T` and `distortion <= 1`.
- **Beliefs are continuous** (Friedkin-Johnsen): susceptibility `0.15 + 0.15 * (credulity - 1)`, source weight
  `trust/5 * (1 - 0.12 * distortion)`, corroboration bonus for a second independent teller, plus the hard rule
  that credulity <= 2 needs two tellers or first-hand sight. Conflicting versions of a story raise suspicion.
- **No echo chambers.** A `(root, u <-> v)` tell edge is used once; memory TTL grows only with new distinct sources;
  active agents are ranked by `3 * fresh + max(emotion) + 2 * near_player`, max 8 per tick.
- **Rules mode is a real baseline**: the same perception, beliefs and allowed actions, decided by normalised
  utility curves with seeded noise. Flipping the toggle isolates what Gemini adds: semantic distortion,
  era voice, judgement of free-text persuasion.

## Demo script

1. Rob Ken Rosenberg's law office in Ocean Beach (R at the desk) and drive off in the red car (F).
2. Next tick x3: Ruiz takes the report, Tommy confronts you, Ken tells Lance a wild version, Ken carries it to Grove Street.
3. Talk to Ken: "I was at the Malibu club all night, ask Lance" and watch Gemini judge it (Ken buys it, Tommy will not).
4. Settings: flip to Rules, Reset, replay: flatter behaviour, template lines.
5. Walk to Valentine, overhear Dutch, bribe Micah, interrogate him, tell Dutch. "Exposed!"

## Assets

Buildings, props and characters are procedural low-poly geometry (coloured capsules for characters). If a
Quaternius GLB with `idle` / `walk` / `run` clips is dropped at `public/assets/characters/character.glb`
it is used automatically. No official map, logo, landmark or character likeness is reproduced; names,
voices and personalities carry the crossover.
