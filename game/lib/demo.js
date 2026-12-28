// The hosted demo (`DEMO_ONLY=1`): visitors play without accounts, each at a
// private table with three AI seats, within limits that keep the API bill and
// the host's memory small.
//
// Everything about a visitor lives in this process's memory. Two numbers per
// day are written to `DEMO_STATE_DIR`, so that a restart does not forget them:
// how many hands were dealt, and what the LLM seats spent. The LLM seats add
// to the second file themselves (`harness/mahjong_harness/spend_ledger.py`).
import { randomInt, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  existsSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { DEMO_MESSAGES } from "./demo-messages.js";
import { readAICommands } from "./ai-seats.js";
import { QUICK_LINES } from "./quick-lines.js";

/** The WebSocket subprotocol of a guest; the session token follows it. */
export const DEMO_PROTOCOL = "mahjong-demo";
/** The close code of a guest whose table was closed. */
const CLOSED_CODE = 4003;
/** New tables one address may ask for in a minute. */
const TABLES_PER_MINUTE = 20;
/** When tables are short, one whose visitor left this long ago is closed. */
const LEFT_MS = 60_000;
/** The same, when the visitor who needs a table has the same address. */
const OWN_LEFT_MS = 5_000;
/** The first hand after a change waits this long for the AI seats at most. */
const SEATING_MS = 30_000;

/** What the LLM seat needs that has no safe default. */
const AGENT_REQUIRED = [
  "OPENAI_API_KEY",
  "MODEL",
  "LEAD_MODEL",
  // The spending limits are computed from the prices, so they are not guessed.
  "INPUT_PRICE_USD_PER_MTOK",
  "OUTPUT_PRICE_USD_PER_MTOK",
  "LEAD_INPUT_PRICE_USD_PER_MTOK",
  "LEAD_OUTPUT_PRICE_USD_PER_MTOK",
];
/** Its other settings, as in `harness/.env.example`; the environment wins. */
const AGENT_DEFAULTS = {
  REASONING_EFFORT: "low",
  LEAD_REASONING_EFFORT: "low",
  LEAD_CALL_TIMEOUT_MS: "5000",
  CALL_TIMEOUT_MS: "8000",
  DECISION_BUDGET_MS: "14000",
  // Four times what a hand usually costs. Used up, a rule bot takes the seat.
  GAME_BUDGET_USD: "0.10",
  BATCH_BUDGET_USD: "20",
  BACKUP_POLICY: "1",
  ENVIRONMENT: "1",
  OBSERVER: "1",
  LEAD_TOOL: "1",
};
const PACE = "--min-turn-seconds 2 --min-claim-seconds 1";
const COMMANDS = {
  AI_EBONY_COMMAND: "python ai/ebony_seat.py " + PACE,
  AI_AGENT_COMMAND: "python ../harness/tools/room_agent.py " + PACE,
};

/** Read the settings of the demo; null when `DEMO_ONLY` is not 1. */
export function readDemo(env) {
  if (!["", "0", "1"].includes(env.DEMO_ONLY ?? ""))
    throw Error("Invalid DEMO_ONLY");
  if (env.DEMO_ONLY !== "1") return null;
  function read(key, fallback, pattern, accept = () => true) {
    const value = env[key] || fallback;
    if (!pattern.test(value) || !accept(Number(value)))
      throw Error("Invalid " + key);
    return Number(value);
  }
  const whole = (key, fallback) =>
    read(key, fallback, /^\d{1,6}$/, (value) => value > 0);
  const decimal = (key, fallback) =>
    read(key, fallback, /^\d{1,6}(\.\d+)?$/, (value) => value > 0);
  const chat = env.DEMO_CHAT || "quick";
  if (!["quick", "open", "off"].includes(chat))
    throw Error("Invalid DEMO_CHAT");
  const agentChat = env.DEMO_AGENT_CHAT || "off";
  if (!["off", "fixed", "llm"].includes(agentChat))
    throw Error("Invalid DEMO_AGENT_CHAT");
  const frameAncestors = (env.DEMO_FRAME_ANCESTORS ?? "")
    .split(/\s+/)
    .filter(Boolean);
  // The origins become part of a header, so nothing else may get in.
  if (frameAncestors.some((x) => !/^https?:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(x)))
    throw Error("Invalid DEMO_FRAME_ANCESTORS");
  const agentSeatsMax = read("DEMO_AGENT_SEATS_MAX", "3", /^[0-3]$/);
  const agentSeats = read(
    "DEMO_AGENT_SEATS",
    String(Math.min(1, agentSeatsMax)),
    /^[0-3]$/,
  );
  if (agentSeats > agentSeatsMax) throw Error("Invalid DEMO_AGENT_SEATS_MAX");
  return {
    // The LLM seats of a new table, and the most a visitor may choose.
    agentSeats,
    agentSeatsMax,
    handsPerVisitor: whole("DEMO_MAX_HANDS_PER_VISITOR_PER_DAY", "3"),
    handsPerDay: whole("DEMO_MAX_HANDS_PER_DAY", "60"),
    maxTables: whole("DEMO_MAX_TABLES", "3"),
    dailyBudget: decimal("DEMO_DAILY_BUDGET_USD", "1"),
    idleMs: decimal("DEMO_TABLE_IDLE_MINUTES", "5") * 60_000,
    proxyHops: read("DEMO_TRUSTED_PROXY_HOPS", "1", /^\d$/),
    chat,
    // What the LLM seats say: nothing, fixed sentences, or lines of the model.
    agentChat,
    frameAncestors,
    stateDir: resolve(env.DEMO_STATE_DIR || resolve(tmpdir(), "mahjong-demo")),
    // Without all of these the LLM seat stays a rule bot.
    agentMissing: AGENT_REQUIRED.filter((key) => !env[key]),
  };
}

/** The commands of the AI seats, as `readAICommands` returns them. */
export function demoCommands(config, env) {
  const commands = readAICommands({
    AI_EBONY_COMMAND: env.AI_EBONY_COMMAND || COMMANDS.AI_EBONY_COMMAND,
    AI_AGENT_COMMAND: env.AI_AGENT_COMMAND || COMMANDS.AI_AGENT_COMMAND,
  });
  // What the LLM seats say (nothing when chat is off), and the one limit for
  // a day that all of them share. Lines of the model count towards it.
  const talk = config.chat === "off" ? "off" : config.agentChat;
  commands
    .get("agent")
    .push("--chat", talk, "--daily-budget", String(config.dailyBudget));
  commands.get("agent").push("--spend-ledger", config.stateDir);
  if (!config.agentSeatsMax) commands.delete("agent");
  return commands;
}

/** What the process of one AI seat finds in its environment. */
export function demoSeatEnvironment(kind, env) {
  if (kind !== "agent") {
    // Only the LLM seat gets the key.
    const { OPENAI_API_KEY: _key, ...rest } = env;
    return rest;
  }
  const set = Object.entries(env).filter(([, value]) => value !== "");
  return { ...AGENT_DEFAULTS, ...Object.fromEntries(set) };
}

/**
 * The address the limits count by. Each trusted proxy appends the address it
 * saw to `X-Forwarded-For`, so with `hops` proxies the visitor is the entry
 * that many places from the end; everything before it can be made up. With 0
 * hops, or when the entry is no address, it is the other end of the socket.
 */
export function clientAddress(req, hops) {
  const chain = String(req.headers["x-forwarded-for"] ?? "").split(",");
  const claimed = hops > 0 ? (chain.at(-hops) ?? "").trim() : "";
  const address = (isIP(claimed) ? claimed : (req.socket.remoteAddress ?? ""))
    .toLowerCase()
    .replace(/^::ffff:(?=\d+\.)/, "");
  if (isIP(address) !== 6) return address;
  // One IPv6 customer usually has a whole /64 network: count it as one.
  const [head, tail] = address.split("%")[0].split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros =
    tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  return [...left, ...Array(zeros).fill("0"), ...right]
    .slice(0, 4)
    .map((part) => parseInt(part, 16).toString(16))
    .join(":");
}

/**
 * The guests and their tables.
 *
 * - `config`: from `readDemo`.
 * - `rooms`, `sockets`, `ai`: the server's own rooms, connections by player
 *   name, and AI seats (`createAISeats`).
 * - `createRoom(owner)`: adds a room to `rooms` and returns it.
 * - `broadcast()`: sends every player a new snapshot.
 */
export function createDemo({
  config,
  rooms,
  sockets,
  ai,
  createRoom,
  broadcast,
}) {
  // name -> { version, address, room, rested, queue, seatBy, active, online }.
  // `rested` has the AI seats that a rule bot plays in place of the LLM,
  // `queue` the changes of seats that wait for their turn (see `change`).
  // `seatBy` is the time until which a hand waits for the seats, 0 once it has
  // passed, `active` the time of the last move, `online` the last time a
  // connection was seen.
  const guests = new Map();
  const attempts = new Map();
  let hands = { day: "", total: 0, byAddress: new Map() };
  mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  if (config.agentSeatsMax && config.agentMissing.length)
    console.log(
      "Demo: rule bots play the LLM seats. Not set: " +
        config.agentMissing.join(", "),
    );

  function fail(code) {
    throw Error(code);
  }
  const today = () => new Date().toISOString().slice(0, 10);
  const stateFile = (name) =>
    resolve(config.stateDir, `${name}-${today()}.json`);
  /** One number of today; a file that cannot be read counts as used up. */
  function stored(name, key) {
    const path = stateFile(name);
    if (!existsSync(path)) return 0;
    try {
      const value = JSON.parse(readFileSync(path, "utf8"))[key];
      return Number.isFinite(value) ? value : Infinity;
    } catch {
      return Infinity;
    }
  }
  function todaysHands() {
    if (hands.day !== today())
      hands = {
        day: today(),
        total: stored("hands", "hands"),
        byAddress: new Map(),
      };
    return hands;
  }
  const llmReady = () =>
    !config.agentMissing.length &&
    todaysHands().total < config.handsPerDay &&
    stored("spend", "usd") < config.dailyBudget;
  const handsLeft = (address) =>
    config.handsPerVisitor - (todaysHands().byAddress.get(address) ?? 0);

  /**
   * End the connection of an AI seat whose process is stopped. It is forgotten
   * at once, so that it does not count for the process that comes next.
   */
  function disconnect(seat) {
    sockets.get(seat)?.terminate();
    sockets.delete(seat);
  }
  /** Close a guest's table: its processes stop and nothing of it is kept. */
  function close(name) {
    const { room } = guests.get(name);
    guests.delete(name);
    for (const seat of Object.keys(room.ai ?? {})) {
      ai.remove(room, seat);
      disconnect(seat);
    }
    rooms.splice(rooms.indexOf(room), 1);
    sockets.get(name)?.close(CLOSED_CODE, "demoIdle");
  }
  /** Close the table that was left longest ago, if one was left at all. */
  function closeLeft(leftMs, wanted) {
    const [oldest] = [...guests]
      .filter(
        ([name, guest]) =>
          wanted(guest) &&
          !sockets.has(name) &&
          Date.now() - guest.online >= leftMs,
      )
      .sort(([, a], [, b]) => a.online - b.online);
    if (oldest) close(oldest[0]);
    return Boolean(oldest);
  }
  /** Make sure that this address may have one more table, or throw. */
  function admit(address) {
    const now = Date.now();
    for (const [key, entry] of attempts)
      if (now > entry.until) attempts.delete(key);
    const tries = attempts.get(address) ?? { count: 0, until: now + 60_000 };
    attempts.set(address, tries);
    if (++tries.count > TABLES_PER_MINUTE) fail("rateLimit");
    if (handsLeft(address) <= 0) fail("demoVisitorLimit");
    const own = (guest) => guest.address === address;
    // One address cannot take every table.
    const most = Math.max(1, config.maxTables - 1);
    if ([...guests.values()].filter(own).length >= most)
      closeLeft(OWN_LEFT_MS, own) || fail("demoBusy");
    if (guests.size >= config.maxTables)
      closeLeft(OWN_LEFT_MS, own) ||
        closeLeft(LEFT_MS, () => true) ||
        fail("demoBusy");
  }
  /** Seat a new guest at a new private table and return the guest's name. */
  function open(address) {
    admit(address);
    let name;
    do name = "Guest " + randomInt(1000, 10000);
    while (guests.has(name));
    const room = createRoom(name);
    const now = Date.now();
    const guest = {
      version: randomUUID(),
      address,
      room,
      rested: new Set(),
      queue: [],
      active: now,
      online: now,
    };
    guests.set(name, guest);
    for (let seat = 1; seat < 4; seat++)
      add(guest, seat, seat <= config.agentSeats ? "agent" : "ebony");
    return name;
  }
  /** Seat an AI player. While the LLM may not be used it is a rule bot. */
  function add(guest, seat, kind) {
    const resting = kind === "agent" && !llmReady();
    const name = ai.add(guest.room, seat, resting ? "ebony" : kind);
    // A name can come back: it may have rested before.
    if (resting) guest.rested.add(name);
    else guest.rested.delete(name);
    guest.seatBy = Date.now() + SEATING_MS;
  }
  /** The AI seats of a table whose processes are not connected. */
  const absent = (room) =>
    Object.keys(room.ai ?? {}).filter((seat) => !sockets.has(seat));
  /**
   * True while an AI player is sitting down. When its time has passed, this
   * stays true until `sweep` has dealt with the seat.
   */
  const seating = ({ room, seatBy }) =>
    !room.game && seatBy > 0 && absent(room).length > 0;
  /**
   * Ask for a seat to be played by this kind of AI player, or by nobody (null).
   *
   * The changes of a table are made one after another, in the order in which
   * they were asked for: nobody can make the server start processes faster than
   * they come up. A seat has at most one change in the queue. A new request for
   * the seat takes the old one out and goes to the end, or, when the seat
   * already is as wanted, nowhere. So removing a player that has not started
   * yet only takes it out of the queue.
   */
  function change(guest, seat, kind) {
    const { room } = guest;
    guest.queue = guest.queue.filter((x) => x.seat !== seat);
    if (kind !== (room.ai[room.seats[seat]] ?? null))
      guest.queue.push({ seat, kind });
    advance(guest);
  }
  /**
   * Make the changes whose turn it is; nothing starts without the visitor.
   * Returns true when there were any.
   */
  function advance(guest) {
    const { room, queue } = guest;
    const before = queue.length;
    while (queue.length && sockets.has(room.owner) && !seating(guest)) {
      const { seat, kind } = queue.shift();
      const player = room.seats[seat];
      if (player) {
        ai.remove(room, player);
        disconnect(player);
      }
      if (kind) add(guest, seat, kind);
    }
    return queue.length < before;
  }
  /**
   * What happens at the seats of a table, by seat number:
   * - `{ state: "sitting", kind }`: this player is sitting down now.
   * - `{ state: "queued", kind, place }`: this player comes later, and `place`
   *   1 is the next change. Someone else may still have the seat.
   * - `{ state: "leaving", kind, place }`: the player in the seat goes later.
   */
  function changes(guest) {
    const { room, queue } = guest;
    const seats = {};
    queue.forEach(({ seat, kind }, i) => {
      seats[seat] = kind
        ? { state: "queued", kind, place: i + 1 }
        : { state: "leaving", kind: room.ai[room.seats[seat]], place: i + 1 };
    });
    if (seating(guest))
      for (const name of absent(room))
        seats[room.seats.indexOf(name)] = {
          state: "sitting",
          kind: room.ai[name],
        };
    return seats;
  }
  /** Give one LLM seat, also in the middle of a hand, to a rule bot. */
  function rest(room, seat) {
    disconnect(seat);
    ai.swap(room, seat, "ebony");
    const guest = guests.get(room.owner);
    guest.rested.add(seat);
    guest.seatBy = Date.now() + SEATING_MS;
  }

  return {
    /** The session version of a guest, or undefined for any other name. */
    version: (name) => guests.get(name)?.version,
    /** The token a guest sent with a request; a browser sends no cookie here. */
    token(req) {
      const [protocol, token] = (req.headers["sec-websocket-protocol"] ?? "")
        .split(",")
        .map((x) => x.trim());
      if (protocol === DEMO_PROTOCOL) return token;
      return /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
    },
    /** What the page needs to know about the demo in general. */
    page: {
      agentSeats: config.agentSeats,
      agentSeatsMax: config.agentSeatsMax,
      chat: config.chat,
    },
    /** What the page needs to know about this guest's table. */
    status(name) {
      const guest = guests.get(name);
      return {
        resting: Object.keys(guest?.room.ai ?? {}).some((seat) =>
          guest.rested.has(seat),
        ),
        // True while the next hand has to wait for the AI seats.
        seating: Boolean(guest && (guest.queue.length || seating(guest))),
        seats: guest ? changes(guest) : {},
      };
    },
    /** Return the guest of this request, or seat a new one. */
    enter: (req, name) =>
      guests.has(name) ? name : open(clientAddress(req, config.proxyHops)),
    /**
     * Throw unless a player of the demo may send this command. With `quick`
     * a guest can send only the built-in lines; an AI seat says what its
     * program wrote (see `DEMO_AGENT_CHAT`).
     */
    check(message, name) {
      const action = message.action;
      const isAI = rooms.some((room) => Object.hasOwn(room.ai ?? {}, name));
      if (["create", "join", "leave", "stand", "seat"].includes(action))
        fail("invalidMove");
      if (action === "toss" && config.chat === "off") fail("invalidMove");
      if (
        action === "say" &&
        (config.chat === "off" ||
          (config.chat === "quick" &&
            !isAI &&
            !QUICK_LINES.some((line) => line.includes(message.text))))
      )
        fail("demoQuickOnly");
    },
    /**
     * Note a command that was accepted. Only playing keeps a table: talking and
     * changing the seats do not.
     */
    touch(name, action) {
      const guest = guests.get(name);
      if (guest && !["say", "toss", "addAI", "removeAI"].includes(action))
        guest.active = Date.now();
    },
    /** True when this guest's table has a change of this seat in its queue. */
    queued: (name, seat) =>
      Boolean(guests.get(name)?.queue.some((x) => x.seat === seat)),
    /**
     * Seat an AI player that the owner of a table asked for, or throw. The
     * server has checked the owner, the seat and the kind. The seat is free, or
     * has a change in the queue that this one replaces.
     */
    addAI(name, seat, kind) {
      const guest = guests.get(name);
      const { room, queue } = guest;
      // An LLM seat counts from the request until its player is gone, so the
      // order of the changes cannot bring a table above the limit.
      const agents = [1, 2, 3].filter(
        (other) =>
          other !== seat &&
          (room.ai[room.seats[other]] === "agent" ||
            queue.some((x) => x.seat === other && x.kind === "agent")),
      );
      if (kind === "agent" && agents.length >= config.agentSeatsMax)
        fail("demoAgentLimit");
      change(guest, seat, kind);
    },
    /** Free the seat of an AI player, or call off the one that would come. */
    removeAI: (name, seat) => change(guests.get(name), seat, null),
    /** Count a hand that is about to be dealt, or throw. */
    startHand(room) {
      const guest = guests.get(room.owner);
      const { address } = guest;
      if (handsLeft(address) <= 0) fail("demoVisitorLimit");
      if (guest.queue.length) fail("demoSeating");
      if (room.seats.includes(null)) fail("demoSeatsEmpty");
      if (seating(guest)) fail("demoSeating");
      if (!llmReady())
        for (const [seat, kind] of Object.entries(room.ai))
          if (kind === "agent") rest(room, seat);
      const counts = todaysHands();
      counts.byAddress.set(address, (counts.byAddress.get(address) ?? 0) + 1);
      counts.total++;
      const path = stateFile("hands");
      writeFileSync(path + ".tmp", JSON.stringify({ hands: counts.total }));
      renameSync(path + ".tmp", path);
    },
    /**
     * The process of an AI seat stopped by itself. An LLM seat does that when
     * it may not spend more or keeps failing: a rule bot takes over. Returns
     * false for a rule bot, which is simply started again.
     */
    seatStopped(name) {
      const room = rooms.find((r) => r.ai?.[name] === "agent");
      if (!room) return false;
      rest(room, name);
      broadcast();
      return true;
    },
    /**
     * Close every table that nobody has played at for too long, stop waiting
     * for AI seats that do not come (a rule bot takes an LLM seat), and go on
     * with the changes of seats. They are dropped when the visitor has left;
     * a reload is no leaving.
     */
    sweep() {
      const now = Date.now();
      let changed = false;
      for (const [name, guest] of guests) {
        if (sockets.has(name)) guest.online = now;
        else if (now - guest.online >= OWN_LEFT_MS) guest.queue = [];
        if (now - guest.active > config.idleMs) {
          close(name);
          continue;
        }
        if (!guest.room.game && guest.seatBy && now >= guest.seatBy) {
          guest.seatBy = 0;
          for (const seat of absent(guest.room))
            if (guest.room.ai[seat] === "agent") rest(guest.room, seat);
          changed = true;
        }
        if (advance(guest)) changed = true;
      }
      if (changed) broadcast();
    },
    /** The body of an error reply, for HTTP and for the WebSocket. */
    error: (code) =>
      DEMO_MESSAGES[code] && { error: code, message: DEMO_MESSAGES[code][0] },
  };
}
