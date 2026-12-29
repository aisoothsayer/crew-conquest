import type { CrewBoostKind } from "@openfront/engine-api/Schemas";
import { GameUpdateType } from "@openfront/engine-api/game/GameUpdates";
import { EventBus } from "@openfront/shared/EventBus";
import { html, LitElement, svg } from "lit";
import { customElement, state } from "lit/decorators.js";
import { Controller } from "../../Controller";
import { OBSERVED_GAME_ID } from "../../CrewBase";
import { GoToPositionEvent } from "../../TransformHandler";
import { SendCrewBoostResultEvent } from "../../Transport";
import { GameView } from "../../view";

// Where Danny's website keeps the BooBucks. The game never touches them: it
// asks, and the website takes them, gives them back and says how it went.
const API = "/api/crew-conquest/boosts";
const LEVELS = ["Easy", "Medium", "Hard"];

interface Offer {
  kind: CrewBoostKind;
  price: number;
}
interface Boosts {
  on: boolean;
  open: boolean;
  paused: boolean;
  inRound: boolean;
  // Which country is theirs. In this mode the game itself does not say: to it
  // everybody is watching.
  country: string | null;
  wallet: boolean;
  balance: number;
  level: number;
  left: number;
  most: number;
  offers: Offer[];
}

// Lucide icons (ISC), the website's own set.
const ICONS: Record<string, ReturnType<typeof svg>> = {
  coins: svg`<circle cx="8" cy="8" r="6"/><path d="M18.09 10.37A6 6 0 1 1 10.34 18"/><path d="M7 6h1v4"/><path d="m16.71 13.88.7.71-2.82 2.82"/>`,
  city: svg`<rect width="16" height="20" x="4" y="2" rx="2"/><path d="M9 22v-4h6v4M8 6h.01M16 6h.01M12 6h.01M12 10h.01M12 14h.01M16 10h.01M16 14h.01M8 10h.01M8 14h.01"/>`,
  factory: svg`<path d="M2 20a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8l-7 5V8l-7 5V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z"/><path d="M17 18h1M12 18h1M7 18h1"/>`,
  port: svg`<path d="M12 22V8M5 12H2a10 10 0 0 0 20 0h-3"/><circle cx="12" cy="5" r="3"/>`,
  sam: svg`<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>`,
  open: svg`<path d="m18 15-6-6-6 6"/>`,
  close: svg`<path d="m6 9 6 6 6-6"/>`,
};
const icon = (name: string, size = 20) =>
  html`<svg
    class="shrink-0"
    width=${size}
    height=${size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    ${ICONS[name]}
  </svg>`;

const BUILDINGS: [CrewBoostKind, string, string][] = [
  ["city", "City", "More people, more troops"],
  ["factory", "Factory", "Makes gold with your cities"],
  ["port", "Port", "Ships and trade by the water"],
  ["sam", "Missile defense", "Shoots down bombs"],
];
const SMARTER: Partial<Record<CrewBoostKind, [string, string]>> = {
  medium: ["Medium", "It builds more, sails and bombs"],
  hard: ["Hard", "Quick, greedy and mean"],
};
const NO: Record<string, string> = {
  off: "BooBucks help is switched off right now. Nothing spent.",
  closed: "The round is not running right now. Nothing spent.",
  paused: "The round is paused. Try again when it goes on. Nothing spent.",
  "not-in-round": "You have no country in this round. Nothing spent.",
  "no-wallet": "You need a BooBucks wallet first. Open your crew page.",
  "not-enough": "You do not have enough BooBucks for that.",
  "sold-out": "That is all you can buy this round. Nothing spent.",
  busy: "One at a time. Your last one is still on its way.",
  "no-room": "No room for that right now. You keep your BooBucks.",
  price: "The price changed. Have another look. Nothing spent.",
};
const coins = (n: number) => n.toLocaleString("en-US");

const isPhone = () =>
  window.matchMedia?.("(max-width: 639px)").matches === true;

/**
 * "Your country" in a computer free-for-all with BooBucks help on: make it
 * smarter or drop a building on it. Every player's copy of the match also
 * tells the server from here how each purchase turned out.
 */
@customElement("crew-boost-panel")
export class CrewBoostPanel extends LitElement implements Controller {
  public game: GameView;
  public eventBus: EventBus;

  @state() private boosts: Boosts | null = null;
  @state() private asking: Offer | null = null;
  @state() private sending = false;
  // On a phone it would cover half the map, so there it starts as one bar.
  @state() private folded = isPhone();
  @state() private alive = true;
  @state() private say =
    "Pick something. You always get asked before you spend.";
  @state() private good = false;
  @state() private spot: { x: number; y: number } | null = null;

