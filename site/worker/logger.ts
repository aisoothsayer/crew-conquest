// The game's logger, without the Node-only parts. Player ids stay out of the
// normal log: only warnings and errors are kept.
interface GameLog {
  child: () => GameLog;
  debug: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (message: unknown) => void;
  error: (message: unknown) => void;
}
export const logger: GameLog = {
  child: () => logger,
  debug: () => {},
  info: () => {},
  warn: (message) => console.warn("CREW_CONQUEST", String(message)),
  error: (message) => console.error("CREW_CONQUEST", String(message)),
};
