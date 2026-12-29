// Where the game sits on Danny's website: "/conquest" there, "" when it has a
// host of its own. Every same-origin path the game builds starts with this.
export const CREW_BASE: string = process.env.CREW_BASE ?? "";

// The stream view opens a match with ?obs and signs in as a watch-only observer
// of it. Read once, when the page opens: joining the match rewrites the address
// and drops ?obs, so anything that looked later took it for an ordinary viewer
// and the view could stay on "Loading the full match".
export const OBSERVED_GAME_ID: string | null =
  typeof window !== "undefined" &&
  new URLSearchParams(window.location?.search ?? "").has("obs")
    ? (window.location.pathname.split("/").pop() ?? "")
    : null;
