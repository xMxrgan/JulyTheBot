// Types and validation for users, as the rest of the code sees them.
//
// ⚠️ The database (users.schema.ts) has 5 roles: owner, admin, standard,
// reported, blocked. This file only knows 2. Both files export something
// called `Role`, so depending on which one you import you get a different type.
// Pick the database one as the single truth and build on it.
import z from "zod";

// The possible roles. The keys (Admin, Standard) are handy to type in code;
// the values ("admin", "standard") are what ends up in the database.
// Use it like: if (user.role === Role.Admin) ...
export const Role = {
  Admin: "admin",
  Standard: "standard",
} as const;

// The type of the VALUES: "admin" | "standard" (not the keys "Admin" | "Standard").
// (typeof Role)[keyof typeof Role] = take all the values of the object.
// TypeScript allows a value and a type with the same name (Role), and picks
// the right one depending on where you use it.
export type Role = (typeof Role)[keyof typeof Role];

// zod schema for a user: checks data coming from outside.
// z.enum(Role) accepts only the values of the Role object above.
export const UserSchema = z.object({
  telegramId: z.number(),
  username: z.string(),
  role: z.enum(Role),
  name: z.string().optional(),
  surname: z.string().optional(),
});
