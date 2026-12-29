import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

// Who somebody is comes from the website's own Twitch sign-in. The website
// answers "who is this cookie"; this file turns the answer into the short
// signed ticket the game asks for. No Twitch token ever reaches the game.
export interface CrewUser {
  twitchId: string;
  login: string;
  name: string;
  avatar: string;
  canHost: boolean;
}
export interface TicketClaims {
  iss: string;
  aud: string;
  sub: string;
  jti: string;
  iat: number;
  exp: number;
  provider: "twitch" | "crew-observer";
  role: "crew-host" | "crew-viewer" | "crew-observer";
  observerGameID?: string;
  user?: CrewUser;
}
const AUDIENCE = "danny-crew-conquest";
const TICKET_S = 15 * 60;
// A signed-in player's open match outlives the ticket, up to the website's own
// four hour sign-in.
const MATCH_S = 4 * 60 * 60;

const b64 = (value: string | Buffer) =>
  Buffer.from(value).toString("base64url");
function same(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

// The same stable id the old server used, so a person keeps one identity.
export function subjectFor(id: string): string {
  const bytes = createHash("sha256")
    .update("danny-openfront:twitch:" + id)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 80;
  bytes[8] = (bytes[8] & 63) | 128;
  return bytes.toString("base64url");
}

// The website says who is asking, and whether that is Danny.
export function parseUser(value: unknown): CrewUser | null {
  const user = (value as { user?: Record<string, unknown> } | null)?.user;
  if (!user) return null;
  const { id, login, name, avatar, host } = user;
  if (typeof id !== "string" || !/^[1-9]\d{0,24}$/.test(id)) return null;
  if (typeof login !== "string" || !/^[a-z0-9_]{1,25}$/.test(login))
    return null;
  return {
    twitchId: id,
    login,
    name: typeof name === "string" && name ? name.slice(0, 100) : login,
    avatar:
      typeof avatar === "string" &&
      /^https:\/\/[a-z0-9.-]+\.jtvnw\.net\//.test(avatar)
        ? avatar.slice(0, 1000)
        : "",
    canHost: host === true,
  };
}

export class Tickets {
  private readonly secret: string;
  private readonly now: () => number;
  // Written out in full so Node can run this file in the tests as it is.
  constructor(secret: string, now: () => number = Date.now) {
    this.secret = secret;
    this.now = now;
  }

  private sign(body: string): string {
    return createHmac("sha256", this.secret).update(body).digest("base64url");
  }
  private issueClaims(claims: Omit<TicketClaims, "iss" | "aud" | "jti">) {
    const body = [
      { alg: "HS256", typ: "JWT" },
      {
        iss: AUDIENCE,
        aud: AUDIENCE,
        jti: randomBytes(16).toString("base64url"),
        ...claims,
      },
    ]
      .map((part) => b64(JSON.stringify(part)))
      .join(".");
    return `${body}.${this.sign(body)}`;
  }
  issue(user: CrewUser): string {
    const iat = Math.floor(this.now() / 1000);
    return this.issueClaims({
      sub: subjectFor(user.twitchId),
      iat,
      exp: iat + TICKET_S,
      provider: "twitch",
      role: user.canHost ? "crew-host" : "crew-viewer",
      user,
    });
  }
  issueObserver(gameID: string, viewerID: string): string {
    const iat = Math.floor(this.now() / 1000);
    return this.issueClaims({
      sub: subjectFor("observer:" + viewerID),
      iat,
      exp: iat + MATCH_S,
      provider: "crew-observer",
      role: "crew-observer",
      observerGameID: gameID,
    });
  }
  // Null when the ticket is not ours, was changed, or is too old. `admitted`
  // is for somebody already in the match.
  verify(ticket: unknown, admitted = false): TicketClaims | null {
    if (typeof ticket !== "string" || ticket.length > 4096) return null;
    const parts = ticket.split(".");
    if (parts.length !== 3) return null;
    if (!same(parts[2], this.sign(parts[0] + "." + parts[1]))) return null;
    let claims: TicketClaims;
    try {
      claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    } catch {
      return null;
    }
    const now = this.now() / 1000;
    const ends =
      admitted && claims.provider === "twitch"
        ? claims.iat + MATCH_S
        : claims.exp;
    return claims.aud === AUDIENCE && ends > now ? claims : null;
  }
  csrf(user: CrewUser): string {
    return this.sign("csrf:" + user.twitchId);
  }
  csrfMatches(user: CrewUser, value: string | null): boolean {
    return value !== null && same(value, this.csrf(user));
  }
}
