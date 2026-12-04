// user.service.ts — the logic about users.
// This is where you decide "when", "how" and "with which role" to save a person;
// the actual queries are done by user.repository.ts.
//
// Layers:  feature (e.g. authenticate.ts) → service (this file) → repository → database
//
// ⚠️ Several imports and ADMIN_ID aren't used yet (TelegramUser,
// insertUserSchema, CreateUser, upsertUser). They're here for the functions
// still to write, e.g. "save a user from their Telegram profile".
import type { User as TelegramUser } from "grammy/types"; // a user as Telegram describes it (first_name, ...)

import {
  insertUserSchema,
  type CreateUser,
  type User,
} from "../db/schema/users.schema";

import {
  deleteUserByTelegramId,
  getUserByTelegramId,
  upsertUser,
} from "./user.repository";
import { type Role } from "./user.types";

// The administrator's Telegram ID (you), from the .env file.
// If MORGAN_ID is missing, Number(undefined) gives NaN and nobody counts as admin:
// better one admin too few than one too many.
const ADMIN_ID = Number(process.env.MORGAN_ID);

// A person in July's format (camelCase, with a role),
// not in Telegram's format (first_name, last_name...).
export type TelegramProfile = {
  telegramId: number;
  role: Role;
  username?: string | null;
  firstName: string;
  lastName?: string | null;
};

// Reads a person without changing anything (null if they were never saved).
export const findUser = async (telegramId: number): Promise<User | null> => {
  return getUserByTelegramId(telegramId);
};

// Deletes a person. true if they existed, false if there was nothing to delete.
export const removeUser = async (telegramId: number): Promise<boolean> => {
  return (await deleteUserByTelegramId(telegramId)) !== null;
};

// The name to show for a person: "@username" if they have one,
// otherwise "First Last" (filter(Boolean) drops a missing last name).
// Note: `await user.username` waits on a plain string, which does nothing;
// this function doesn't need to be async at all.
export const displayName = async (user: User) => {
  return (await user.username)
    ? `@${user.username}`
    : [user.firstName, user.lastName].filter(Boolean).join(" ");
};
