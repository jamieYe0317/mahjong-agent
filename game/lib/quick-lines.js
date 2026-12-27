/**
 * Lines a player can say with one tap, in English and Chinese. Each one is
 * also spoken: line number i has the clip `line-i` (see tools/make-voice.sh,
 * which repeats the Chinese lines in this order). A hosted demo accepts no
 * other text from a guest unless `DEMO_CHAT=open` (see `demo.js`).
 */
export const QUICK_LINES = [
  ["Hurry up!", "搞快点嘛！"],
  ["No rush, take your time.", "莫慌，慢慢来。"],
  ["Nicely played!", "打得好！"],
  ["Lucky you!", "手气不错哦！"],
  ["Oops, that was my tile.", "哎呀，点炮了。"],
  ["One more round!", "再来一局！"],
];