  private running = false;
  private nextLook = 0;
  // Where this person's own last building went.
  private built = new Map<CrewBoostKind, { x: number; y: number }>();

  createRenderRoot() {
    return this;
  }

  init() {
    this.running =
      this.game.config().gameConfig().crewBoost === true &&
      !this.game.config().isReplay();
  }

  getTickIntervalMs() {
    return 0;
  }

  tick() {
    if (!this.running) return;
    const updates = this.game.updatesSinceLastTick();
    const me = this.mine();
    for (const u of updates?.[GameUpdateType.CrewBoost] ?? []) {
      // The stream view only watches; the server would ignore it.
      if (OBSERVED_GAME_ID === null)
        this.eventBus.emit(new SendCrewBoostResultEvent(u.boost, u.ok));
      if (u.ok && u.tile !== null && u.playerID === me?.id())
        this.built.set(u.kind, {
          x: this.game.x(u.tile),
          y: this.game.y(u.tile),
        });
    }
    if (OBSERVED_GAME_ID !== null) return;
    const alive = me !== null && me.isAlive();
    if (alive !== this.alive) this.alive = alive;
    if (Date.now() >= this.nextLook) void this.look();
  }

  private mine() {
    const id = this.boosts?.country;
    return id ? this.game.playerByClientID(id) : null;
  }

  private async look() {
    this.nextLook = Date.now() + 10_000;
    try {
      const r = await fetch(API, { cache: "no-store" });
      if (r.ok) this.boosts = (await r.json()) as Boosts;
    } catch {
      // The next look tries again.
    }
  }

  private tell(text: string, good = false) {
    this.say = text;
    this.good = good;
  }

