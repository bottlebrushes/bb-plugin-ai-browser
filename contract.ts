import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const jsonObject = z.record(z.string(), z.unknown());

// A model call the box daemon made, held by the host until the server answers it
// (ai-browser.SERVER.3). The body is daemon/claude.js's request, as JSON text.
export const modelCallSchema = z.object({
  callId: z.string(),
  body: z.string(),
});
export type ModelCall = z.infer<typeof modelCallSchema>;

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
  // ai-browser.SERVER.3: the server collects a goal's model calls (returns at
  // once when calls wait, else after waitMs) and answers each one.
  pump: {
    input: z.object({ goalToken: z.string(), waitMs: z.number().int().min(0).max(25_000) }).strict(),
    output: z.object({ known: z.boolean(), calls: z.array(modelCallSchema) }),
  },
  answer: {
    input: z.object({
      goalToken: z.string(),
      callId: z.string(),
      status: z.number().int(),
      body: z.string(),
    }).strict(),
    output: z.object({ delivered: z.boolean() }),
  },
  revoke: {
    input: z.object({ goalToken: z.string() }).strict(),
    output: z.object({ revoked: z.boolean() }),
  },
});
