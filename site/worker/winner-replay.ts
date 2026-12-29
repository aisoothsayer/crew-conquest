// The stock server settles a disputed winner by replaying the match in a
// second process. There is none here, so the players' vote stands, which is
// what the stock server does when a replay fails.
export const winnerReplayMetrics = {
  pending: 0,
  runs: 0,
  seconds: 0,
  outcomes: { agreed: 0, overturned: 0, failed: 0 },
};
export const replayWinnerInChild = async () => null;
