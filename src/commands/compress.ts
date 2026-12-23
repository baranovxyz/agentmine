import { defineCommand } from "citty";
import { convertMirrors } from "../compressed.js";
import { paths } from "../config.js";
import { Errors } from "../contract/errors.js";
import { runCommand } from "../contract/result.js";
import { assertConfiguredCorpusReady } from "../db/client.js";
import { withWriteLock } from "../db/lock.js";

export const compressCommand = defineCommand({
  meta: {
    name: "compress",
    description:
      "Compress Claude Code and Codex mirrors older than 30 days or restore them",
  },
  args: {
    "dry-run": {
      type: "boolean",
      description: "Calculate verified byte totals without writing",
    },
    apply: {
      type: "boolean",
      description: "Replace each file only after a verified round trip",
    },
    restore: {
      type: "boolean",
      description: "Restore plain files from compressed mirrors",
    },
  },
  async run({ args }) {
    await runCommand({
      command: "agentmine compress",
      handler: async () => {
        if (Boolean(args.apply) === Boolean(args["dry-run"]))
          throw Errors.invalidInput(
            "Choose exactly one of --dry-run and --apply.",
          );
        assertConfiguredCorpusReady();
        const convert = () =>
          convertMirrors(Boolean(args.restore), Boolean(args.apply));
        return args.apply
          ? withWriteLock(
              { command: "agentmine compress", dbPath: paths.db },
              convert,
            )
          : convert();
      },
    });
  },
});
