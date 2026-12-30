import { DEMO_MESSAGES } from "../lib/demo-messages.js";
import { gameUrl } from "./url";

// The page's side of the hosted demo (`DEMO_ONLY=1`, see `lib/demo.js`). The
// server says in its reply to `/auth/me` whether this is a demo.

const STORAGE_KEY = "demo-guest";
/** The guest's token when the browser gives this frame no storage. */
let memory = null;

// The game may run in a frame on another site, where a browser blocks cookies
// and sometimes storage. So the token is kept for this tab only, and sent by
// hand with each request.
function readToken() {
  try {
    return sessionStorage.getItem(STORAGE_KEY) ?? memory;
  } catch {
    return memory;
  }
}
function keepToken(token) {
  memory = token;
  try {
    sessionStorage.setItem(STORAGE_KEY, token);
  } catch {
    // The token lives as long as the page.
  }
}
/** The headers that tell the server which guest this is. */
export function guestHeaders() {
  const token = readToken();
  return token ? { Authorization: "Bearer " + token } : {};
}
/** The same for a WebSocket, which cannot send headers of its own. */
export function guestProtocols() {
  const token = readToken();
  return token ? ["mahjong-demo", token] : [];
}

/**
 * Come back to this tab's table, or get a new one. Returns the guest's name.
 * Throws an `Error` whose message is an error code.
 */
export async function enterDemo() {
  const response = await fetch(gameUrl("/auth/guest"), {
    method: "POST",
    headers: { "Content-Type": "application/json", ...guestHeaders() },
    body: "{}",
  }).catch(() => {
    throw Error("network");
  });
  const reply = await response.json().catch(() => ({ error: "network" }));
  if (!response.ok) throw Error(reply.error);
  keepToken(reply.token);
  return reply.name;
}

const COUNT = ["no", "one", "two", "three"];
const COUNT_ZH = ["零", "一", "两", "三"];

/** How many seats of a table the LLM agent plays. */
const agentCount = (room) =>
  Object.values(room.ai).filter((kind) => kind === "agent").length;

/** The line above every page of the demo that says what this is. */
export function DemoBar({ demo, room, status, tr }) {
  const llm = room ? agentCount(room) : demo.agentSeats;
  const bots = (room ? Object.keys(room.ai).length : 3) - llm;
  const seats = [
    llm && COUNT[llm] + (llm > 1 ? " AI agents" : " AI agent"),
    bots && COUNT[bots] + (bots > 1 ? " rule-based bots" : " rule-based bot"),
  ].filter(Boolean);
  const seatsZh = [
    llm && COUNT_ZH[llm] + "个 AI Agent",
    bots && COUNT_ZH[bots] + "个规则机器人",
  ].filter(Boolean);
  return (
    <p className="demo-bar">
      {tr(
        `Demo: ${seats.join(" and ") || "no opponents yet"}. A few hands per day.`,
        `体验版：${seatsZh.join("和") || "还没有对手"}，每天可以玩几局。`,
      )}{" "}
      {status?.resting && (
        <span role="status">
          {tr(
            "An AI agent is resting, so a rule-based bot plays for it.",
            "有 AI Agent 正在休息，由规则机器人代打。",
          )}{" "}
        </span>
      )}
      <a
        href="https://github.com/jamieYe0317/mahjong-agent/tree/hosted-demo#readme"
        target="_blank"
        rel="noreferrer"
      >
        {tr("How it works ↗", "工作原理 ↗")}
      </a>
    </p>
  );
}

/** What the demo calls the two kinds of AI player. */
const KIND = {
  agent: ["AI agent", "AI Agent"],
  ebony: ["Rule bot", "规则机器人"],
};

/** Marks an AI player next to its name; a demo also says which kind it is. */
export function AIBadge({ kind, demo, tr }) {
  if (!demo) return <span className="ai-badge">AI</span>;
  return (
    <span className="ai-badge ai-kind">{tr(...KIND[kind])}</span>
  );
}

/** What happens at a seat: an entry of `status.seats` (see `lib/demo.js`). */
export function SeatChange({ change: { state, kind, place }, tr, children }) {
  const [en, zh] = KIND[kind];
  const text = {
    sitting: [`${en} sitting down…`, `${zh} · 正在入座`],
    queued:
      place === 1
        ? [`${en} · next in line`, `${zh} · 下一个入座`]
        : [`${en} · in line`, `${zh} · 排队中`],
    leaving: ["Leaving soon", "即将离座"],
  }[state];
  return (
    <div className="seat-change">
      {tr(...text)}
      {children}
    </div>
  );
}

/** The labels of the buttons that fill a free seat, in both languages. */
export const DEMO_ADD = {
  agent: ["Add AI agent", "添加 AI Agent"],
  ebony: ["Add rule bot (Ebony)", "添加规则机器人（Ebony）"],
};

/**
 * True when a table has as many LLM seats as a visitor may give it, with those
 * that wait in line and without the seat `except`.
 */
export const agentsFull = (demo, room, status, except) =>
  room.seats.filter(
    (name, seat) =>
      seat !== except &&
      (room.ai[name] === "agent" ||
        (status.seats[seat]?.state === "queued" &&
          status.seats[seat].kind === "agent")),
  ).length >= demo.agentSeatsMax;

/** Between hands: what the table still waits for before it can start. */
export function SeatHint({ demo, room, status, tr }) {
  const coming = Object.values(status.seats).filter(
    ({ state }) => state !== "leaving",
  ).length;
  // The seats that nobody was asked to take yet.
  const empty = room.seats.some((name, seat) =>
    status.seats[seat] ? status.seats[seat].state === "leaving" : !name,
  );
  const most = demo.agentSeatsMax;
  return (
    <p className="seat-hint" role="status">
      {coming > 0 &&
        tr(
          `Waiting for ${coming} ${coming > 1 ? "players" : "player"} to sit down…`,
          `正在等 ${coming} 位玩家入座……`,
        )}{" "}
      {empty && tr(...DEMO_MESSAGES.demoSeatsEmpty)}
      {empty && most > 0 && agentsFull(demo, room, status) && (
        <>
          {" "}
          {tr(
            `No more AI agents: a table can have ${most}.`,
            `一桌最多 ${most} 个 AI Agent。`,
          )}
        </>
      )}
    </p>
  );
}
