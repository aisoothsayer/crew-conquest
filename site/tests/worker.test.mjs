// node --test site/tests/worker.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { parseUser, subjectFor, Tickets } from "../worker/identity.ts";

const HOST = "1000";
const user = (id, more = {}) => ({
  user: { id, login: "mia_makes", name: "Mia", avatar: "", ...more },
});

test("only the host's own Twitch id may run rooms", () => {
  assert.equal(parseUser(user(HOST), HOST).canHost, true);
  assert.equal(parseUser(user("1001"), HOST).canHost, false);
  assert.equal(parseUser(user("1001"), "").canHost, false);
  assert.equal(parseUser(user("1001", { canHost: true }), HOST).canHost, false);
});

test("a missing or odd sign-in answer is nobody", () => {
  for (const bad of [null, {}, { user: null }, user("0"), user("x"), user(5)])
    assert.equal(parseUser(bad, HOST), null);
  assert.equal(parseUser(user("7", { login: "no spaces" }), HOST), null);
  assert.equal(
    parseUser(user("7", { avatar: "https://elsewhere.example/a.png" }), HOST)
      .avatar,
    "",
  );
});

test("a ticket works, then runs out, and cannot be changed", () => {
  let now = Date.now();
  const tickets = new Tickets("one", () => now);
  const ticket = tickets.issue(parseUser(user("7"), HOST));
  assert.equal(tickets.verify(ticket).role, "crew-viewer");
  assert.equal(new Tickets("two", () => now).verify(ticket), null);
  const [head, body, sign] = ticket.split(".");
  const forged = JSON.parse(Buffer.from(body, "base64url"));
  forged.role = "crew-host";
  const changed = Buffer.from(JSON.stringify(forged)).toString("base64url");
  assert.equal(tickets.verify(`${head}.${changed}.${sign}`), null);
  now += 16 * 60 * 1000;
  assert.equal(tickets.verify(ticket), null);
  assert.ok(tickets.verify(ticket, true), "a running match carries on");
  now += 4 * 60 * 60 * 1000;
  assert.equal(tickets.verify(ticket, true), null);
});

test("the stream view gets a watch-only ticket for one match", () => {
  const tickets = new Tickets("one");
  const seen = tickets.verify(tickets.issueObserver("AbCd1234", "v"));
  assert.equal(seen.role, "crew-observer");
  assert.equal(seen.observerGameID, "AbCd1234");
  assert.equal(seen.user, undefined);
});

test("the admin key belongs to one person", () => {
  const tickets = new Tickets("one");
  const dan = parseUser(user(HOST), HOST);
  const mia = parseUser(user("7"), HOST);
  assert.equal(tickets.csrfMatches(dan, tickets.csrf(dan)), true);
  assert.equal(tickets.csrfMatches(dan, tickets.csrf(mia)), false);
  assert.equal(tickets.csrfMatches(dan, null), false);
  assert.notEqual(subjectFor(HOST), subjectFor("7"));
});
