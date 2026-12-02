// 只给关闭路径回归测试用的假 bridge：能应答 `open`/`turn`，但**收到 close 与 stdin EOF 都不退出**。
//
// 用途：制造「子进程不退出」这一种情况，让 `LoomClient.close()` 必须走到
// 「超时 → kill → 再 wait」才能收回进程。真实 bridge 在收到 EOF 时会 `process.exit(0)`
// （见 loom-bridge.mjs:522），所以没办法用它测 kill 路径。
//
// 刻意不做的事：不建库、不 import 产品代码。它只保证 `LoomClient.__init__` 的
// `open` 能拿到一个 `db` 字符串，其余一律敷衍——测的是 Python 侧的等待与回收，
// 不是桥的业务行为。

import readline from "node:readline";

const send = (obj) => {
  process.stdout.write(JSON.stringify(obj) + "\n");
};

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.op === "open") {
    const dir = msg.workDir || ".";
    send({ id: msg.id, ok: true, db: `${dir}/loom.db` });
    return;
  }
  if (msg.op === "turn") {
    send({ id: msg.id, ok: true });
    return;
  }
  if (msg.op === "close") {
    // 应答，但**不释放、不退出**：这就是测试要卡住的那一步。
    send({ id: msg.id, ok: true });
    return;
  }
  send({ id: msg.id, ok: true });
});

// EOF 也不退出——真实 bridge 会在这里 process.exit(0)，本假件故意不跟。
rl.on("close", () => {});

// 撑住事件循环，避免 node 自己因为「没事干」而退出。
setInterval(() => {}, 1000);
