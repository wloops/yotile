import { pathToFileURL } from "node:url";
import { checkedModule } from "./precheck.mjs";

process.once("message", async ({ home, routine, state, now }) => {
  try {
    const { check } = await import(pathToFileURL(checkedModule(home, routine.precheck.module)));
    const result = await check({ routine, state, now: new Date(now) });
    if (typeof result?.trigger !== "boolean" ||
        (result.context !== undefined && (typeof result.context !== "string" || result.context.length > 16_000))) throw Error();
    const data = JSON.stringify({ trigger: result.trigger, context: result.context, state: result.state });
    if (Buffer.byteLength(data) > 64_000) throw Error();
    process.send({ result: JSON.parse(data) }, () => process.exit(0));
  } catch {
    process.exit(1);
  }
});