  private async spend(offer: Offer) {
    if (this.sending) return;
    this.sending = true;
    this.asking = null;
    this.spot = null;
    this.built.delete(offer.kind);
    this.tell("On its way.");
    const init: RequestInit = {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Crew-Conquest": "1" },
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        kind: offer.kind,
        price: offer.price,
      }),
    };
    try {
      // The same request id: a second try can never buy twice.
      const r = await fetch(API, init).catch(() => fetch(API, init));
      const d = await r.json();
      if (!r.ok) this.tell(d.error ?? "That did not work. Try again.");
      else if (d.state === "built") this.done(offer.kind);
      else if (d.state === "waiting")
        this.tell(
          "Still checking. If nothing was built, your BooBucks come back by themselves.",
        );
      else this.tell(NO[d.reason] ?? "That did not work. Nothing spent.");
    } catch {
      this.tell(
        "The website did not answer. If nothing was built, your BooBucks come back by themselves.",
      );
    } finally {
      this.sending = false;
      void this.look();
    }
  }

  private done(kind: CrewBoostKind) {
    const level = SMARTER[kind];
    if (level) {
      this.tell(`Your country is on ${level[0]} now. ${level[1]}.`, true);
      return;
    }
    const name = BUILDINGS.find((b) => b[0] === kind)![1];
    this.spot = this.built.get(kind) ?? null;
    this.tell(`${name} built.`, true);
  }

  private show() {
    if (isPhone()) this.folded = true;
    this.eventBus.emit(new GoToPositionEvent(this.spot!.x, this.spot!.y));
  }

  private ask(offer: Offer) {
    this.asking = offer;
    this.updateComplete.then(() =>
      this.querySelector<HTMLButtonElement>("[data-yes]")?.focus(),
    );
  }

  private question(offer: Offer): string {
    const level = SMARTER[offer.kind];
    if (level)
      return `Make your country ${level[0]} for ${coins(offer.price)} BooBucks? It lasts until this round ends.`;
    const name = BUILDINGS.find((b) => b[0] === offer.kind)![1].toLowerCase();
    return `Build a ${name} for ${coins(offer.price)} BooBucks? You do not choose the spot.`;
  }

  render() {
    const b = this.boosts;
    if (!this.running || !b?.on || !b.open || !b.inRound || !this.alive)
      return html``;
    if (this.game.inSpawnPhase()) return html``;
    const up = b.offers.find((o) => SMARTER[o.kind]);
    const cheapest = Math.min(...b.offers.map((o) => o.price));
    const can = (o?: Offer) =>
      o !== undefined && !this.sending && !b.paused && b.balance >= o.price;
    // Folded, the bar stays a little see-through: under a solid one along the
    // screen's edge, Chrome can leave a blank strip at the far side of the map.
    return html`
      <section
        aria-label="Help your country"
        class="fixed z-[900] right-0 bottom-0 w-full sm:bottom-auto sm:top-12 sm:w-[340px] max-h-[48vh] sm:max-h-[calc(100vh-4rem)] overflow-y-auto bg-[#0e1420]/95 text-white text-sm border-t sm:border-l sm:border-b border-[#2b3650] pointer-events-auto"
        @contextmenu=${(e: Event) => e.preventDefault()}
      >
        <button
          class="sticky top-0 z-10 w-full min-h-12 px-4 flex items-center gap-2 ${this
            .folded
            ? ""
            : "bg-[#0e1420]"} text-left"
          aria-expanded=${String(!this.folded)}
          @click=${() => (this.folded = !this.folded)}
        >
          <span class="text-lg font-bold flex-1"
            >${this.folded ? "Help your country" : "Your country"}</span
          >
          <span class="flex items-center gap-1.5 text-[#f5e14b] font-bold"
            >${icon("coins", 18)} ${coins(b.balance)} BooBucks</span
          >
          ${icon(this.folded ? "open" : "close", 18)}
        </button>
        ${this.folded
          ? ""
          : html`<div class="px-4 pb-4 flex flex-col gap-3">
              <p class="text-[#a8b3cf]">
                You are
                <b class="text-white">${this.mine()?.name()}</b>. The computer
                plays for you. You can help it.
              </p>
              <div
                role="status"
                class="border ${this.good
                  ? "border-[#4fd08a]"
                  : "border-[#2b3650]"} bg-black/40 px-3 py-2 flex items-center gap-2"
              >
                <span class="flex-1"
                  >${b.wallet ? this.say : NO["no-wallet"]}</span
                >
                ${this.spot
                  ? html`<button
                      class="min-h-11 px-3 border border-[#4fd08a] font-bold"
                      @click=${() => this.show()}
                    >
                      Show me
                    </button>`
                  : ""}
              </div>
              ${this.asking
                ? html`<div class="border-2 border-[#f5e14b] p-3">
                    <p class="font-bold mb-2">${this.question(this.asking)}</p>
                    <div class="flex gap-2">
                      <button
                        data-yes
                        class="flex-1 min-h-11 bg-[#f5e14b] text-black font-bold"
                        @click=${() => this.spend(this.asking!)}
                      >
                        Yes, spend it
                      </button>
                      <button
                        class="flex-1 min-h-11 border border-[#2b3650] font-bold"
                        @click=${() => {
                          this.asking = null;
                          this.tell("Nothing spent.");
                        }}
                      >
                        No
                      </button>
                    </div>
                  </div>`
                : ""}
              ${b.wallet && b.offers.length > 0 && b.balance < cheapest
                ? html`<p class="font-bold">
                    You need ${coins(cheapest)} BooBucks for the cheapest one.
                    You have ${coins(b.balance)}.
                  </p>`
                : ""}
              <div>
                <h2 class="text-base font-bold mb-1.5">Make it smarter</h2>
                <div class="grid grid-cols-3 gap-1.5 mb-1.5">
                  ${LEVELS.map(
                    (name, i) =>
                      html`<span
                        class="py-2 text-center font-bold ${i <= b.level
                          ? "bg-[#7bdcf7] text-black"
                          : "border border-[#2b3650] text-[#a8b3cf]"}"
                        >${name}</span
                      >`,
                  )}
                </div>
                ${up
                  ? html`<button
                      class="w-full min-h-12 px-3 py-2 flex items-center gap-2 text-left bg-[#f5e14b] text-black disabled:opacity-45"
                      ?disabled=${!can(up)}
                      @click=${() => this.ask(up)}
                    >
                      <span class="flex-1"
                        ><b>Make it ${SMARTER[up.kind]![0]}</b
                        ><small class="block">${SMARTER[up.kind]![1]}</small>
                      </span>
                      <b>${coins(up.price)}</b>
                    </button>`
                  : html`<p class="text-[#a8b3cf]">As smart as it gets.</p>`}
              </div>
              <div>
                <h2 class="text-base font-bold">Build something</h2>
                <p class="text-[#a8b3cf] mb-1.5">
                  It lands on a random spot on your land. ${b.left} of ${b.most}
                  left this round.
                </p>
                <div class="flex flex-col gap-1.5">
                  ${BUILDINGS.map(([kind, name, what]) => {
                    const offer = b.offers.find((o) => o.kind === kind);
                    return html`<button
                      class="min-h-12 px-3 py-1.5 flex items-center gap-3 text-left border border-[#2b3650] bg-[#151d2e] disabled:opacity-45"
                      ?disabled=${!can(offer)}
                      @click=${() => this.ask(offer!)}
                    >
                      ${icon(kind)}
                      <span class="flex-1"
                        ><b>${name}</b
                        ><small class="block text-[#a8b3cf]">${what}</small>
                      </span>
                      <b class="text-[#f5e14b]"
                        >${offer ? coins(offer.price) : ""}</b
                      >
                    </button>`;
                  })}
                </div>
              </div>
            </div>`}
      </section>
    `;
  }
}
