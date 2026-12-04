/**
 * destinations.ts — where uploaded files go, depending on their extension.
 *
 * upload.ts reads `Directories` to decide the folder for each file. When an
 * extension appears in more than one list (.mp4, .mkv, .pdf), upload.ts uses
 * clues in the file name, or asks you with buttons.
 *
 * To add a destination: add a XDirectory path, a XExtensions list, and one
 * line in `Directories`.
 */

// ⚠️ Leftover imports, not used in this file. Worse, importing
// user.repository loads the database module for no reason. Delete both lines.
import { CreateUser } from "../../core/db/schema/users.schema";
import { createUser } from "../../core/users/user.repository";

// ─── Folders on the Pi's SSD ──────────────────────────────────────────────
// "inbox" folders are watched by timers (beets for music, mnamer for movies)
// that rename and sort the files on their own.
export const MusicDirectory = "/mnt/storage/shared/inbox";
export const CinemaDirectory = "/mnt/storage/shared/movies_inbox";
export const FilesDirectory = "/mnt/storage/shared/files";
export const LibraryDirectory = "/mnt/storage/shared/library"; // photos/videos for Immich
export const BookDirectory = "/mnt/storage/shared/book";
export const UnivrDirectory = "/mnt/storage/shared/univr"; // university lessons
// Where the local Bot API server (july-api container) stores downloaded files,
// as seen from July. upload.ts moves files FROM here into the folders above.
export const ApiDirectory = "/mnt/storage/july-api";

// ─── Which extensions each folder accepts ────────────────────────────────
export const MusicExtensions = [
  ".mp3",
  ".flac",
  ".m4a",
  ".aac",
  ".ogg",
  ".opus",
  ".wav",
  ".aiff",
  ".wma",
];
export const CinemaExtensions = [".mkv", ".mp4", ".avi", ".m4v"];
export const FilesExtensions = [".pdf", ".jpg"];
export const LibraryExtensions = [".mov", ".hevc",".mp4"];
export const BookExtensions = [".epub", ".mobi", ".pdf"];
export const UnivrExtensions = [".mkv"];

// The full list: one entry per destination.
//   extension — what it accepts
//   directory — where it saves
//   label     — the name shown on buttons and used as the archive topic name
// `as const` freezes the list so TypeScript knows the exact labels
// ("🎬 Cinema", ...); upload.ts relies on that to check its own labels.
export const Directories = [
  { extension: MusicExtensions, directory: MusicDirectory, label: "🎵 Music" },
  {
    extension: CinemaExtensions,
    directory: CinemaDirectory,
    label: "🎬 Cinema",
  },
  { extension: FilesExtensions, directory: FilesDirectory, label: "📄 Files" },
  {
    extension: LibraryExtensions,
    directory: LibraryDirectory,
    label: "🏔️ Library",
  },
  { extension: BookExtensions, directory: BookDirectory, label: "📚 Books" },
  {
    extension: UnivrExtensions,
    directory: UnivrDirectory,
    label: "🎓 Lessons",
  },
] as const;
