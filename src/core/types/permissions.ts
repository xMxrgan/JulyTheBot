/**
 * Ideas for permissions: who can use which part of the server. — DRAFT, NOT USED YET
 *
 * Nothing here is exported except AuthorizedUser, and nobody imports that yet.
 */

// ⚠️ This imports zod's bigint() function, which isn't used. In
// `telegramId: bigint` below, "bigint" is TypeScript's built-in number type
// for huge integers, not this import. You can delete this line.
// Also: everywhere else telegramId is a normal `number`; pick one.
import { bigint } from "zod";
import { Role } from "../users/user.types";

// A list of names written as an object + `as const`: the values become
// fixed strings ("admin", "user") instead of just `string`.
// Note "user" here vs "standard" in the database: another place where roles disagree.
const UserRole = {
  admin: "admin",
  user: "user",
} as const;

// The services on the Pi a person might get access to.
const CloudService = {
  Music: "Music",
  Cinema: "Cinema",
  Library: "Library",
  Storage: "Storage",
} as const;

// A person July has let in: their Telegram ID and their role.
export type AuthorizedUser = {
  telegramId: bigint;
  role: Role;
};
