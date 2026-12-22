/** Ashby boards can send 6 MB; a board several times that size is not one to poll. */
export const MAX_BOARD_BYTES = 24_000_000;
/** A role's description as saved, the same cap as a saved posting. */
export const MAX_TEXT = 20_000;

/** Greenhouse pay ranges are in cents with no period; a top under 500 a unit is hourly. */
export const CENTS_PER_UNIT = 100;
export const HOURLY_PAY_BELOW = 500;

/** Pay periods made yearly to compare with the minimum base: a full-time year is 2,080 hours. */
export const PERIODS_PER_YEAR = { hour: 2080, month: 12, year: 1 } as const;

/** Office days a week as postings spell them, and what an on-site role means. */
export const WORD_DAYS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5 };
export const ONSITE_OFFICE_DAYS = 5;

/** A board fetched (or tried) within this long is reused, so accounts and runs close together cost one request. */
export const BOARD_REUSE_MS = 3_600_000;
/** No read of a board takes this long: its time limit is two minutes at most, and saving it takes seconds. */
export const BOARD_READ_MAX_MS = 5 * 60_000;
/** Greenhouse job pages read per board and run; the rest wait for the next run. Confirming reads more, once. */
export const DETAILS_PER_RUN = 40;
export const DETAILS_ON_CONFIRM = 200;

/** Postings saved in one insert, well under Postgres's limit on bound parameters. */
export const POSTINGS_PER_INSERT = 400;

/** Role, company and location as saved with a found role, cut as the AI search cuts its own finds. */
export const OPPORTUNITY_FIELD_CHARS = 200;

/** Requests to the boards' servers at once: job pages of one board, boards in a check, and boards probed for a link. */
export const DETAIL_FETCHES_AT_ONCE = 4;
export const BOARD_FETCHES_AT_ONCE = 3;
export const PROBES_AT_ONCE = 6;

/** Role titles shown as a sample of a board found for a company. */
export const SAMPLE_TITLES = 3;
/** Boards a jobs page links to that are tried. */
export const LINKED_BOARDS_TRIED = 5;
/** Companies with the most contacts offered as boards to watch. */
export const SUGGESTED_COMPANIES = 12;

/** Fields read from one application form. The real ones checked have 8 to 22, so this only stops a runaway answer. */
export const FORM_FIELDS_MAX = 100;
/** Options kept for one field. A country list has about 200, too many to put in front of a model. */
export const FORM_OPTIONS_MAX = 100;
