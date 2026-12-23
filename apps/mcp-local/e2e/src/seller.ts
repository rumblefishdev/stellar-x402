import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

/** The project's example seller (`examples/http-api`), built. */
const EXAMPLE_SELLER = fileURLToPath(
  new URL("../../../../examples/http-api/dist/index.js", import.meta.url),
);

export interface ExampleSeller {
  url: string;
  stop(): void;
}

/**
 * Starts the example seller paying `payTo` through `facilitatorUrl` on a port the system picks, and
 * waits until it names that port.
 */
export async function startExampleSeller(
  payTo: string,
  facilitatorUrl: string,
  apiKey: string,
): Promise<ExampleSeller> {
  const child: ChildProcess = spawn(process.execPath, [EXAMPLE_SELLER], {
    env: {
      PATH: process.env.PATH!,
      SELLER_ADDRESS: payTo,
      PORT: "0",
      // The address this file dials: on every interface, macOS lets another process that binds
      // 127.0.0.1 on the same port take the connections (0175, 0181).
      LISTEN_HOST: "127.0.0.1",
      FACILITATOR_URL: facilitatorUrl,
      X402_API_KEY: apiKey,
    },
  });
  const port = await new Promise<string>((resolve, reject) => {
    let output = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      // The slash after the number: stdout can arrive cut mid-number. 127.0.0.1: the seller says
      // where it listens, so a seller on every interface never matches.
      const listening = /Paid weather API on http:\/\/127\.0\.0\.1:(\d+)\//.exec(output);
      if (listening) resolve(listening[1]!);
    });
    child.stderr!.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.on("exit", (code) => reject(new Error(`example seller exited ${code}: ${output}`)));
  });
  return { url: `http://127.0.0.1:${port}`, stop: () => child.kill() };
}
