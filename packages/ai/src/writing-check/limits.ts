// The writing check's fixed numbers. They define what a score means, so two texts scored months apart compare; none is
// one user's AI use.

/**
 * What one hit adds to the score. A strong pattern is a tell on its own, a weak one is normal English that only means
 * something beside another, and a placeholder means the text isn't finished. An em dash counts as weak, so a fix that
 * takes it out scores lower.
 */
export const HIT_POINTS = { strong: 20, weak: 10, placeholder: 40 } as const;

/** Texts longer than this many words are scored per this many, so a long answer isn't judged harsher than a bullet. */
export const SCALE_WORDS = 100;

/** The highest score: three placeholders or five strong patterns are as bad as a text gets. */
export const SCORE_MAX = 100;

/** Where a label starts: one strong pattern in a short text is "some patterns", three are "many patterns". */
export const LABEL_FROM = { some: 20, many: 60 } as const;
