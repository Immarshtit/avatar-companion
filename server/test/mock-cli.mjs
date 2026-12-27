// Preload only in the MCP smoke-test child. No provider executable is run.
import fs from "node:fs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mockSpawn } from "./fixtures.mjs";

childProcess.spawn = mockSpawn(undefined, 1200);
childProcess.execFile = (file, args, options, callback) => {
  if (!/ffmpeg(\.exe)?$/.test(file)) throw new Error("Unexpected process");
  fs.writeFileSync(args.at(-1), Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64"));
  callback(null);
};
syncBuiltinESMExports();
