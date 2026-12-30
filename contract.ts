import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const jsonObject = z.record(z.string(), z.unknown());

// ai-browser.BOX.1-8: the bb server reaches a box's AI Browser only through
// these host RPC methods; the box daemon listens on loopback alone (BOX.8).
export const hostContract = defineRpcContract({
  // One daemon request. `version` is the server's daemon bundle: a host on
  // another version with an idle daemon answers `installRequired`.
  request: {
    input: z.object({
      endpoint: z.string().regex(/^\/[a-zA-Z0-9?&=_./%:-]*$/),
      body: jsonObject.nullable().optional(),
      version: z.string(),
    }).strict(),
    output: jsonObject,
  },
  // ai-browser.FIX.4: the server's daemon files. A running goal keeps the old
  // daemon (`deferred`); an idle one is stopped and replaced.
  install: {
    input: z.object({
      version: z.string(),
      files: z.array(z.object({ path: z.string(), base64: z.string() })),
    }).strict(),
    output: z.object({ installed: z.boolean(), deferred: z.boolean() }),
  },
});
