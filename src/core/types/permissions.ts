import { bigint } from "zod";
import { Role } from "../users/user.types";

const UserRole = {
  admin: "admin",
  user: "user",
} as const;

const CloudService = {
  Music: "Music",
  Cinema: "Cinema",
  Library: "Library",
  Storage: "Storage",
} as const;

export type AuthorizedUser = {
  telegramId: bigint;
  role: Role;
};
