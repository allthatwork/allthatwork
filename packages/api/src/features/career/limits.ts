import { LINKEDIN_NOTE_CHARS } from "@reactive-resume/schema/career";

/** The Practise story: its title keeps 300 characters, and its parts share the rest in these proportions. */
export const STORY_TITLE_CHARS = 300;
export const STORY_PARTS = { situation: 1600, task: 1600, action: 2400, result: 1600, reflection: 1000 } as const;

/**
 * The facts behind the Practise story share this part of "Facts in each action", each kept to at least
 * `STORY_FACT_MIN_CHARS`, less `STORY_FACT_FIELD_CHARS` for its field names. The rest goes to other facts by relevance.
 */
export const STORY_FACTS_SHARE = 0.9;
export const STORY_FACT_MIN_CHARS = 100;
export const STORY_FACT_FIELD_CHARS = 100;

/** The room the chosen story's field names take inside "Stories in each action". */
export const STORY_FIELD_NAMES_CHARS = 200;

/** Contacts shown for each watched company in discovery: enough to pick whom to ask, short enough to scan. */
export const CONTACTS_PER_COMPANY = 5;

/** Knowledge review: the size of one finding and of one batch's findings, as the prompt asks for them. */
export const REVIEW_FINDING_MAX_FACTS = 4;
export const REVIEW_NOTE_CHARS = 400;
export const REVIEW_MAX_FINDINGS = 30;
/** A contradiction or a superseded figure needs two facts; a claim without support needs one. */
export const REVIEW_MIN_FACTS = { contradiction: 2, superseded: 2, unsupported: 1 } as const;

/** Facts one bulk switch or move can change: a whole Knowledge list, far above a real selection. */
export const BULK_FACT_IDS = 1000;

/** Bound each run lookup in the current turn. Leave room for the full package and both review rounds. */
export const RUN_HISTORY_MAX = 10;
export const RUN_STEPS_MAX = 20;
export const RUN_REVIEWERS_MAX = 20;

/** Chat has no dedicated posting field. Keep ordinary short replies out and allow a brief label on a link. */
export const CHAT_POSTING_MIN_CHARS = 120;
export const POSTING_LINK_LABEL_MAX = 40;

/** The user's own words that ask for a resume review, as the assistant quotes them: a request, not a whole message. */
export const REVIEW_REQUEST_MAX = 500;

/** Roles of each kind, shown and left out, that one chat lookup returns, and the JSON characters they may take. */
export const FOUND_ROLES_MAX = 50;
export const FOUND_ROLES_CHARS = 20_000;

/**
 * The start of a saved posting that `list_opportunities` gives for an application with empty fields: enough to show
 * what it covers, short enough to come with every application in the list. `read_posting` gives the rest.
 */
export const POSTING_START_CHARS = 600;

/** Facts a reach-out message may use: a stranger reads two at most before the request. */
export const OUTREACH_FACTS = 2;
/** A message to someone already connected: about 100 words, one phone screen. LinkedIn itself allows 8,000. */
export const OUTREACH_MESSAGE_CHARS = 600;
/** A message to anyone else is the note on an invitation; the screen counts against the same limit. */
export const OUTREACH_NOTE_CHARS = LINKEDIN_NOTE_CHARS;
/** The email has no invitation to fit in, but the same reader: about 200 words, and a subject inboxes show whole. */
export const OUTREACH_EMAIL_CHARS = 1200;
export const OUTREACH_SUBJECT_CHARS = 80;
