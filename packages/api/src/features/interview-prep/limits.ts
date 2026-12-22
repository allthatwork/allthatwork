// Fixed numbers of the interview review. Each one is what a person can use the evening before an interview, not one
// user's AI use.

/** Talking points kept: five at most, as many as someone can hold in mind in an interview (Dorel's rule). */
export const TALKING_POINTS_MAX = 5;

/** Reviewers' doubts kept: one for each talking point, so every doubt can have an answer ready. */
export const DOUBTS_MAX = 5;

/** Changes shown, the most important first: about a screen of them. The rest are counted. */
export const CHANGES_SHOWN_MAX = 12;

/** Gaps gone over: a targeting note names a handful, and more than this can't be rehearsed. */
export const GAPS_MAX = 8;

/** Facts to add to Knowledge that are listed: a short errand, not an audit of the resume. */
export const MISSING_FACTS_MAX = 8;

/** Times the writer is asked again when its reply can't be read: once, as the draft step does. */
export const BRIEF_RERUNS = 1;

/** Debriefs of earlier rounds the brief reads, the newest first: enough for the rounds before a final one. */
export const EARLIER_ROUNDS_MAX = 3;

/** The headline's most words: a row in Library shows about this many. */
export const HEADLINE_WORDS = 12;

/** The headline's most characters, as `interviewReviewSchema` has it: one line in Library. */
export const HEADLINE_CHARS = 200;
