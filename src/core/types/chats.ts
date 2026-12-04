/**
 * Validation for chat references. — STARTED, NOT USED YET
 *
 * ⚠️ ChatSchema isn't exported, so no other file can use it.
 * `number` and `string` are imported from zod but never used (the code uses
 * z.number() / z.string() instead); you can remove them from the import.
 */
import z, { number, string } from "zod";

// A chat id can be a number (-1001621094093) or a "@channelname" string.
// z.xor([a, b]) = the value must match EXACTLY ONE of the two schemas.
const ChatSchema = z.object({
  chatId: z.xor([z.string(), z.number()]),
});
