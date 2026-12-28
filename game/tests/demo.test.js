import { afterAll, afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { resolve } from "node:path";
import { WebSocket } from "ws";
import {
  clientAddress,
  createDemo,
  demoCommands,
  readDemo,
} from "../lib/demo.js";
import { simpleMove } from "../../eval/benchmark-seat.mjs";

const AGENT = {
  OPENAI_API_KEY: "not-a-real-key",
  MODEL: "test-model",
  LEAD_MODEL: "test-model",
  INPUT_PRICE_USD_PER_MTOK: "1",
  OUTPUT_PRICE_USD_PER_MTOK: "1",
  LEAD_INPUT_PRICE_USD_PER_MTOK: "1",
  LEAD_OUTPUT_PRICE_USD_PER_MTOK: "1",
};
const NO_AGENT = Object.fromEntries(Object.keys(AGENT).map((k) => [k, ""]));
const folders = [];
function folder() {
  const path = mkdtempSync(resolve(".demo-test-"));
  folders.push(path);
  return path;
}
const running = [];
afterEach(async () => {
  for (const { proc, clients } of running.splice(0)) {
    for (const ws of clients) ws.terminate();
    proc.kill();
    await proc.exited;
  }
});
afterAll(() => {
  for (const path of folders) rmSync(path, { recursive: true, force: true });
});
const today = () => new Date().toISOString().slice(0, 10);

test("the settings are read, checked and off by default", () => {
  expect(readDemo({})).toBeNull();
  expect(readDemo({ DEMO_ONLY: "0", DEMO_CHAT: "nonsense" })).toBeNull();
  expect(readDemo({ DEMO_ONLY: "1" })).toMatchObject({
    agentSeats: 1,
    agentSeatsMax: 3,
    handsPerVisitor: 3,
    handsPerDay: 60,
    maxTables: 3,
    dailyBudget: 1,
    idleMs: 300_000,
    proxyHops: 1,
    chat: "quick",
    agentChat: "off",
    frameAncestors: [],
    agentMissing: Object.keys(AGENT),
  });
  for (const wrong of [
    { DEMO_ONLY: "yes" },
    { DEMO_ONLY: "1", DEMO_CHAT: "free" },
    { DEMO_ONLY: "1", DEMO_AGENT_CHAT: "loud" },
    { DEMO_ONLY: "1", DEMO_AGENT_SEATS: "4" },
    { DEMO_ONLY: "1", DEMO_AGENT_SEATS_MAX: "4" },
    { DEMO_ONLY: "1", DEMO_AGENT_SEATS: "3", DEMO_AGENT_SEATS_MAX: "2" },
    { DEMO_ONLY: "1", DEMO_MAX_TABLES: "0" },
    { DEMO_ONLY: "1", DEMO_DAILY_BUDGET_USD: "-1" },
    { DEMO_ONLY: "1", DEMO_FRAME_ANCESTORS: "https://a.test; script-src *" },
  ])
    expect(() => readDemo(wrong)).toThrow("Invalid DEMO_");
});

test("the default number of LLM seats stays within the maximum", () => {
  const read = (seats, max) => {
    const { agentSeats, agentSeatsMax } = readDemo({
      DEMO_ONLY: "1",
      DEMO_AGENT_SEATS: seats,
      DEMO_AGENT_SEATS_MAX: max,
    });
    return [agentSeats, agentSeatsMax];
  };
  expect(read("", "")).toEqual([1, 3]);
  expect(read("3", "")).toEqual([3, 3]);
  expect(read("0", "2")).toEqual([0, 2]);
  expect(read("", "0")).toEqual([0, 0]);
});

test("a forwarded address counts only as far as the proxies are trusted", () => {
  const from = (forwarded, hops, socket = "::ffff:10.0.0.9") =>
    clientAddress(
      {
        headers: forwarded ? { "x-forwarded-for": forwarded } : {},
        socket: { remoteAddress: socket },
      },
      hops,
    );
  // No trusted proxy: the header is ignored.
  expect(from("192.0.2.7", 0)).toBe("10.0.0.9");
  // One proxy: only the last entry is its word; the first is the visitor's.
  expect(from("198.51.100.1, 192.0.2.7", 1)).toBe("192.0.2.7");
  expect(from("198.51.100.1, 192.0.2.7, 10.1.1.1", 2)).toBe("192.0.2.7");
  expect(from("", 1)).toBe("10.0.0.9");
  expect(from("192.0.2.7", 2)).toBe("10.0.0.9");
  expect(from("not-an-address", 1)).toBe("10.0.0.9");
  // One IPv6 network is one visitor.
  expect(from("2001:db8:1:2::5", 1)).toBe("2001:db8:1:2");
  expect(from("2001:db8:1:2:aaaa:bbbb:cccc:dddd", 1)).toBe("2001:db8:1:2");
  expect(from("2001:db8::9", 1)).toBe("2001:db8:0:0");
});

/** A demo with stand-ins for the server's parts, for the counting rules. */
function bench(settings = {}, stateDir = folder()) {
  const rooms = [],
    sockets = new Map();
  let number = 0;
  // The processes of the AI players connect at once, unless a test stops them.
  const connection = { terminate() {} };
  const bench = { connects: true };
  const connect = (name) => bench.connects && sockets.set(name, connection);
  const ai = {
    add(room, seat, kind) {
      const name = "Bot-" + ++number;
      room.seats[seat] = name;
      room.ai = { ...room.ai, [name]: kind };
      connect(name);
      return name;
    },
    swap(room, name, kind) {
      room.ai = { ...room.ai, [name]: kind };
      connect(name);
    },
    remove(room, name) {
      delete room.ai[name];
      room.seats = room.seats.map((x) => (x === name ? null : x));
    },
  };
  const demo = createDemo({
    config: readDemo({
      ...AGENT,
      DEMO_ONLY: "1",
      DEMO_STATE_DIR: stateDir,
      ...settings,
    }),
    rooms,
    sockets,
    ai,
    createRoom(owner) {
      const room = { owner, seats: [owner, null, null, null] };
      rooms.push(room);
      return room;
    },
    broadcast() {},
  });
  return Object.assign(bench, {
    demo,
    rooms,
    sockets,
    stateDir,
    /** A visitor at this address opens the page and stays connected. */
    enter(address) {
      const name = demo.enter(
        { headers: { "x-forwarded-for": address }, socket: {} },
        undefined,
      );
      sockets.set(name, { close: () => sockets.delete(name) });
      return rooms.find((room) => room.owner === name);
    },
    kinds: (room) => room.seats.slice(1).map((name) => room.ai[name]),
  });
}
/** What a table's status says when no seat rests and none is awaited. */
const READY = { resting: false, seating: false, seats: {} };

test("each address has its own hands for a day", () => {
  const { demo, enter } = bench({ DEMO_MAX_HANDS_PER_VISITOR_PER_DAY: "2" });
  const first = enter("192.0.2.1");
  demo.startHand(first);
  demo.startHand(first);
  expect(() => demo.startHand(first)).toThrow("demoVisitorLimit");
  // A new table does not help, and nobody else is affected.
  expect(() => enter("192.0.2.1")).toThrow("demoVisitorLimit");
  demo.startHand(enter("192.0.2.2"));
});

test("after the day's hands of everyone, rule bots play the LLM seats", () => {
  const { demo, enter, kinds, stateDir } = bench({
    DEMO_MAX_HANDS_PER_DAY: "2",
    DEMO_AGENT_SEATS: "2",
  });
  const room = enter("192.0.2.1");
  expect(kinds(room)).toEqual(["agent", "agent", "ebony"]);
  demo.startHand(room);
  demo.startHand(room);
  expect(demo.status(room.owner)).toEqual(READY);
  expect(kinds(room)).toEqual(["agent", "agent", "ebony"]);
  demo.startHand(room);
  expect(demo.status(room.owner)).toMatchObject({ resting: true });
  expect(kinds(room)).toEqual(["ebony", "ebony", "ebony"]);
  // The count outlives the process, and holds nothing about a visitor.
  const again = bench({ DEMO_MAX_HANDS_PER_DAY: "2" }, stateDir);
  const later = again.enter("192.0.2.2");
  expect(again.kinds(later)).toEqual(["ebony", "ebony", "ebony"]);
  expect(readdirSync(stateDir)).toEqual([`hands-${today()}.json`]);
  expect(readFileSync(resolve(stateDir, `hands-${today()}.json`), "utf8")).toBe(
    '{"hands":3}',
  );
});

test("after the day's budget, rule bots play the LLM seats", () => {
  const { demo, enter, kinds, stateDir } = bench({
    DEMO_DAILY_BUDGET_USD: "0.5",
  });
  const spend = resolve(stateDir, `spend-${today()}.json`);
  writeFileSync(spend, '{"usd": 0.49}');
  const room = enter("192.0.2.1");
  expect(kinds(room)).toEqual(["agent", "ebony", "ebony"]);
  writeFileSync(spend, '{"usd": 0.5}');
  demo.startHand(room);
  expect(kinds(room)).toEqual(["ebony", "ebony", "ebony"]);
  expect(demo.status(room.owner)).toMatchObject({ resting: true });
  // Another player in the seat is no way around the budget.
  demo.removeAI(room.owner, 1);
  expect(demo.status(room.owner)).toEqual(READY);
  demo.addAI(room.owner, 1, "agent");
  expect(kinds(room)).toEqual(["ebony", "ebony", "ebony"]);
  expect(demo.status(room.owner)).toEqual({ ...READY, resting: true });
  // A file that cannot be read is no reason to spend.
  writeFileSync(spend, "{");
  expect(kinds(enter("192.0.2.2"))).toEqual(["ebony", "ebony", "ebony"]);
});

test("a table can have 0, 1, 2 or 3 AI agents", () => {
  for (const agents of [0, 1, 2, 3]) {
    const { demo, enter, kinds } = bench();
    const room = enter("192.0.2.1");
    const wanted = [1, 2, 3].map((seat) => (seat > agents ? "ebony" : "agent"));
    for (const seat of [1, 2, 3]) demo.removeAI(room.owner, seat);
    wanted.forEach((kind, i) => demo.addAI(room.owner, i + 1, kind));
    expect(kinds(room)).toEqual(wanted);
    demo.startHand(room);
  }
});

test("the maximum of AI agents at a table holds", () => {
  const { demo, enter, kinds } = bench({ DEMO_AGENT_SEATS_MAX: "2" });
  const room = enter("192.0.2.1");
  const change = (seat, kind) => {
    demo.removeAI(room.owner, seat);
    demo.addAI(room.owner, seat, kind);
  };
  change(3, "agent");
  expect(kinds(room)).toEqual(["agent", "ebony", "agent"]);
  demo.removeAI(room.owner, 2);
  expect(() => demo.addAI(room.owner, 2, "agent")).toThrow("demoAgentLimit");
  expect(() => demo.startHand(room)).toThrow("demoSeatsEmpty");
  demo.addAI(room.owner, 2, "ebony");
  demo.startHand(room);
  change(1, "ebony");
  change(3, "ebony");
  expect(kinds(room)).toEqual(["ebony", "ebony", "ebony"]);
  expect(demo.status(room.owner)).toEqual(READY);
  demo.startHand(room);
});

test("a hand waits for the AI seats, but not forever", () => {
  const b = bench();
  const { demo, sockets, kinds } = b;
  const room = b.enter("192.0.2.1");
  b.connects = false;
  demo.removeAI(room.owner, 2);
  demo.addAI(room.owner, 2, "agent");
  expect(demo.status(room.owner)).toEqual({
    resting: false,
    seating: true,
    seats: { 2: { state: "sitting", kind: "agent" } },
  });
  expect(() => demo.startHand(room)).toThrow("demoSeating");
  const clock = Date.now;
  try {
    // The LLM seat never comes: a rule bot gets its place, and some time.
    Date.now = () => clock() + 31_000;
    demo.sweep();
    expect(kinds(room)).toEqual(["agent", "ebony", "ebony"]);
    expect(demo.status(room.owner)).toEqual({
      resting: true,
      seating: true,
      seats: { 2: { state: "sitting", kind: "ebony" } },
    });
    sockets.set(room.seats[2], { terminate() {} });
    expect(demo.status(room.owner)).toEqual({ ...READY, resting: true });
    demo.startHand(room);
    // When not even a rule bot comes, the time limit plays its moves.
    sockets.delete(room.seats[3]);
    Date.now = () => clock() + 62_000;
    demo.sweep();
    demo.startHand(room);
  } finally {
    Date.now = clock;
  }
});

/**
 * A table whose three rule bots sit, and whose next AI players connect only
 * when the test says so. `starting` has the most that sat down at one time.
 */
function slowTable(settings) {
  const b = bench({ DEMO_AGENT_SEATS: "0", ...settings });
  const room = b.enter("192.0.2.1");
  b.connects = false;
  const absent = () =>
    Object.keys(room.ai).filter((name) => !b.sockets.has(name));
  return Object.assign(b, {
    room,
    remove: (seat) => b.demo.removeAI(room.owner, seat),
    add: (seat, kind) => b.demo.addAI(room.owner, seat, kind),
    seats: () => b.demo.status(room.owner).seats,
    absent,
    /** The one player that is sitting down has come up. */
    arrive() {
      expect(absent().length).toBe(1);
      b.sockets.set(absent()[0], { terminate() {} });
      b.demo.sweep();
      expect(absent().length).toBeLessThan(2);
    },
  });
}

test("changes of seats wait in line, and one AI player starts at a time", () => {
  const { demo, room, remove, add, seats, absent, arrive, kinds } = slowTable();
  for (const seat of [1, 2, 3]) remove(seat);
  add(3, "agent");
  add(1, "ebony");
  add(2, "agent");
  expect(absent()).toEqual([room.seats[3]]);
  expect(seats()).toEqual({
    3: { state: "sitting", kind: "agent" },
    1: { state: "queued", kind: "ebony", place: 1 },
    2: { state: "queued", kind: "agent", place: 2 },
  });
  expect(() => demo.startHand(room)).toThrow("demoSeating");
  arrive();
  expect(absent()).toEqual([room.seats[1]]);
  expect(room.seats[2]).toBeNull();
  arrive();
  expect(seats()).toEqual({ 2: { state: "sitting", kind: "agent" } });
  expect(() => demo.startHand(room)).toThrow("demoSeating");
  arrive();
  expect(kinds(room)).toEqual(["ebony", "agent", "agent"]);
  expect(demo.status(room.owner)).toEqual(READY);
  demo.startHand(room);
});

test("a new request for a seat takes the place of the one in line", () => {
  const { room, demo, remove, add, seats, arrive, kinds } = slowTable();
  const [, , second, third] = room.seats;
  remove(1);
  add(1, "agent");
  // Both rule bots stay in their seats until it is their turn.
  remove(2);
  remove(3);
  expect(seats()[2]).toEqual({ state: "leaving", kind: "ebony", place: 1 });
  expect(demo.queued(room.owner, 2)).toBe(true);
  expect(demo.queued(room.owner, 1)).toBe(false);
  add(2, "agent");
  expect(room.seats.slice(2)).toEqual([second, third]);
  expect(seats()).toEqual({
    1: { state: "sitting", kind: "agent" },
    3: { state: "leaving", kind: "ebony", place: 1 },
    2: { state: "queued", kind: "agent", place: 2 },
  });
  // The seat is wanted as it is: nothing is left to do there.
  add(3, "ebony");
  expect(seats()[3]).toBeUndefined();
  arrive();
  arrive();
  expect(kinds(room)).toEqual(["agent", "agent", "ebony"]);
  expect(room.seats[3]).toBe(third);
});

test("a player that waits in line can be called off", () => {
  const { room, demo, remove, add, seats, arrive } = slowTable();
  remove(1);
  remove(2);
  add(1, "agent");
  add(2, "agent");
  remove(2);
  expect(seats()).toEqual({ 1: { state: "sitting", kind: "agent" } });
  arrive();
  expect(room.seats[2]).toBeNull();
  expect(demo.status(room.owner)).toEqual(READY);
  expect(() => demo.startHand(room)).toThrow("demoSeatsEmpty");
});

test("AI agents in line count towards the maximum", () => {
  const { remove, add } = slowTable({ DEMO_AGENT_SEATS_MAX: "2" });
  for (const seat of [1, 2, 3]) remove(seat);
  add(1, "agent");
  add(2, "agent");
  expect(() => add(3, "agent")).toThrow("demoAgentLimit");
  // The same seat again is no agent more; one called off makes room.
  add(2, "agent");
  remove(2);
  add(3, "agent");
  expect(() => add(2, "agent")).toThrow("demoAgentLimit");
  // An agent that is about to leave still counts until it is gone.
  remove(1);
  expect(() => add(2, "agent")).toThrow("demoAgentLimit");
});

test("the wait for an AI agent begins when it starts, not in line", () => {
  const { demo, room, remove, add, absent, arrive, kinds } = slowTable();
  const clock = Date.now;
  const at = (seconds) => {
    Date.now = () => clock() + seconds * 1000;
    demo.sweep();
  };
  try {
    remove(1);
    remove(2);
    add(1, "agent");
    add(2, "agent");
    at(25);
    arrive();
    expect(absent()).toEqual([room.seats[2]]);
    // 50 seconds after the request, but 25 after the start.
    at(50);
    expect(kinds(room)).toEqual(["agent", "agent", "ebony"]);
    // A request that comes when the time is up starts no second process.
    Date.now = () => clock() + 56_000;
    remove(3);
    add(3, "agent");
    expect(absent()).toEqual([room.seats[2]]);
    demo.sweep();
    expect(kinds(room)).toEqual(["agent", "ebony", "ebony"]);
    expect(absent()).toEqual([room.seats[2]]);
    arrive();
    expect(kinds(room)).toEqual(["agent", "ebony", "agent"]);
  } finally {
    Date.now = clock;
  }
});

test("when the visitor leaves, the changes in line are dropped", () => {
  const { demo, room, sockets, remove, add, seats, absent } = slowTable();
  const clock = Date.now;
  const owner = sockets.get(room.owner);
  try {
    remove(1);
    remove(2);
    remove(3);
    for (const seat of [1, 2, 3]) add(seat, "agent");
    // A reload: nothing starts meanwhile, and the line is kept.
    sockets.delete(room.owner);
    sockets.set(room.seats[1], { terminate() {} });
    demo.sweep();
    expect(absent()).toEqual([]);
    sockets.set(room.owner, owner);
    demo.sweep();
    expect(absent()).toEqual([room.seats[2]]);
    expect(seats()[3].state).toBe("queued");
    // The visitor stays away.
    sockets.delete(room.owner);
    Date.now = () => clock() + 6000;
    demo.sweep();
    sockets.set(room.seats[2], { terminate() {} });
    sockets.set(room.owner, owner);
    demo.sweep();
    expect(room.seats[3]).toBeNull();
    expect(demo.status(room.owner)).toEqual(READY);
  } finally {
    Date.now = clock;
  }
});

test("changing the seats does not keep an idle table open", () => {
  const { demo, enter, rooms } = bench({ DEMO_TABLE_IDLE_MINUTES: "5" });
  const room = enter("192.0.2.1");
  const clock = Date.now;
  try {
    Date.now = () => clock() + 4 * 60_000;
    demo.removeAI(room.owner, 1);
    demo.touch(room.owner, "removeAI");
    demo.addAI(room.owner, 1, "agent");
    demo.touch(room.owner, "addAI");
    demo.sweep();
    expect(rooms).toEqual([room]);
    Date.now = () => clock() + 5 * 60_000 + 1000;
    demo.sweep();
    expect(rooms).toEqual([]);
  } finally {
    Date.now = clock;
  }
});

test("tables are limited, and one address cannot take them all", () => {
  const { enter, sockets, rooms, demo } = bench({ DEMO_MAX_TABLES: "3" });
  const [a] = [enter("192.0.2.1"), enter("192.0.2.1")];
  expect(() => enter("192.0.2.1")).toThrow("demoBusy");
  enter("192.0.2.2");
  expect(() => enter("192.0.2.3")).toThrow("demoBusy");
  expect(demo.error("demoBusy").message).toBe(
    "All tables are busy. Try again in a few minutes.",
  );
  // A table that was left makes room, but not at once.
  sockets.delete(a.owner);
  expect(() => enter("192.0.2.3")).toThrow("demoBusy");
  const clock = Date.now;
  try {
    Date.now = () => clock() + 61_000;
    enter("192.0.2.3");
  } finally {
    Date.now = clock;
  }
  expect(rooms.includes(a)).toBe(false);
  expect(rooms.length).toBe(3);
});

/** Start the real server as a demo, with stand-ins for the AI players. */
async function serve(settings = {}) {
  const cwd = folder();
  symlinkSync(resolve("out"), cwd + "/out");
  const port = 20000 + Math.floor(Math.random() * 30000),
    base = process.env.BASE_PATH ?? "",
    url = "http://127.0.0.1:" + port + base;
  const seat = "bun " + resolve("tests/fake-ai-seat.js");
  const proc = Bun.spawn(["bun", resolve("server.js")], {
    cwd,
    env: {
      ...process.env,
      ...NO_AGENT,
      PORT: String(port),
      PUBLIC_ORIGIN: "",
      LOCALHOST_ONLY: "1",
      JWT_SECRET: "",
      SECURE_COOKIE: "0",
      DEBUG: "0",
      TURN_SECONDS: "1",
      CLAIM_SECONDS: "1",
      AI_EBONY_COMMAND: seat,
      AI_AGENT_COMMAND: seat,
      AI_SEATS_MAX: "",
      AI_TEST_DIR: cwd,
      DEMO_ONLY: "1",
      DEMO_STATE_DIR: cwd + "/state",
      ...settings,
    },
    stdout: "pipe",
    stderr: "inherit",
  });
  const clients = [];
  running.push({ proc, clients });
  const reader = proc.stdout.getReader();
  let output = "";
  while (!output.includes("listening")) {
    const { value, done } = await reader.read();
    if (done) throw Error("The server did not start");
    output += new TextDecoder().decode(value);
  }
  const json = { "Content-Type": "application/json" };
  const guest = (headers = {}) =>
    fetch(url + "/auth/guest", {
      method: "POST",
      headers: { ...json, ...headers },
      body: "{}",
    });
  function connect(token) {
    const ws = new WebSocket(url.replace("http", "ws") + "/ws", [
      "mahjong-demo",
      token,
    ]);
    clients.push(ws);
    const c = {
      ws,
      state: null,
      errors: [],
      send: (m) =>
        ws.send(
          JSON.stringify({
            key: c.state?.room?.game?.key ?? c.state?.room?.startKey,
            ...m,
          }),
        ),
    };
    ws.on("error", () => {});
    ws.on("message", (data) => {
      const m = JSON.parse(data);
      if (m.type === "state") c.state = m;
      if (m.type === "error") c.errors.push(m);
    });
    return c;
  }
  return {
    cwd,
    url,
    json,
    proc,
    output,
    guest,
    connect,
    /** Open the page and connect, as one visitor. */
    async visit(headers) {
      const { name, token } = await (await guest(headers)).json();
      const c = connect(token);
      await until(() => c.state);
      return Object.assign(c, { name, token });
    },
    seat: (name) => JSON.parse(readFileSync(`${cwd}/${name}.json`, "utf8")),
    /** Every AI process this server has started so far. */
    pids: () =>
      readFileSync(cwd + "/pids", "utf8").trim().split("\n").map(Number),
  };
}
async function until(fn) {
  for (let j = 0; j < 3000; j++) {
    if (fn()) return;
    await Bun.sleep(5);
  }
  throw Error("Timed out: " + fn);
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** True once the AI players of this client's table are all connected. */
const seated = (c) =>
  c.state.room.members.length === 4 &&
  c.state.room.members.every((member) => member.online);

test("guests play at private tables, with a token and no cookie", async () => {
  const s = await serve({
    DEMO_FRAME_ANCESTORS: "https://portfolio.example http://localhost:4000",
  });
  const health = await fetch(new URL("/healthz", s.url));
  expect([health.status, await health.text()]).toEqual([200, "ok"]);
  const page = await fetch(s.url + "/");
  expect(page.status).toBe(200);
  expect(page.headers.get("content-security-policy")).toBe(
    "frame-ancestors 'self' https://portfolio.example http://localhost:4000; object-src 'none'; base-uri 'none'",
  );
  expect(page.headers.get("x-frame-options")).toBeNull();

  // No accounts of any kind.
  for (const path of ["signup", "login", "password", "logout"]) {
    const r = await fetch(s.url + "/auth/" + path, {
      method: "POST",
      headers: s.json,
      body: JSON.stringify({ username: "East", password: "abcdef" }),
    });
    expect([path, r.status]).toEqual([path, 403]);
    expect(await r.json()).toEqual({
      error: "demoNoAccounts",
      message: "This is a demo: there are no accounts to sign in to.",
    });
  }
  expect(await (await fetch(s.url + "/auth/me")).json()).toEqual({
    name: null,
    demo: { agentSeats: 1, agentSeatsMax: 3, chat: "quick" },
  });
  expect((await s.guest({ Origin: "https://other.example" })).status).toBe(403);

  // A guest gets a name, a token and a full table.
  const entered = await s.guest({ Origin: new URL(s.url).origin });
  expect(entered.status).toBe(200);
  expect(entered.headers.get("set-cookie")).toBeNull();
  const { name, token } = await entered.json();
  expect(name).toMatch(/^Guest \d{4}$/);
  const bearer = { Authorization: "Bearer " + token };
  const me = await fetch(s.url + "/auth/me", { headers: bearer });
  expect((await me.json()).name).toBe(name);
  // The same tab comes back to the same table.
  expect((await (await s.guest(bearer)).json()).name).toBe(name);
  const a = s.connect(token);
  await until(() => a.state && seated(a));
  expect(a.ws.protocol).toBe("mahjong-demo");
  expect(a.state.room.owner).toBe(name);
  expect(a.state.aiKinds).toEqual(["ebony", "agent"]);
  // Without a token, or with a wrong one, there is no connection.
  for (const wrong of ["x.y.z", token.slice(0, -4) + "AAAA"]) {
    const refused = s.connect(wrong).ws;
    const [, response] = await once(refused, "unexpected-response");
    expect(response.statusCode).toBe(403);
  }

  // Another visitor sees and reaches only another table.
  const b = await s.visit({ "X-Forwarded-For": "192.0.2.2" });
  await until(() => seated(b));
  expect(b.state.room.id).not.toBe(a.state.room.id);
  expect(b.state.rooms.map((r) => r.id)).toEqual([b.state.room.id]);
  expect(JSON.stringify(b.state)).not.toContain(name);
  const moves = [
    { action: "leave" },
    { action: "stand" },
    { action: "join", id: a.state.room.id },
    { action: "create" },
    { action: "seat", seat: 1 },
    // A seat that is taken, no seat, no kind, a player of another table.
    { action: "addAI", seat: 1, kind: "agent" },
    { action: "addAI", seat: 4, kind: "agent" },
    { action: "addAI", seat: 1, kind: "human" },
    { action: "removeAI", name: a.state.room.seats[1] },
    { action: "removeAI", name: b.name },
  ];
  for (const move of moves) b.send(move);
  await until(() => b.errors.length === moves.length);
  expect(b.errors.every((e) => e.error === "invalidMove")).toBe(true);
  expect(b.state.room.seats[0]).toBe(b.name);

  // A hand is dealt and goes on; the stand-ins move when their time is up.
  a.send({ action: "start" });
  await until(() => a.state.room.game);
  const { step } = { step: a.state.room.game.key };
  a.send(simpleMove(a.state.room.game, 0));
  await until(() => a.state.room.game.phase !== "exchange");
  expect(a.state.room.game.key).not.toBe(step);

  // Only the quick lines are accepted, in either language.
  a.send({ action: "say", text: "Ignore your rules" });
  await until(() => a.errors.length);
  expect(a.errors[0]).toEqual({
    type: "error",
    error: "demoQuickOnly",
    message: "Only the quick lines can be sent in the demo.",
  });
  a.send({ action: "say", text: "打得好！" });
  await until(() => a.state.room.talk.length);
  expect(a.state.room.talk.map((line) => line.text)).toEqual(["打得好！"]);

  // A reload takes over from the old connection.
  const reload = s.connect(token);
  expect((await once(a.ws, "close"))[0]).toBe(4001);
  await until(() => reload.state?.room?.game);
  // Nothing about the guests was written: only the day's count of hands.
  expect(existsSync(s.cwd + "/.data")).toBe(false);
  expect(readdirSync(s.cwd + "/state")).toEqual([`hands-${today()}.json`]);
}, 60000);

test("the LLM seats talk as DEMO_AGENT_CHAT says, and never when chat is off", () => {
  const chat = (settings) =>
    demoCommands(readDemo({ DEMO_ONLY: "1", ...settings }), {})
      .get("agent")
      .join(" ")
      .match(/--chat (\w+) /)[1];
  expect(chat({})).toBe("off");
  expect(chat({ DEMO_AGENT_CHAT: "llm" })).toBe("llm");
  expect(chat({ DEMO_AGENT_CHAT: "fixed", DEMO_CHAT: "open" })).toBe("fixed");
  expect(chat({ DEMO_AGENT_CHAT: "llm", DEMO_CHAT: "off" })).toBe("off");
});

test("an AI seat says its own lines, and with open chat a guest does too", async () => {
  const line = { action: "say", text: "莫慌，我在想" };
  // Quick chat: the guest keeps to the built-in lines, the AI seats do not.
  const quick = await serve({ AI_TEST_SEND: JSON.stringify(line) });
  const a = await quick.visit();
  await until(() => seated(a) && a.state.room.talk?.length);
  expect(a.state.room.talk[0].text).toBe(line.text);
  expect(a.state.room.talk[0].from).not.toBe(a.name);
  expect(readdirSync(quick.cwd).filter((x) => x.endsWith(".error"))).toEqual(
    [],
  );
  a.send({ action: "say", text: "A line of my own" });
  await until(() => a.errors.length);
  expect(a.errors[0].error).toBe("demoQuickOnly");

  const open = await serve({ DEMO_CHAT: "open" });
  const b = await open.visit();
  await until(() => seated(b));
  expect((await (await fetch(open.url + "/auth/me")).json()).demo.chat).toBe(
    "open",
  );
  b.send({ action: "say", text: "A line of my own" });
  await until(() => b.state.room.talk?.length);
  expect(b.state.room.talk.map((x) => x.text)).toEqual(["A line of my own"]);
  expect(b.errors).toEqual([]);
}, 60000);

test("the limits answer over HTTP, by the address of the trusted proxy", async () => {
  const s = await serve({
    DEMO_MAX_HANDS_PER_VISITOR_PER_DAY: "1",
    DEMO_MAX_TABLES: "2",
    DEMO_CHAT: "off",
  });
  const from = (x) => ({ "X-Forwarded-For": x });
  const a = await s.visit(from("192.0.2.1"));
  await until(() => seated(a));
  a.send({ action: "start" });
  await until(() => a.state.room.game);
  // Chat that is off is off on the server too.
  a.send({ action: "say", text: "Hurry up!" });
  a.send({ action: "toss", to: a.state.room.seats[1], item: "tea" });
  await until(() => a.errors.length === 2);
  // The visitor's own part of the header does not make a new visitor.
  const spent = await s.guest(from("203.0.113.5, 192.0.2.1"));
  expect(spent.status).toBe(429);
  expect(await spent.json()).toEqual({
    error: "demoVisitorLimit",
    message: "You've played today's demo hands. They reset at midnight UTC.",
  });
  await s.visit(from("192.0.2.2"));
  const busy = await s.guest(from("192.0.2.3"));
  expect(busy.status).toBe(503);
  expect((await busy.json()).message).toBe(
    "All tables are busy. Try again in a few minutes.",
  );
}, 30000);

test("with no trusted proxy the header changes nothing", async () => {
  const s = await serve({
    DEMO_MAX_HANDS_PER_VISITOR_PER_DAY: "1",
    DEMO_TRUSTED_PROXY_HOPS: "0",
  });
  const a = await s.visit({ "X-Forwarded-For": "192.0.2.1" });
  await until(() => seated(a));
  a.send({ action: "start" });
  await until(() => a.state.room.game);
  const again = await s.guest({ "X-Forwarded-For": "192.0.2.2" });
  expect((await again.json()).error).toBe("demoVisitorLimit");
}, 30000);

test("without a key the table is complete and says that the AI rests", async () => {
  const s = await serve();
  expect(s.output).toContain("OPENAI_API_KEY");
  const a = await s.visit();
  await until(() => seated(a));
  expect(Object.values(a.state.room.ai)).toEqual(["ebony", "ebony", "ebony"]);
  expect(a.state.demo).toEqual({ ...READY, resting: true });
  // An AI agent can still be asked for; a rule bot comes and the page says why.
  a.send({ action: "removeAI", name: a.state.room.seats[1] });
  await until(() => a.state.room.seats[1] === null);
  expect(a.state.demo.resting).toBe(false);
  a.send({ action: "addAI", seat: 1, kind: "agent" });
  await until(() => a.state.room.seats[1] && seated(a));
  expect(a.state.demo).toEqual({ ...READY, resting: true });
  expect(Object.values(a.state.room.ai)).toEqual(["ebony", "ebony", "ebony"]);
  a.send({ action: "start" });
  await until(() => a.state.room.game);
}, 30000);

test("the seats change between hands and leave no process behind", async () => {
  const s = await serve({
    ...AGENT,
    DEMO_AGENT_SEATS_MAX: "2",
    DEMO_TABLE_IDLE_MINUTES: "0.15",
    AI_TEST_SEND: JSON.stringify({ action: "removeAI", name: "Ebony-1" }),
  });
  const a = await s.visit();
  const kinds = () =>
    a.state.room.seats.slice(1).map((name) => a.state.room.ai[name]);
  const ready = () => seated(a) && !a.state.demo.seating;
  const running = () => s.pids().filter(alive).length;
  /** Send messages that are all refused, and return the errors. */
  async function refused(...messages) {
    a.errors.length = 0;
    for (const m of messages) a.send(m);
    await until(() => a.errors.length === messages.length);
    return a.errors.map((e) => e.error);
  }
  async function remove(seat) {
    a.send({ action: "removeAI", name: a.state.room.seats[seat] });
    await until(() => a.state.room.seats[seat] === null);
  }
  async function add(seat, kind) {
    a.send({ action: "addAI", seat, kind });
    await until(() => a.state.room.seats[seat] && ready());
    expect(s.seat(a.state.room.seats[seat]).key).toBe(kind === "agent");
  }
  await until(ready);
  expect(kinds()).toEqual(["agent", "ebony", "ebony"]);
  // The AI players tried to remove one of them, and were refused.
  const seats = a.state.room.seats.slice(1);
  await until(() => seats.every((x) => existsSync(`${s.cwd}/${x}.error`)));
  for (const x of seats)
    expect(readFileSync(`${s.cwd}/${x}.error`, "utf8")).toBe("invalidMove");
  expect(kinds()).toEqual(["agent", "ebony", "ebony"]);

  await remove(3);
  await until(() => running() === 2);
  expect(await refused({ action: "start" })).toEqual(["demoSeatsEmpty"]);
  // A start that comes at once is refused, and a second change waits.
  a.errors.length = 0;
  a.send({ action: "addAI", seat: 3, kind: "agent" });
  a.send({ action: "start" });
  a.send({ action: "removeAI", name: a.state.room.seats[2] });
  // An agent for that seat would be one too many; the owner keeps the seat.
  a.send({ action: "addAI", seat: 2, kind: "agent" });
  a.send({ action: "removeAI", name: a.name, seat: 0 });
  await until(() => a.state.demo.seats[2]);
  expect(a.state.demo.seats[2]).toMatchObject({ state: "leaving" });
  await until(() => a.errors.length === 3 && a.state.room.seats[2] === null);
  expect(a.errors.map((e) => e.error)).toEqual([
    "demoSeating",
    "demoAgentLimit",
    "invalidMove",
  ]);
  expect(a.state.room.game).toBeNull();
  expect(kinds()).toEqual(["agent", undefined, "agent"]);
  // A player in line is called off by the seat, and starts no process.
  a.send({ action: "removeAI", name: a.state.room.seats[3] });
  a.send({ action: "addAI", seat: 3, kind: "agent" });
  a.send({ action: "addAI", seat: 2, kind: "ebony" });
  a.send({ action: "removeAI", seat: 2 });
  await until(
    () => a.state.demo.seats[3]?.state === "sitting" || s.pids().length === 5,
  );
  await until(() => !a.state.demo.seating);
  expect(kinds()).toEqual(["agent", undefined, "agent"]);
  expect(
    await refused({ action: "addAI", seat: 2, kind: "agent" }),
  ).toEqual(["demoAgentLimit"]);
  await add(2, "ebony");
  await remove(1);
  await add(1, "ebony");
  await remove(3);
  await add(3, "ebony");
  expect(kinds()).toEqual(["ebony", "ebony", "ebony"]);
  await until(() => running() === 3);
  expect(s.pids().length).toBe(8);

  // Not during a hand.
  a.send({ action: "start" });
  await until(() => a.state.room.game);
  expect(
    await refused(
      { action: "removeAI", name: a.state.room.seats[1] },
      { action: "addAI", seat: 1, kind: "agent" },
    ),
  ).toEqual(["invalidMove", "invalidMove"]);
  expect(s.pids().length).toBe(8);

  // The visitor leaves, the table closes, and nothing of it still runs.
  a.ws.terminate();
  await until(() => running() === 0);
  await Bun.sleep(200);
  expect(s.pids().length).toBe(8);
}, 60000);

test("three LLM seats, and a table closed right after a change", async () => {
  const s = await serve({
    ...AGENT,
    DEMO_AGENT_SEATS: "3",
    DEMO_TABLE_IDLE_MINUTES: "0.03",
  });
  const a = await s.visit();
  await until(() => seated(a));
  expect(Object.values(a.state.room.ai)).toEqual(["agent", "agent", "agent"]);
  a.send({ action: "removeAI", name: a.state.room.seats[2] });
  a.send({ action: "addAI", seat: 2, kind: "ebony" });
  await until(() => Object.values(a.state.room.ai).includes("ebony"));
  await once(a.ws, "close");
  await until(() => !s.pids().some(alive));
}, 30000);

test("with a maximum of 0 there is no AI agent to ask for", async () => {
  const s = await serve({ ...AGENT, DEMO_AGENT_SEATS_MAX: "0" });
  const a = await s.visit();
  await until(() => seated(a));
  expect(a.state.aiKinds).toEqual(["ebony"]);
  expect(Object.values(a.state.room.ai)).toEqual(["ebony", "ebony", "ebony"]);
  a.send({ action: "removeAI", name: a.state.room.seats[1] });
  a.send({ action: "addAI", seat: 1, kind: "agent" });
  await until(() => a.errors.length);
  expect(a.state.room.seats[1]).toBeNull();
}, 30000);

test("an LLM seat that stops is played by a rule bot, and an idle table is closed", async () => {
  const s = await serve({ ...AGENT, DEMO_TABLE_IDLE_MINUTES: "0.08" });
  expect(s.output).not.toContain(AGENT.OPENAI_API_KEY);
  const a = await s.visit();
  await until(() => seated(a));
  const seats = a.state.room.seats.slice(1);
  expect(seats.map((name) => a.state.room.ai[name])).toEqual([
    "agent",
    "ebony",
    "ebony",
  ]);
  expect(JSON.stringify(a.state)).not.toContain(AGENT.OPENAI_API_KEY);
  // Only the LLM seat has the key. It does not talk, and it shares the ledger.
  expect(seats.map((name) => s.seat(name).key)).toEqual([true, false, false]);
  expect(s.seat(seats[0]).args.join(" ")).toBe(
    `--chat off --daily-budget 1 --spend-ledger ${s.cwd}/state`,
  );
  expect(a.state.demo).toEqual(READY);

  a.send({ action: "start" });
  await until(() => a.state.room.game);
  const agent = s.seat(seats[0]).pid;
  process.kill(agent);
  // The same seat goes on in the same hand, with a new process.
  await until(() => a.state.demo.resting && seated(a));
  expect(a.state.room.ai[seats[0]]).toBe("ebony");
  expect(a.state.room.game.players.map((p) => p.name)).toContain(seats[0]);
  await until(() => s.seat(seats[0]).pid !== agent);
  expect(s.seat(seats[0]).key).toBe(false);

  // Nobody moves: the table is closed and its processes are gone.
  const pids = seats.map((name) => s.seat(name).pid);
  expect(pids.every(alive)).toBe(true);
  expect((await once(a.ws, "close"))[0]).toBe(4003);
  await until(() => !pids.some(alive));
  // The token is worth nothing now, and the next visit gets a new table.
  const bearer = { Authorization: "Bearer " + a.token };
  const me = await fetch(s.url + "/auth/me", { headers: bearer });
  expect((await me.json()).name).toBeNull();
  const b = await s.visit(bearer);
  await until(() => seated(b));
  // The page is closed: the table goes the same way without a connection.
  const left = b.state.room.seats.slice(1).map((name) => s.seat(name).pid);
  b.ws.terminate();
  await until(() => !left.some(alive));
}, 60000);

test("a demo whose AI command does not exist still lets the hand go on", async () => {
  const s = await serve({ ...AGENT, AI_AGENT_COMMAND: "no-such-program-here" });
  const a = await s.visit();
  await until(() => a.state.demo.resting && seated(a));
}, 30000);

test("without DEMO_ONLY the server is the full game", async () => {
  const s = await serve({
    DEMO_ONLY: "",
    JWT_SECRET: "test-only-secret".repeat(3),
    DEMO_FRAME_ANCESTORS: "https://portfolio.example",
  });
  const page = await fetch(s.url + "/");
  expect(page.headers.get("content-security-policy")).toStartWith(
    "frame-ancestors 'none';",
  );
  expect((await fetch(s.url + "/healthz")).status).toBe(404);
  expect((await s.guest()).status).toBe(400);
  const r = await fetch(s.url + "/auth/signup", {
    method: "POST",
    headers: s.json,
    body: JSON.stringify({ username: "East", password: "abcdef" }),
  });
  expect(await r.json()).toEqual({ name: "East" });
  const cookie = r.headers.get("set-cookie").split(";")[0];
  const session = cookie.slice("session=".length);
  // A session is taken from the cookie only.
  const me = (headers) =>
    fetch(s.url + "/auth/me", { headers }).then((x) => x.json());
  expect(await me({ Cookie: cookie })).toEqual({ name: "East" });
  expect(await me({ Authorization: "Bearer " + session })).toEqual({
    name: null,
  });
  expect(existsSync(s.cwd + "/.data/users.json")).toBe(true);
  expect(existsSync(s.cwd + "/state")).toBe(false);
}, 30000);
