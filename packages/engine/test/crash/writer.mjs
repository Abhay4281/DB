// Child process for the crash test. Writes forever, printing the number of each acknowledged
// write, until the parent kills it. It uses the compiled engine (dist/), so build first.
import { KV } from "../../dist/index.js";

const [dir, round] = process.argv.slice(2);
// Small segments and frequent compactions, so some kills land in the middle of a compaction.
const db = await KV.open(dir, { sync: "always", maxSegmentBytes: 512 });

for (let i = 0; ; i++) {
  await db.set(Buffer.from(`r${round}-k${i}`), Buffer.from(`value-${round}-${i}`));
  await db.set(Buffer.from(`counter-r${round}`), Buffer.from(String(i)));
  // Both writes have resolved: they are acknowledged, so report them.
  process.stdout.write(`${i}\n`);
  if (i % 20 === 19) await db.compact();
}
