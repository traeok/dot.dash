/**
 * Development: the API server restarting on change, with Vite in front of it
 * for the client. Open the Vite address; it proxies /api and /icons through.
 */
const port = process.env.DOTDASH_PORT ?? "7070";
const env = { ...process.env, DOTDASH_PORT: port };

const children = [
  Bun.spawn(["bun", "--watch", "src/server/index.ts"], {
    env,
    stdio: ["inherit", "inherit", "inherit"],
  }),
  Bun.spawn(["bun", "x", "vite"], { env, stdio: ["inherit", "inherit", "inherit"] }),
];

let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill();
  process.exit(code);
}

process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());

// If either half dies, take the other down with it rather than limp along.
const first = await Promise.race(children.map((child) => child.exited));
stop(first);

export {};
