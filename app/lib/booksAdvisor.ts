/**
 * Yashika's Bookshelf (/books-advisor) — client-safe types and constants
 * only. The real catalogue data, link-resolution logic and system prompt
 * live in booksAdvisor.server.ts (the ".server.ts" suffix is a React
 * Router/Remix convention this project's Vite plugin honors: the whole
 * module is excluded from the client bundle). Keeping them separate is
 * deliberate, not incidental — see that file's comment for the real bug
 * this split fixes (the full ~220KB catalogue JSON was leaking into the
 * client JS bundle before this split existed).
 */

export type BookRecord = {
  title: string;
  author: string | null;
  ageGroup: string | null;
  genre: string | null;
  conversionTier: string | null;
  priceBand: string | null;
  whyItConverts: string | null;
  bestOccasion: string | null;
  amarGranthTieIn: string | null;
  ownBook: boolean;
  publisher: string | null;
  asin: string | null;
  origin: string | null;
  useCases: string[];
  themes: string[];
  readingMode: string | null;
  language: string | null;
  contentNotes: string | null;
  yashikaPick: boolean;
  yashikaNote: string | null;
};

export const USE_CASE_CHIPS = [
  'Gifting',
  'Learning to read',
  'Building a reading habit',
  'Exploring professions and dreams',
  'Feelings and life events',
  'Values and character',
  'Culture and roots',
  'Curiosity and knowledge',
  'Something else',
] as const;
