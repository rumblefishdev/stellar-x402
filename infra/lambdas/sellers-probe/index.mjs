// The sellers probe's handler (task 0042). The AWS SDK v3 comes with the Lambda Node.js runtime,
// so nothing is bundled, as for the uptime probe; the logic and its tests are in probe.mjs.
import { CloudWatchClient, PutMetricDataCommand } from "@aws-sdk/client-cloudwatch";
import { runSellers, sellersFromEnv } from "./probe.mjs";

const client = new CloudWatchClient({});
const sellers = sellersFromEnv(process.env);

// Resolves to nothing: the runtime would serialize a result as the invocation's answer.
export const handler = async () => {
  await runSellers({
    sellers,
    fetch: globalThis.fetch,
    publish: (input) => client.send(new PutMetricDataCommand(input)),
    log: (line) => console.log(JSON.stringify(line)),
  });
};
