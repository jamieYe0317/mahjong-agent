// A stand-in for an AI player, for `ai-seats.test.js`. The server starts it
// like the real ones. It connects with the session it was given and then only
// stays connected: the server's time limit plays its moves. It writes a small
// file so that the test can see that it ran, with which values, and whether
// it is still alive.
import { appendFileSync, writeFileSync } from "node:fs";
import { WebSocket } from "ws";

const { MAHJONG_AI_URL, MAHJONG_AI_COOKIE, MAHJONG_AI_NAME, AI_TEST_DIR } =
  process.env;
writeFileSync(
  `${AI_TEST_DIR}/${MAHJONG_AI_NAME}.json`,
  JSON.stringify({
    pid: process.pid,
    room: process.env.MAHJONG_AI_ROOM,
    seat: process.env.MAHJONG_AI_SEAT,
    // The server must not hand its signing secret to the process.
    secret: "JWT_SECRET" in process.env,
    // Only an LLM seat of a demo gets the API key.
    key: Boolean(process.env.OPENAI_API_KEY),
    args: process.argv.slice(2),
  }),
);
// Names are used again after a change of seats; this list keeps every process.
appendFileSync(`${AI_TEST_DIR}/pids`, process.pid + "\n");
const ws = new WebSocket(MAHJONG_AI_URL.replace("http", "ws") + "/ws", {
  headers: { Cookie: MAHJONG_AI_COOKIE },
});
// A test can let the seat send one message and read the error it gets back.
if (process.env.AI_TEST_SEND) {
  ws.on("open", () => ws.send(process.env.AI_TEST_SEND));
  ws.on("message", (data) => {
    const m = JSON.parse(data);
    if (m.type === "error")
      writeFileSync(`${AI_TEST_DIR}/${MAHJONG_AI_NAME}.error`, m.error);
  });
}
ws.on("close", () => process.exit(0));
ws.on("error", () => process.exit(1));
